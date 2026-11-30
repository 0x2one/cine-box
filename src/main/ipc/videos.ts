import { app, dialog, shell } from 'electron'
import { join } from 'path'
import { checkpointDatabase, databaseFileSizes, vacuumDatabase } from '../db-maintenance'
import { clampPageSize, DEFAULT_PAGE_SIZE, probePageSize } from '../video-collect-probe'
import { isHlsUrl } from '../lan/lan-media-url'
import type { PicStatsScan } from '../video-cache-store'
import type {
  CollectMode,
  FetchRange,
  PicCleanOutcome,
  PicCleanProgress,
  PicCleanStatus,
  PicSample,
  VideoCollectStartInput,
  VideoDetailResult,
  VideoListQuery,
  VideoListItem,
  VideoSitePurgeResult
} from '../video-types'
import type { IpcContext } from './context'
import { boundTopCategoriesByVideo } from './home'
import {
  bindingPathMap,
  cacheUnavailable,
  filterEnabledSources,
  invalidateHomeFeed,
  localCategoryPathsOf,
  reconcileVideoCache,
  refreshAdultVisibility,
  refreshDisabledSites,
  resolveVideoFilters,
  scheduleSiteCachePurge,
  siteNameMap,
  waitSiteCachePurge
} from './shared'
import { reconcileFavoriteUpdates } from './watch'

/** 详情补上视频绑定的本地分类路径：详情缓存只认识来源的在线分类 */
function withLocalCategoryPaths(ctx: IpcContext, result: VideoDetailResult): VideoDetailResult {
  if (!result.ok || !result.video) return result
  return {
    ...result,
    video: {
      ...result.video,
      localCategoryPaths: localCategoryPathsOf(
        bindingPathMap(ctx),
        filterEnabledSources(ctx, result.video.sources)
      )
    }
  }
}

/**
 * 给视频行补齐列表侧信息：绑定后的本地分类路径、可推荐的一级分类、
 * 是否在首页海报 / 分类推荐 / 搜索推荐里。控制台「视频」页与搜索页在线结果共用。
 * 都是按本页的 id 批量查，多查几条 SELECT，不影响主查询。
 */
export function enrichVideoItems(
  ctx: IpcContext,
  items: VideoListItem[],
  options?: { includeDisabledSites?: boolean }
): VideoListItem[] {
  if (items.length === 0) return items
  // 列表要显示「绑定后类型」：把本页视频各来源的在线分类映射成本地分类路径。
  // 展示侧只算启用站点的来源；控制台带 includeDisabledSites 时保留全部，方便管理禁用站点
  const bindingPaths = bindingPathMap(ctx)
  const allSources = ctx.videoStore.listSourceCategories(items.map((item) => item.id))
  const sources = options?.includeDisabledSites ? allSources : filterEnabledSources(ctx, allSources)
  const sourcesByVideo = new Map<number, { siteId: string; categoryId: string }[]>()
  for (const source of sources) {
    const list = sourcesByVideo.get(source.videoId) ?? []
    list.push(source)
    sourcesByVideo.set(source.videoId, list)
  }

  // 首页状态：已加进海报 / 已推荐到哪些分类，视频列表直接显示出来，不用再点开看
  const homeConfig = ctx.homeStore.get()
  // 推荐只能进视频绑定的大类，弹窗按这个列表给可选目标
  const boundTops = boundTopCategoriesByVideo(
    ctx,
    items.map((item) => item.id)
  )
  const posterIds = new Set(homeConfig.posters.map((poster) => poster.videoId))
  // 搜索页底部的推荐位没有分类，人工加进来的单独标一下
  const searchRecommendIds = new Set(
    homeConfig.search.items
      .filter((item) => item.pinned && !item.removed)
      .map((item) => item.videoId)
  )
  const categoryNames = new Map(
    ctx.categoryStore.list().map((category) => [category.id, category.name])
  )
  const sectionsByVideo = new Map<number, { categoryId: string; title: string }[]>()
  for (const section of homeConfig.sections) {
    const title = section.title || categoryNames.get(section.categoryId) || ''
    for (const item of section.items) {
      // 只有人工指定的才算「推荐」：latest 里自动出现的条目即使被改过图 / 隐藏也不打这个标
      if (item.removed || !item.pinned) continue
      const list = sectionsByVideo.get(item.videoId) ?? []
      if (!list.some((entry) => entry.categoryId === section.categoryId)) {
        list.push({ categoryId: section.categoryId, title })
      }
      sectionsByVideo.set(item.videoId, list)
    }
  }

  // 卡片右上角的心形：一次取完全部收藏 key + 本页 name_key，逐条打标（不再逐条查库）
  const favoriteKeys = new Set(ctx.favoriteStore.keys())
  const nameKeys =
    favoriteKeys.size > 0
      ? ctx.videoStore.listVideoNameKeys(items.map((item) => item.id))
      : new Map<number, string>()

  return items.map((item) => ({
    ...item,
    localCategoryPaths: localCategoryPathsOf(bindingPaths, sourcesByVideo.get(item.id) ?? []),
    boundCategoryIds: boundTops.get(item.id) ?? [],
    inPoster: posterIds.has(item.id),
    homeSections: sectionsByVideo.get(item.id) ?? [],
    inSearch: searchRecommendIds.has(item.id),
    favorited: favoriteKeys.has(nameKeys.get(item.id) ?? '')
  }))
}

interface CacheEpisodeInput {
  videoId?: number
  sourceId?: number
  lineIndex?: number
  episodeIndexes?: number[]
}

interface CacheEpisodeItem {
  videoId: number
  title: string
  episodeName: string
  sourceId: number
  sourceName: string
  lineIndex: number
  episodeIndex: number
  url: string
}

/**
 * 播放页只传「视频 + 来源 + 线路 + 集下标」，真正的 m3u8 地址由主进程按详情缓存解析：
 * 渲染层不能借缓存接口下载任意 URL；多选批量一次解析多集。
 */
export async function resolveCacheEpisodes(
  ctx: IpcContext,
  input: CacheEpisodeInput | undefined
): Promise<{ ok: true; items: CacheEpisodeItem[] } | { ok: false; error: string }> {
  const videoId = Number(input?.videoId)
  const sourceId = Number(input?.sourceId)
  const lineIndex = Number(input?.lineIndex)
  const rawIndexes = Array.isArray(input?.episodeIndexes) ? input.episodeIndexes : []
  const indexes = [
    ...new Set(
      rawIndexes
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 0)
    )
  ]
  if (
    !Number.isInteger(videoId) ||
    videoId <= 0 ||
    !Number.isInteger(sourceId) ||
    sourceId <= 0 ||
    !Number.isInteger(lineIndex) ||
    lineIndex < 0 ||
    indexes.length === 0
  ) {
    return { ok: false, error: 'INVALID_INPUT' }
  }
  if (!ctx.state.videoCacheReady) return { ok: false, error: 'CACHE_UNAVAILABLE' }

  const detail = await ctx.detailCache.read(videoId, true)
  if (!detail.ok || !detail.video) return { ok: false, error: detail.error ?? 'NOT_FOUND' }
  const source = detail.video.sources.find((item) => item.id === sourceId)
  const line = source?.detail?.playLines?.[lineIndex]
  if (!source || !line) return { ok: false, error: 'NO_EPISODE' }

  const title = detail.video.name?.trim() || source.name?.trim() || '未命名视频'
  const sourceName = source.siteName?.trim() ?? ''
  const items: CacheEpisodeItem[] = []
  for (const index of indexes) {
    const episode = line.episodes[index]
    if (!episode) continue
    const url = episode.url.trim()
    if (!isHlsUrl(url)) continue
    items.push({
      videoId,
      title,
      episodeName: episode.name.trim() || `第 ${index + 1} 集`,
      sourceId,
      sourceName,
      lineIndex,
      episodeIndex: index,
      url
    })
  }
  if (items.length === 0) return { ok: false, error: 'NOT_M3U8' }
  return { ok: true, items }
}

/**
 * 该站点历史任务已经确认过的真实每页条数：同模式 + 同采集方式优先，
 * 其次取最近一条有值的记录（listProgress 已按 updated_at 倒序）。
 * 有历史值就不再联网探测；清空缓存会连带清掉进度，之后才会重新探测。
 */
export function knownPageSize(
  ctx: IpcContext,
  siteId: string,
  mode?: CollectMode,
  fetchRange?: FetchRange
): number {
  if (!ctx.state.videoCacheReady || !siteId) return 0
  const rows = ctx.videoStore.listProgress(siteId)
  const exact = rows.find(
    (row) => row.mode === mode && row.fetchRange === fetchRange && row.pageSize > 0
  )
  if (exact) return exact.pageSize
  return rows.find((row) => row.pageSize > 0)?.pageSize ?? 0
}

export function registerVideos(ctx: IpcContext): void {
  const { handleIpc, handleIpcValidated } = ctx.registry
  const { state } = ctx

  /** 封面统计的缓存：一次扫描要过一遍全库，按来源缓存 30s；样张池跟着缓存一起留着 */
  const PIC_STATS_TTL = 30 * 1000
  /** 每次请求都递增：换来源时旧的那趟扫描自动停下，不在后台白跑 */
  let picStatsRunId = 0
  const inflightPicStats = new Map<
    string,
    { runId: number; promise: Promise<PicStatsScan | null> }
  >()

  handleIpc('videos:list', (_event, query: VideoListQuery) => {
    if (!state.videoCacheReady)
      return { ...cacheUnavailable(), items: [], total: 0, page: 1, pageSize: 10 }
    const { filters, empty } = resolveVideoFilters(ctx, query)
    if (empty) return { ok: true, items: [], total: 0, page: 1, pageSize: 10 }
    const result = ctx.videoStore.listVideos(query ?? {}, filters)
    if (!result.ok || result.items.length === 0) return result
    return {
      ...result,
      items: enrichVideoItems(ctx, result.items, {
        includeDisabledSites: query?.includeDisabledSites === true
      })
    }
  })

  handleIpc('videos:count', (_event, query: VideoListQuery) => {
    if (!state.videoCacheReady) return { ...cacheUnavailable(), total: 0 }
    const { filters, empty } = resolveVideoFilters(ctx, query)
    if (empty) return { ok: true, total: 0 }
    return { ok: true, total: ctx.videoStore.countVideos(query ?? {}, filters) }
  })

  handleIpcValidated('videos:update', (input) => {
    if (!state.videoCacheReady) return { ok: false, error: 'DB' }
    const result = ctx.videoStore.updateVideo(input.videoId, input.patch)
    // 隐藏 / 换封面 / 改文案都会改变推荐页上的卡片，展示端缓存作废
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc(
    'videos:detail',
    async (_event, videoId: number, options?: { autoFetch?: boolean; includeAdult?: boolean }) => {
      if (!state.videoCacheReady) return cacheUnavailable()
      // 播放页「简介」要显示视频绑定的本地分类：详情里只有各来源的在线分类，这里按绑定关系补一次
      const result = withLocalCategoryPaths(
        ctx,
        await ctx.detailCache.read(Number(videoId), options?.autoFetch !== false)
      )
      // 关闭 18+ 时播放页 / 展示端一律看不到这类内容；控制台编辑传 includeAdult: true
      if (result.ok && result.video?.adult && state.adultHidden && options?.includeAdult !== true) {
        return { ok: false, error: 'ADULT_HIDDEN' }
      }
      return result
    }
  )

  handleIpc('videos:detail:source', async (_event, videoId: number, sourceId: number) => {
    if (!state.videoCacheReady) return cacheUnavailable()
    // 18+ 关闭时播放页整页都进不来，这里再挡一次（这个通道也能被 MCP / 控制台调用）
    if (state.adultHidden && ctx.videoStore.getVideoDetail(Number(videoId))?.adult) {
      return { ok: false, error: 'ADULT_HIDDEN' }
    }
    // 播放页先播已缓存的来源，其余来源按这个接口逐个补详情（不堵住整页渲染）
    return ctx.detailCache.readSource(Number(videoId), Number(sourceId))
  })

  handleIpc(
    'videos:detail:refresh',
    async (_event, videoId: number, options?: { force?: boolean; includeAdult?: boolean }) => {
      if (!state.videoCacheReady) return { ...cacheUnavailable(), refreshed: 0, failed: 0 }
      const result = withLocalCategoryPaths(
        ctx,
        await ctx.detailCache.refresh(Number(videoId), Boolean(options?.force))
      )
      if (result.ok && result.video?.adult && state.adultHidden && options?.includeAdult !== true) {
        return { ok: false, error: 'ADULT_HIDDEN', refreshed: 0, failed: 0 }
      }
      return result
    }
  )

  handleIpc('videos:stats', () => {
    if (!state.videoCacheReady) return { videoCount: 0, sourceCount: 0, lastCollectedAt: '' }
    return ctx.videoStore.stats()
  })

  handleIpc('videos:capacity', async (_event, options?: { sites?: boolean }) => {
    if (!state.videoCacheReady) {
      return {
        dbBytes: 0,
        dbFileBytes: 0,
        walBytes: 0,
        shmBytes: 0,
        videoCount: 0,
        sourceCount: 0,
        detailCount: 0,
        detailBytes: 0,
        logCount: 0,
        siteCount: 0,
        orphanCount: 0,
        lastCollectedAt: '',
        sites: []
      }
    }
    // 概览只要总量，传 { sites: false } 跳过分站统计（十几万条来源要 100ms 上下）
    const withSites = options?.sites !== false
    return ctx.videoStore.capacity(withSites ? siteNameMap(ctx) : undefined, withSites)
  })

  handleIpc('videos:capacity:scan', async (_event, options?: { fixMissing?: boolean }) => {
    if (!state.videoCacheReady) return { ...cacheUnavailable(), drift: null }
    const drift = await ctx.detailCache.scan(Boolean(options?.fixMissing))
    return { ...(await ctx.videoStore.capacity(siteNameMap(ctx))), drift }
  })

  /**
   * 容量页的「整理数据库」：`wal_checkpoint(TRUNCATE)` + `VACUUM` 交给 worker 线程跑，
   * 主进程不卡；采集正在跑的时候 VACUUM 会撞 SQLITE_BUSY，这时候返回 BUSY 让界面提示稍后再试。
   */
  handleIpc('videos:capacity:vacuum', async () => {
    if (!state.videoCacheReady) {
      return {
        ok: false,
        error: 'FAILED' as const,
        beforeBytes: 0,
        afterBytes: 0,
        freedBytes: 0,
        elapsedMs: 0,
        freeBytes: 0
      }
    }
    const result = await vacuumDatabase(ctx.paths.videoCacheFile)
    if (result.ok) {
      // worker 那边刚收尾时主连接的 WAL 可能还压着（启动 / 采集的写入），
      // 先让主连接把 WAL 合并回去再量体积，否则「整理后」反而显得更大
      checkpointDatabase(ctx.videoStore.connection())
      const after = databaseFileSizes(ctx.paths.videoCacheFile).total
      result.afterBytes = after
      result.freedBytes = Math.max(0, result.beforeBytes - after)
    }
    ctx.logger.info('db', '整理缓存库', {
      ok: result.ok,
      error: result.error ?? '',
      beforeBytes: result.beforeBytes,
      afterBytes: result.afterBytes,
      freedBytes: result.freedBytes,
      elapsedMs: result.elapsedMs
    })
    return result
  })

  /**
   * 容量页的「清理无来源视频」：正常流程（删站点 / 全量替换 / 采集重算）都不会留下这种行，
   * 只有旧版本、中断或手工改库才会出现。一次事务删完，数量很少，所以直接同步返回。
   */
  handleIpc('videos:orphans:clear', () => {
    if (!state.videoCacheReady) return { ...cacheUnavailable(), videos: 0, edits: 0 }
    const result = ctx.videoStore.purgeOrphanVideos()
    if (result.videos > 0) invalidateHomeFeed(ctx)
    return { ok: true, ...result }
  })

  handleIpc('videos:details:clear', async (_event, options?: { siteId?: string }) => {
    if (!state.videoCacheReady) return cacheUnavailable()
    return ctx.detailCache.clear(options?.siteId ? String(options.siteId) : undefined)
  })

  /* ── IPC：详情缓存自动清理（E-08） ── */

  handleIpc('videos:detail:cleanup:status', () => ctx.detailCleanup.status())

  handleIpc('videos:detail:cleanup:run', () => ctx.detailCleanup.run('manual'))

  /**
   * 控制台「封面」分区的批量同步：把已有 videos.pic 按选定来源重写一遍。
   * 单次运行；进度推给发起的渲染进程（节流，完成那条不丢），取消在批次边界生效。
   * 状态同时保存在主进程里，页面切走再回来可以回填，不会出现「按钮点不动」。
   */
  let picsCleanRunning = false
  let picsCleanCancelled = false
  let picsCleanSiteId = ''
  let picsCleanStartedAt = ''
  let picsCleanProgress: PicCleanProgress | null = null
  let picsCleanLast: PicCleanOutcome | null = null

  /** 当前选中的来源：传了就用传的（页面可以先预览未保存的来源），失效 id 回落到主来源 */
  function resolvePicRuleSite(requested?: string): string {
    const siteId = (requested ?? ctx.appSettingsStore.get().defaultPicSiteId).trim()
    if (siteId && ctx.siteStore.list().some((site) => site.id === siteId)) return siteId
    return ''
  }

  handleIpc('videos:pics:clean', async (event, input?: { siteId?: string }) => {
    if (!state.videoCacheReady) {
      return {
        ok: false,
        error: 'CACHE_UNAVAILABLE',
        total: 0,
        changed: 0,
        skipped: 0,
        cancelled: false
      }
    }
    if (picsCleanRunning) {
      return {
        ok: false,
        error: 'ALREADY_RUNNING',
        total: 0,
        changed: 0,
        skipped: 0,
        cancelled: false
      }
    }
    const siteId = resolvePicRuleSite(input?.siteId)
    const startedAt = new Date().toISOString()
    const startedMs = Date.now()
    picsCleanRunning = true
    picsCleanCancelled = false
    picsCleanSiteId = siteId
    picsCleanStartedAt = startedAt
    picsCleanProgress = { processed: 0, total: 0, changed: 0, skipped: 0, percent: 0 }
    picsCleanLast = null
    let lastReport = 0
    try {
      const result = await ctx.videoStore.cleanPics(
        siteId,
        (progress) => {
          picsCleanProgress = progress
          const now = Date.now()
          if (progress.percent < 100 && now - lastReport < 100) return
          lastReport = now
          if (!event.sender.isDestroyed()) event.sender.send('videos:pics:clean:progress', progress)
        },
        () => picsCleanCancelled
      )
      picsCleanLast = {
        ...result,
        siteId,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs
      }
      if (result.changed > 0 || result.cancelled) invalidateHomeFeed(ctx)
      return result
    } catch (error) {
      console.error('同步封面失败', error)
      return { ok: false, error: 'DB', total: 0, changed: 0, skipped: 0, cancelled: false }
    } finally {
      picsCleanRunning = false
      picsCleanCancelled = false
      picsCleanProgress = null
    }
  })

  handleIpc('videos:pics:clean:status', (): PicCleanStatus => {
    return {
      ok: true,
      running: picsCleanRunning,
      cancelling: picsCleanCancelled,
      progress: picsCleanProgress,
      siteId: picsCleanSiteId,
      startedAt: picsCleanStartedAt,
      lastResult: picsCleanLast
    }
  })

  handleIpc('videos:pics:clean:cancel', () => {
    picsCleanCancelled = true
  })

  /** 封面统计的失败结果：形状固定，调用方只要 ok:false 就会显示重试 */
  function picStatsUnavailable(error: string): PicCleanStats {
    return {
      ok: false,
      error,
      siteId: '',
      total: 0,
      covered: 0,
      stale: 0,
      empty: 0,
      manual: 0,
      sites: [],
      samples: []
    }
  }

  /**
   * 取封面统计：命中缓存直接回；同一个来源已经在扫就复用那一趟；
   * 换了来源就递增 runId 让旧扫描自己停下。返回 null = 这趟被更新的请求顶掉了。
   */
  function loadPicStats(siteId: string): Promise<PicStatsScan | null> {
    const hit =
      state.picStatsCache &&
      state.picStatsCache.key === siteId &&
      Date.now() - state.picStatsCache.at < PIC_STATS_TTL
        ? state.picStatsCache
        : null
    if (hit) return Promise.resolve(hit.scan)
    const running = inflightPicStats.get(siteId)
    if (running && running.runId === picStatsRunId) return running.promise
    const runId = ++picStatsRunId
    const promise = ctx.videoStore
      .scanPicStats(siteId, () => runId !== picStatsRunId)
      .then((scan) => {
        if (scan) state.picStatsCache = { key: siteId, at: Date.now(), scan }
        return scan
      })
      .catch((error) => {
        console.error('读取封面统计失败', error)
        return null
      })
      .finally(() => {
        if (inflightPicStats.get(siteId)?.runId === runId) inflightPicStats.delete(siteId)
      })
    inflightPicStats.set(siteId, { runId, promise })
    return promise
  }

  /** 从扫描留下的两组池子里挑 8 条：会变的优先，不足再用不变（且不重复）补齐 */
  function pickPicSamples(scan: PicStatsScan): PicSample[] {
    const pick = (pool: PicSample[], count: number): PicSample[] => {
      const copy = [...pool]
      // 洗牌：同一趟扫描的池子也能「换一批」
      for (let index = copy.length - 1; index > 0; index -= 1) {
        const swap = Math.floor(Math.random() * (index + 1))
        ;[copy[index], copy[swap]] = [copy[swap], copy[index]]
      }
      return copy.slice(0, count)
    }
    const changed = pick(scan.changed, 8)
    if (changed.length >= 8) return changed
    // 池子里剩下的不变样张里随机补，别和已经挑出来的重复
    const used = new Set(changed.map((sample) => sample.videoId))
    const rest = pick(
      scan.same.filter((sample) => !used.has(sample.videoId)),
      8 - changed.length
    )
    return [...changed, ...rest]
  }

  /**
   * 封面规则统计 + 效果抽样。扫描本身分批让出主线程（52 万部 1.7 秒），这里只做缓存、
   * 去重和抽样轮换，所以「换一批」和切换来源都不会再把主进程卡住。
   */
  handleIpc(
    'videos:pics:stats',
    async (_event, options?: { siteId?: string }): Promise<PicCleanStats> => {
      if (!state.videoCacheReady) return picStatsUnavailable('CACHE_UNAVAILABLE')
      const siteId = resolvePicRuleSite(options?.siteId)
      const scan = await loadPicStats(siteId)
      if (!scan) return { ...picStatsUnavailable('DB'), siteId }
      return { ok: true, siteId, ...scan.counts, samples: pickPicSamples(scan) }
    }
  )

  /**
   * 容量页「删除站点数据」：这个站点的来源、只属于它的视频（连人工编辑）、详情文件、
   * 采集进度与采集日志一次清掉。站点本身、在线 / 本地分类、绑定与定时计划在业务库里，不动。
   * 走和改地址 / 删站点同一条清理队列（按站点串行），所以采集器入队时也能等到它删完。
   */
  handleIpc(
    'videos:site:purge',
    async (_event, input?: { siteId?: string }): Promise<VideoSitePurgeResult> => {
      const empty: VideoSitePurgeResult = {
        ok: false,
        sources: 0,
        videos: 0,
        shared: 0,
        detailCount: 0,
        detailBytes: 0,
        logs: 0
      }
      if (!state.videoCacheReady) return { ...empty, error: 'CACHE_UNAVAILABLE' }
      const siteId = String(input?.siteId ?? '').trim()
      if (!siteId) return { ...empty, error: 'INVALID_INPUT' }
      // 先量好这个站点的详情体积，删完就查不到了
      const before = (await ctx.videoStore.capacity(siteNameMap(ctx))).sites.find(
        (row) => row.siteId === siteId
      )
      const removed = await scheduleSiteCachePurge(ctx, siteId)
      if (!removed) return { ...empty, error: 'DB' }
      const logs = ctx.collectLogs.clear(siteId)
      return {
        ok: true,
        sources: removed.sources,
        videos: removed.videos,
        shared: removed.shared,
        detailCount: before?.detailCount ?? 0,
        detailBytes: before?.detailBytes ?? 0,
        logs
      }
    }
  )

  handleIpc('videos:progress', (_event, siteId?: string) => {
    if (!state.videoCacheReady) return []
    return ctx.videoStore.listProgress(siteId ? String(siteId) : undefined)
  })

  /**
   * 一键清空采集进度：只在没有任务在跑 / 排队时允许。
   * 检索关键词跟着进度一起清，已采集的视频、详情、日志都不动。
   */
  handleIpc('videos:progress:clear', () => {
    if (!state.videoCacheReady) return { ok: false, error: 'CACHE_UNAVAILABLE' }
    const busy = ctx.videoStore
      .listProgress()
      .some(
        (row) => row.status === 'queued' || row.status === 'running' || row.status === 'replacing'
      )
    if (busy) return { ok: false, error: 'BUSY' }
    return { ok: true, removed: ctx.videoStore.clearProgress() }
  })

  handleIpc('videos:collect:start', async (_event, input: VideoCollectStartInput) => {
    if (!state.videoCacheReady) return cacheUnavailable()
    const siteId = String(input?.siteId ?? '').trim()
    const isSearch = input?.mode === 'search'
    // 禁用的站点不再采集：手动 / 检索 / 定时都不入队（缓存数据保留，重新启用即可恢复）
    if (ctx.siteStore.list().find((site) => site.id === siteId)?.disabled) {
      return { ok: false, error: 'SITE_DISABLED' }
    }
    // 同一模式与方式已经在跑 / 排队时不用探测；检索走的是追加关键词，也不探测
    const range = input?.mode === 'full' || isSearch ? 'all' : input?.fetchRange
    const live = ctx.videoStore
      .listProgress(siteId)
      .some(
        (row) =>
          row.mode === input?.mode &&
          row.fetchRange === range &&
          (row.status === 'queued' || row.status === 'running' || row.status === 'replacing')
      )
    let pageSize = clampPageSize(input?.pageSize)
    if (!pageSize && !live && !isSearch) {
      // 历史任务用过真实页大小就直接复用，只有完全没记录时才试抓一页
      pageSize = knownPageSize(ctx, siteId, input?.mode, range)
      if (!pageSize) {
        const site = ctx.siteStore.list().find((item) => item.id === siteId)
        if (site) pageSize = (await probePageSize(site)).pageSize
      }
    }
    // 检索：历史值优先，没有就按默认 100；首屏响应里的 pagesize 会自愈，不必联网探测
    if (isSearch && !pageSize)
      pageSize = knownPageSize(ctx, siteId, 'search', 'all') || DEFAULT_PAGE_SIZE
    return ctx.collector.enqueue({ ...input, pageSize: pageSize || undefined }, 'manual')
  })

  handleIpc(
    'videos:collect:cancel',
    (
      _event,
      input: {
        siteId: string
        mode?: VideoCollectStartInput['mode']
        fetchRange?: VideoCollectStartInput['fetchRange']
      }
    ) => {
      if (!state.videoCacheReady) return { ok: false, error: 'CACHE_UNAVAILABLE' }
      return ctx.collector.cancel(input)
    }
  )

  handleIpc(
    'videos:logs:list',
    (
      _event,
      query?: {
        siteId?: string
        level?: 'info' | 'warn' | 'error'
        since?: string
        order?: 'newest' | 'oldest'
        limit?: number
      }
    ) => {
      if (!state.videoCacheReady) return { ok: false, logs: [], error: 'CACHE_UNAVAILABLE' }
      // 日志是异步批量落库的，读之前先落完队列，避免刚发生的告警读不到
      ctx.collectLogs.flush()
      return { ok: true, logs: ctx.collectLogs.list(query ?? {}) }
    }
  )

  handleIpc('videos:logs:clear', (_event, options?: { siteId?: string }) => {
    if (!state.videoCacheReady) return { ok: false }
    return {
      ok: true,
      removed: ctx.collectLogs.clear(options?.siteId ? String(options.siteId) : undefined)
    }
  })

  handleIpc('videos:clear', async () => {
    if (!state.videoCacheReady) return cacheUnavailable()
    ctx.collector.suspend()
    ctx.scheduler.stop()
    await ctx.collector.cancelAll()
    // 有站点正在后台清理时先等它删完，否则它会在重建之后再去删一遍详情目录
    await waitSiteCachePurge(ctx)
    // 只为了算「释放了多少」，不需要按站点分组
    const before = await ctx.videoStore.capacity(undefined, false)
    try {
      await ctx.detailCache.removeAll()
      await ctx.videoStore.rebuild()
      state.videoCacheReady = true
    } catch {
      state.videoCacheReady = false
      return { ok: false, error: 'DB' }
    }
    state.videoCacheReady = true
    // 清空缓存的语义是整个缓存库重建：队列里还没落库的日志一并丢弃
    ctx.collectLogs.clear()
    // 推荐配置（海报 / 分类轨道 / 搜索推荐）里的条目全指向刚删掉的视频，
    // 留着只会是一片「视频已丢失」，所以跟着一起清空（自定义图片也删）
    ctx.homeStore.clear()
    ctx.collector.resume()
    ctx.scheduler.start()
    // 缓存库整体重建，推荐页的卡片全部作废
    invalidateHomeFeed(ctx)
    // 视频 id 全变了：收藏 / 进度都按 name_key 重新接回（这里只把收藏的 video_id 回填）
    reconcileFavoriteUpdates(ctx, false)
    return { ok: true, freedBytes: before.dbBytes + before.detailBytes }
  })

  /* ── IPC：备份与恢复 ── */

  handleIpc('backup:list', () => ctx.backupStore.list())

  handleIpc('backup:create', () => ctx.backupStore.create())

  handleIpc('backup:remove', (_event, id: string) => ctx.backupStore.remove(String(id)))

  handleIpc('backup:openFolder', async () => {
    // openPath 成功时返回空字符串，失败时返回错误描述
    const error = await shell.openPath(ctx.backupStore.directory())
    return error === ''
  })

  handleIpc('backup:export', async (_event, id: string) => {
    const record = ctx.backupStore.list().records.find((item) => item.id === String(id))
    if (!record) return { ok: false, error: 'NOT_FOUND' }
    const options: Electron.SaveDialogOptions = {
      title: '保存备份文件',
      defaultPath: join(app.getPath('downloads'), record.id),
      filters: [{ name: '映盒影院备份', extensions: ['json'] }]
    }
    const mainWindow = ctx.appWindow.getMainWindow()
    const result = mainWindow
      ? await dialog.showSaveDialog(mainWindow, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    return ctx.backupStore.exportTo(record.id, result.filePath)
  })

  handleIpc('backup:pick', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '选择备份文件',
      properties: ['openFile'],
      filters: [
        { name: '映盒影院备份', extensions: ['json'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    }
    const mainWindow = ctx.appWindow.getMainWindow()
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return { ok: false, canceled: true }
    return ctx.backupStore.inspect(result.filePaths[0])
  })

  handleIpcValidated('backup:restore', async (source) => {
    const result = ctx.backupStore.restore(source)
    // 站点分类被整体替换，之前「重新获取」的待确认结果全部作废
    if (result.ok) {
      state.pendingCategoryRefresh.clear()
      if (state.videoCacheReady) await ctx.collector.cancelAll()
      // 恢复前先让后台清理收尾，避免它按旧站点 id 把刚恢复的数据删掉
      await waitSiteCachePurge(ctx)
      await reconcileVideoCache(ctx)
      // 备份里可能是另一批站点 id，失效的默认 pic 来源配置直接清掉
      const defaultPicSiteId = ctx.appSettingsStore.get().defaultPicSiteId
      if (defaultPicSiteId && !ctx.siteStore.list().some((site) => site.id === defaultPicSiteId)) {
        ctx.appSettingsStore.setDefaultPicSite('')
      }
      // 分类 / 绑定被整体替换，推荐页那份缓存不再可信；禁用站点与 18+ 状态也要重新灌一次
      refreshDisabledSites(ctx)
      refreshAdultVisibility(ctx)
      // 收藏被备份整体替换：重新对一次更新角标（不弹通知，恢复本身就是用户操作）
      if (state.videoCacheReady) reconcileFavoriteUpdates(ctx, false)
    }
    return result
  })
}
