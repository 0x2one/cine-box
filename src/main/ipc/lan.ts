import { net, shell } from 'electron'
import { existsSync } from 'fs'
import { createCastService, type CastMediaInput } from '../cast/cast-service'
import type { CastResolveResult, CastStartInput, CastState } from '../cast/cast-types'
import type { VideoCategory } from '../category-store'
import { createLanService } from '../lan/lan-service'
import { isHlsUrl } from '../lan/lan-media-url'
import type {
  LanBrowsePayload,
  LanBrowseQuery,
  LanCacheItem,
  LanCategoriesPayload,
  LanCategory,
  LanDetailPayload,
  LanFavoritesPayload,
  LanLatestPayload,
  LanProgressPayload,
  LanRecentItem,
  LanRecentPayload,
  LanSearchPayload,
  LanVideoCard
} from '../lan/lan-types'
import type { VideoListQuery, VideoListItem } from '../video-types'
import type { IpcContext } from './context'
import {
  effectiveAdultCategoryIds,
  isAdultVideoId,
  resolveVideoFilters,
  siteNameMap
} from './shared'
import { performOnlineSearch } from './sites'
import { saveWatchProgress } from './watch'

/**
 * 局域网影院的数据读取器与投屏服务。
 *
 * 两件事都要读视频库 / 收藏 / 下载记录，所以放在同一个工厂里创建：
 * `createLanDomain` 返回服务实例，services.ts 注入 ctx，IPC 注册在 registerLan。
 */
export function createLanDomain(ctx: IpcContext): {
  service: ReturnType<typeof createLanService>
  castService: ReturnType<typeof createCastService>
} {
  const { state } = ctx

  /** 网页端只需要列表卡片字段，不要把控制台用的推荐 / 编辑状态一起带出去 */
  function toLanCard(item: VideoListItem): LanVideoCard {
    return {
      id: item.id,
      name: item.name,
      pic: item.pic,
      picCandidates: item.picCandidates,
      note: item.note,
      intro: item.introExcerpt,
      sourceCount: item.sourceCount,
      vodClass: item.vodClass,
      vodActor: item.vodActor,
      latestTime: item.latestTime
    }
  }

  function lanSearchLocal(keyword: string, page: number, pageSize: number): LanSearchPayload {
    const base: LanSearchPayload = {
      ok: true,
      mode: 'local',
      keyword,
      items: [],
      total: 0,
      page,
      pageSize
    }
    if (!state.videoCacheReady) return { ...base, ok: false, error: 'CACHE_UNAVAILABLE' }
    const result = ctx.videoStore.listVideos({ keyword, page, pageSize, visibility: 'shown' })
    return {
      ...base,
      ok: result.ok,
      error: result.error,
      items: result.items.map(toLanCard),
      total: result.total,
      page: result.page,
      pageSize: result.pageSize
    }
  }

  function lanLatest(page: number, pageSize: number): LanLatestPayload {
    if (!state.videoCacheReady) {
      return { ok: false, error: 'CACHE_UNAVAILABLE', items: [], page, pageSize }
    }
    const result = ctx.videoStore.listVideos({
      page,
      pageSize,
      visibility: 'shown',
      withTotal: false
    })
    return {
      ok: result.ok,
      error: result.error,
      items: result.items.map(toLanCard),
      page: result.page,
      pageSize: result.pageSize
    }
  }

  /**
   * 展示端可见的分类：自身开关打开，且所有上级都打开。
   * 与渲染层 `lib/category-tree.ts` 的 `visibleCategoryIds` 同一套口径
   * （主进程不能 import 渲染层代码，所以这里保留一份）。
   */
  function lanVisibleCategoryIds(rows: VideoCategory[]): Set<string> {
    const byId = new Map(rows.map((row) => [row.id, row]))
    const visible = new Set<string>()
    for (const row of rows) {
      const chain: string[] = []
      const seen = new Set<string>()
      let cursor: VideoCategory | undefined = row
      let ok = true
      while (cursor) {
        if (seen.has(cursor.id)) {
          ok = false
          break
        }
        seen.add(cursor.id)
        if (!cursor.visible) {
          ok = false
          break
        }
        chain.push(cursor.id)
        cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
      }
      if (ok) for (const id of chain) visible.add(id)
    }
    return visible
  }

  /** 找片看：只把展示端可见的分类给网页，隐藏的父分类连同整棵子树一起不返回 */
  function lanCategories(): LanCategoriesPayload {
    const rows = ctx.categoryStore.list()
    const visible = lanVisibleCategoryIds(rows)
    // 关闭 18+ 时，18+ 分类（含被父分类带下来的子树）不出现在共享页的分类里
    const adult = state.adultHidden ? effectiveAdultCategoryIds(rows) : new Set<string>()
    const categories: LanCategory[] = rows
      .filter((row) => visible.has(row.id) && !adult.has(row.id))
      .map((row) => ({
        id: row.id,
        parentId: row.parentId,
        name: row.name,
        sortOrder: row.sortOrder
      }))
    return { ok: true, categories }
  }

  /**
   * 找片看列表：空分类 = 所有可见一级分类的并集（和展示端列表页「全部」一致，
   * 只绑在隐藏分类里的视频不会漏出来）；指定分类时按它的整棵子树过滤。
   * 不统计总数：全库统计一次要一百多毫秒，翻到底用「这一页不满」判断。
   */
  function lanBrowse(query: LanBrowseQuery): LanBrowsePayload {
    const base: LanBrowsePayload = {
      ok: true,
      items: [],
      page: query.page,
      pageSize: query.pageSize,
      categoryId: query.categoryId
    }
    if (!state.videoCacheReady) return { ...base, ok: false, error: 'CACHE_UNAVAILABLE' }
    const rows = ctx.categoryStore.list()
    const visible = lanVisibleCategoryIds(rows)
    // 18+ 分类：关闭时整棵子树在共享页里也不可见（直接输地址同样返回空）
    const adult = state.adultHidden ? effectiveAdultCategoryIds(rows) : new Set<string>()

    let listQuery: VideoListQuery
    if (query.categoryId) {
      // 隐藏 / 已删除 / 18+ 分类返回空列表，不退回全库
      if (!visible.has(query.categoryId) || adult.has(query.categoryId)) return base
      listQuery = {
        categoryId: query.categoryId,
        page: query.page,
        pageSize: query.pageSize,
        visibility: 'shown',
        withTotal: false
      }
    } else {
      const topIds = rows
        .filter((row) => row.parentId === null && visible.has(row.id) && !adult.has(row.id))
        .map((row) => row.id)
      // 没有可见分类：和显式空数组一样直接空结果，不能退化成查全库
      if (topIds.length === 0) return base
      listQuery = {
        categoryIds: topIds,
        page: query.page,
        pageSize: query.pageSize,
        visibility: 'shown',
        withTotal: false
      }
    }

    const { filters, empty } = resolveVideoFilters(ctx, listQuery)
    if (empty) return base
    const result = ctx.videoStore.listVideos(listQuery, filters)
    return {
      ok: result.ok,
      error: result.error,
      items: result.items.map(toLanCard),
      page: result.page,
      pageSize: result.pageSize,
      categoryId: query.categoryId,
      hiddenByAdult: result.hiddenByAdult === true
    }
  }

  async function lanSearchOnline(keyword: string): Promise<LanSearchPayload> {
    const result = await performOnlineSearch(ctx, { keyword })
    const names = siteNameMap(ctx)
    return {
      ok: result.ok,
      error: result.error,
      mode: 'online',
      keyword: result.keyword,
      items: result.items.map(toLanCard),
      total: result.total,
      page: 1,
      pageSize: result.items.length,
      truncated: result.truncated,
      siteCount: result.siteCount,
      sites: result.sites.map((site) => ({
        siteId: site.siteId,
        siteName: names.get(site.siteId) ?? '',
        ok: site.ok,
        count: site.count,
        recordCount: site.recordCount,
        error: site.error
      })),
      queued: result.queued
    }
  }

  /** 网页播放页的详情：只保留 m3u8 线路与展示字段（和桌面播放页一致，直链 / 分享页在浏览器里放不了） */
  async function lanVideoDetail(videoId: number): Promise<LanDetailPayload> {
    if (!state.videoCacheReady) return { ok: false, error: 'CACHE_UNAVAILABLE' }
    try {
      const result = await ctx.detailCache.read(videoId, true)
      if (!result.ok || !result.video) {
        return { ok: false, error: result.error ?? 'NOT_FOUND' }
      }
      const video = result.video
      // 关闭 18+ 时，共享页里连详情都拿不到（网页端按「不可见」处理）
      if (state.adultHidden && video.adult) return { ok: false, error: 'ADULT_HIDDEN' }
      const primary = video.sources.find((source) => source.detail)?.detail
      const sources = video.sources
        .map((source) => ({
          id: source.id,
          siteName: source.siteName,
          lines: (source.detail?.playLines ?? [])
            .map((line) => ({
              flag: line.flag.trim(),
              episodes: line.episodes
                .map((episode) => ({ name: episode.name.trim(), url: episode.url.trim() }))
                // 只要 m3u8：mp4 / flv / 分享页这类直链不在浏览器播放器里出现
                .filter((episode) => isHlsUrl(episode.url))
                .map((episode) => ({
                  name: episode.name,
                  url: episode.url,
                  kind: 'hls' as const
                }))
            }))
            .filter((line) => line.episodes.length > 0)
        }))
        .filter((source) => source.lines.length > 0)
      return {
        ok: true,
        video: {
          id: video.id,
          name: video.name,
          pic: video.pic,
          picCandidates: video.picCandidates,
          note: video.note,
          intro: primary?.intro || video.introExcerpt,
          vodActor: video.vodActor,
          vodClass: video.vodClass,
          year: primary?.year ?? '',
          area: primary?.area ?? '',
          // 只数真正有 m3u8 线路的来源，和线路面板一致
          sourceCount: sources.length,
          sources
        }
      }
    } catch {
      return { ok: false, error: 'DETAIL_FAILED' }
    }
  }

  /**
   * 投屏片源校验：渲染层只传「videoId + 当前 URL」或「缓存记录 id」，
   * 主进程回到详情缓存 / 下载记录里确认归属，避免投屏接口变成任意地址转发。
   */
  async function resolveCastMedia(input: CastMediaInput): Promise<CastResolveResult> {
    if (!input || (input.kind !== 'remote' && input.kind !== 'cache')) {
      return { ok: false, error: 'INVALID_INPUT' }
    }

    if (input.kind === 'remote') {
      const videoId = Number(input.videoId)
      const url = typeof input.url === 'string' ? input.url.trim() : ''
      if (!Number.isInteger(videoId) || videoId <= 0) return { ok: false, error: 'INVALID_INPUT' }
      if (!isHlsUrl(url)) return { ok: false, error: 'NOT_HLS' }
      if (!state.videoCacheReady) return { ok: false, error: 'NOT_FOUND' }
      try {
        const result = await ctx.detailCache.read(videoId, true)
        if (!result.ok || !result.video) return { ok: false, error: 'NOT_FOUND' }
        const video = result.video
        if (state.adultHidden && video.adult) return { ok: false, error: 'ADULT_HIDDEN' }
        let episodeName = ''
        let matched = false
        for (const source of video.sources) {
          for (const line of source.detail?.playLines ?? []) {
            for (const episode of line.episodes) {
              if (episode.url.trim() === url) {
                matched = true
                episodeName = episode.name.trim()
                break
              }
            }
            if (matched) break
          }
          if (matched) break
        }
        if (!matched) return { ok: false, error: 'NOT_FOUND' }
        return {
          ok: true,
          media: { mode: 'hls', title: video.name, episodeName, url }
        }
      } catch {
        return { ok: false, error: 'NOT_FOUND' }
      }
    }

    const recordId = typeof input.recordId === 'string' ? input.recordId.trim() : ''
    if (!/^[0-9a-f]{32}$/i.test(recordId)) return { ok: false, error: 'INVALID_INPUT' }
    const record = ctx.downloadStore.find(recordId)
    if (
      !record ||
      record.kind !== 'hls' ||
      record.status !== 'done' ||
      !record.packageDir ||
      !existsSync(record.path) ||
      !existsSync(record.packageDir)
    ) {
      return { ok: false, error: 'NOT_FOUND' }
    }
    if (
      state.adultHidden &&
      typeof record.videoId === 'number' &&
      isAdultVideoId(ctx, record.videoId)
    ) {
      return { ok: false, error: 'ADULT_HIDDEN' }
    }
    return {
      ok: true,
      media: {
        mode: 'cache',
        title: record.title,
        episodeName: record.episodeName,
        recordId
      }
    }
  }

  /**
   * 共享页的「本机缓存」：关闭 18+ 时，属于 18+ 视频的缓存记录不出现在列表里，
   * 网页端也就拼不出播放地址（缓存文件本身由 cachedFile 再拦一次）。
   */
  function lanCacheItems(videoId?: number): LanCacheItem[] {
    const items = ctx.lanCache.list(videoId)
    if (!state.adultHidden || !state.videoCacheReady || items.length === 0) return items
    const adult = new Set(ctx.videoStore.listAdultVideoIds(items.map((item) => item.videoId)))
    return items.filter((item) => !adult.has(item.videoId))
  }

  /* ── 局域网影院的续播 / 收藏（D-03）：和桌面端共用 watch-store 与收藏表 ── */

  /** 某部片的续播位置：最近一条没看完的进度（没有就 null） */
  function lanProgress(videoId: number): LanProgressPayload {
    // 桌面端设置：关掉「打开视频时自动续播」时，网页端只有从「继续观看」入口进来才续播
    const autoResume = ctx.appSettingsStore.get().autoResume
    if (!state.videoCacheReady) return { ok: true, progress: null, autoResume }
    const row = ctx.watchStore
      .forVideo(videoId)
      .filter((item) => !item.finished)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
    if (!row) return { ok: true, progress: null, autoResume }
    return {
      ok: true,
      autoResume,
      progress: {
        sourceId: row.sourceId,
        lineIndex: row.lineIndex,
        episodeIndex: row.episodeIndex,
        episodeName: row.episodeName,
        position: row.position,
        duration: row.duration,
        updatedAt: row.updatedAt
      }
    }
  }

  /** 首页「继续观看」：最近开播、还没看完的几部；视频被删 / 隐藏 / 18+ 的静默跳过 */
  function lanRecent(limit: number): LanRecentPayload {
    if (!state.videoCacheReady) return { ok: true, items: [] }
    const rows = ctx.watchStore.recent(limit)
    if (rows.length === 0) return { ok: true, items: [] }
    const cards = new Map(
      ctx.videoStore.listVideosByIds(rows.map((row) => row.videoId)).map((item) => [item.id, item])
    )
    const items: LanRecentItem[] = []
    for (const row of rows) {
      const item = cards.get(row.videoId)
      if (!item) continue
      items.push({
        video: toLanCard(item),
        position: row.position,
        duration: row.duration,
        episodeName: row.episodeName,
        updatedAt: row.updatedAt
      })
    }
    return { ok: true, items }
  }

  /** 收藏列表：展示端口径（已删除 / 隐藏 / 18+ 的收藏不出现） */
  function lanFavorites(): LanFavoritesPayload {
    if (!state.videoCacheReady) return { ok: true, items: [] }
    const rows = ctx.favoriteStore.list()
    if (rows.length === 0) return { ok: true, items: [] }
    const ids = rows.map((row) => row.videoId).filter((id) => id > 0)
    if (ids.length === 0) return { ok: true, items: [] }
    return { ok: true, items: ctx.videoStore.listVideosByIds(ids).map(toLanCard) }
  }

  const service = createLanService({
    dataDir: ctx.paths.dataDir,
    fetch: (url, init) => net.fetch(url, init),
    deps: {
      searchLocal: lanSearchLocal,
      searchOnline: lanSearchOnline,
      latest: lanLatest,
      categories: lanCategories,
      browse: lanBrowse,
      detail: lanVideoDetail,
      downloads: (videoId) => {
        try {
          return { ok: true, items: lanCacheItems(videoId) }
        } catch {
          return { ok: false, error: 'DOWNLOADS_FAILED', items: [] }
        }
      },
      cachedFile: (recordId, relativePath) => {
        // 关闭 18+ 时，缓存包里的文件也一起藏起来：直接拼地址同样 404
        if (state.adultHidden) {
          const record = ctx.downloadStore.find(recordId)
          if (record && typeof record.videoId === 'number' && isAdultVideoId(ctx, record.videoId)) {
            return Promise.resolve(null)
          }
        }
        return ctx.lanCache.resolveFile(recordId, relativePath)
      },
      // 续播 / 收藏（D-03）：网页端写的和桌面端看到的是同一份数据
      progress: (videoId) => lanProgress(videoId),
      saveProgress: (input) => {
        const result = saveWatchProgress(ctx, { ...input, token: undefined })
        return { ok: result.ok, error: result.error }
      },
      recent: (limit) => lanRecent(limit),
      favorites: () => lanFavorites(),
      toggleFavorite: (videoId) => {
        const result = ctx.favoriteStore.toggle({ videoId })
        return { ok: result.ok, favorited: result.favorited, error: result.error }
      },
      onChange: (state) => ctx.appWindow.sendToRenderer('lan:changed', state)
    }
  })

  /**
   * 投屏：发现 / 控制 / 临时 HTTP 服务都在 cast/ 里，这里只注入数据读取器。
   * 在线集的原始地址只留在主进程，电视拿到的永远是本机地址；上游请求走 net.fetch，
   * 因此和采集 / 局域网共享共用「设置 › 网络」的代理配置。
   */
  const castService = createCastService({
    fetch: (url, init) => net.fetch(url, init),
    resolveMedia: resolveCastMedia,
    cachedFile: (recordId, relativePath) => ctx.lanCache.resolveFile(recordId, relativePath),
    onChange: (state) => ctx.registry.broadcastRenderer('cast:changed', state)
  })

  return { service, castService }
}

/** 投屏状态为空时的默认值在 registerLan 里（与原始代码位置一致） */

export function registerLan(ctx: IpcContext): void {
  const { handleIpc } = ctx.registry

  /* ── IPC：局域网服务 ── */

  handleIpc('lan:state', () => ctx.lanService.state())

  handleIpc('lan:start', (_event, input?: { host?: unknown; port?: unknown }) => {
    const host = typeof input?.host === 'string' ? input.host : ''
    return ctx.lanService.start({ host, port: Number(input?.port) })
  })

  handleIpc('lan:stop', () => ctx.lanService.stop())

  /** 访问保护（D-01）：开关 PIN / 设新 PIN / 重置 */
  handleIpc(
    'lan:setAuth',
    (_event, input?: { enabled?: unknown; pin?: unknown; clearPin?: unknown }) => {
      return ctx.lanService.setAuth({
        enabled: input?.enabled === true,
        pin: typeof input?.pin === 'string' ? input.pin : undefined,
        clearPin: input?.clearPin === true
      })
    }
  )

  handleIpc('lan:open', async () => {
    const state = ctx.lanService.state()
    if (!state.running || state.urls.length === 0) return false
    await shell.openExternal(state.urls[0])
    return true
  })

  /* ── IPC：投屏 ── */

  const EMPTY_CAST_STATE: CastState = { active: false, status: 'idle', position: 0, duration: 0 }

  handleIpc('cast:devices', (_event, input?: { refresh?: unknown }) => {
    if (!ctx.castService) return { ok: false, devices: [], error: '投屏服务未就绪' }
    return ctx.castService.devices({ refresh: input?.refresh === true })
  })

  handleIpc('cast:start', (_event, input?: CastStartInput) => {
    if (!ctx.castService) {
      return {
        ok: false,
        error: 'INVALID_INPUT',
        message: '投屏服务未就绪',
        state: EMPTY_CAST_STATE
      }
    }
    return ctx.castService.start(input as CastStartInput)
  })

  handleIpc('cast:stop', () => ctx.castService?.stop() ?? EMPTY_CAST_STATE)

  handleIpc('cast:pause', () => ctx.castService?.pause() ?? EMPTY_CAST_STATE)

  handleIpc('cast:resume', () => ctx.castService?.resume() ?? EMPTY_CAST_STATE)

  handleIpc(
    'cast:seek',
    (_event, seconds?: unknown) => ctx.castService?.seek(Number(seconds)) ?? EMPTY_CAST_STATE
  )

  handleIpc('cast:state', () => ctx.castService?.state() ?? EMPTY_CAST_STATE)
}
