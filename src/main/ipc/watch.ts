import { ipcMain } from 'electron'
import {
  WATCH_MAX_ROWS,
  type WatchClearInput,
  type WatchProgressInput,
  type WatchProgressRow
} from '../watch-store'
import type { VideoListItem } from '../video-types'
import { ipcSchemas } from '../../shared/ipc'
import type { IpcContext } from './context'
import { invalidateHomeFeed, resolveVideoFilters } from './shared'

/**
 * 播放页的进度上报。
 *
 * - `token` 比当前播放载荷旧的一律丢掉：`player:load` 复用同一个窗口时，
 *   旧会话卸载时的上报可能晚于新会话，不能让它把新进度盖回旧位置。
 * - 缓存库不可用 / 视频已被删时不写脏数据（A-01 的 VIDEO_MISSING）。
 */
export function saveWatchProgress(
  ctx: IpcContext,
  input: WatchProgressInput
): {
  ok: boolean
  error?: string
  row?: WatchProgressRow
} {
  if (!ctx.state.videoCacheReady) return { ok: false, error: 'VIDEO_MISSING' }
  const token = Number(input?.token)
  if (Number.isFinite(token) && token > 0 && token < ctx.playerWindows.token()) {
    return { ok: false, error: 'STALE' }
  }
  return ctx.watchStore.save(input ?? ({} as WatchProgressInput))
}

/** 展示端「继续观看」/「播放历史」的一条：进度 + 当前缓存里的视频信息 */
interface WatchRecentEntry {
  videoKey: string
  videoId: number
  name: string
  pic: string
  picCandidates: string[]
  note: string
  /** 一行简介（历史记录页显示一行，超出省略） */
  intro: string
  /** 缓存里的在线分类名（如「动漫」） */
  categoryName: string
  /** 采集到的类型（如「国产动漫」） */
  vodClass: string
  /** 最后更新时间（如「2026-11-28」，历史页拼在类型行里） */
  latestTime: string
  sourceId: number
  lineIndex: number
  episodeIndex: number
  episodeName: string
  position: number
  duration: number
  /** 0–100，播放页卡片底部进度条用 */
  percent: number
  /** 这一集有没有播完（历史记录页显示「已看完」） */
  finished: boolean
  updatedAt: string
}

/**
 * 最近观看 / 播放历史：每行是一条进度，这里解析成展示端条目。
 *
 * 缓存 id 只用于加速，必须先核对 `name_key`：清库重建后 id 会从头分配，
 * 老 id 可能已经指向另一部片，直接拿来用会把进度挂到不相干的视频上。
 * 对不上的按 `name_key` 找回新 id 并回填；回填后仍对不上、或视频已被删 / 隐藏的，宁可少一条也不显示。
 */
function resolveWatchEntries(ctx: IpcContext, rows: WatchProgressRow[]): WatchRecentEntry[] {
  if (rows.length === 0) return []
  /** 同一部剧可能有多集都有进度（继续观看按视频去重后一般只剩一集，这里再兜一层） */
  const byKey = new Map<string, WatchProgressRow>()
  for (const row of rows) if (!byKey.has(row.videoKey)) byKey.set(row.videoKey, row)
  let picks = [...byKey.values()]
  const identity = ctx.videoStore.listVideoNameKeys(picks.map((row) => row.videoId))
  const items = new Map(
    ctx.videoStore.listVideosByIds(picks.map((row) => row.videoId)).map((item) => [item.id, item])
  )

  // 缓存重建后 video_id 会变（或已指向别的片）：按 name_key 找回来，顺手把行里的 id 更新掉
  const missing = picks.filter((row) => identity.get(row.videoId) !== row.videoKey)
  if (missing.length > 0) {
    const found = ctx.videoStore.findVideoIdsByNameKeys(missing.map((row) => row.videoKey))
    const rebinds: { videoKey: string; videoId: number }[] = []
    for (const row of missing) {
      const id = found.get(row.videoKey)
      if (id) rebinds.push({ videoKey: row.videoKey, videoId: id })
    }
    if (rebinds.length > 0) {
      ctx.watchStore.rebind(rebinds)
      for (const item of ctx.videoStore.listVideosByIds(rebinds.map((entry) => entry.videoId))) {
        items.set(item.id, item)
      }
      picks = picks.map((row) => {
        const id = found.get(row.videoKey)
        return id ? { ...row, videoId: id } : row
      })
    }
  }

  // 回填后的最终校验：name_key 对不上的行不显示，宁可少一条也不挂错片
  const finalIdentity = ctx.videoStore.listVideoNameKeys(picks.map((row) => row.videoId))
  const result: WatchRecentEntry[] = []
  for (const row of picks) {
    if (finalIdentity.get(row.videoId) !== row.videoKey) continue
    const item = items.get(row.videoId)
    // 视频被隐藏 / 只剩禁用来源 / 18+ 隐藏时 listVideosByIds 已经把它滤掉了
    if (!item || item.hidden) continue
    result.push({
      videoKey: row.videoKey,
      videoId: item.id,
      name: item.name,
      pic: item.pic,
      picCandidates: item.picCandidates,
      note: item.note,
      intro: item.introExcerpt,
      categoryName: item.categoryName,
      vodClass: item.vodClass,
      latestTime: item.latestTime,
      sourceId: row.sourceId,
      lineIndex: row.lineIndex,
      episodeIndex: row.episodeIndex,
      episodeName: row.episodeName,
      position: Math.round(row.position * 10) / 10,
      duration: Math.round(row.duration * 10) / 10,
      percent: row.duration > 0 ? Math.round((row.position / row.duration) * 100) : 0,
      finished: row.finished,
      updatedAt: row.updatedAt
    })
  }
  return result
}

/** 「继续观看」：未看完的最近一批，每个视频一行（由 watchStore.recent 保证） */
function readWatchRecent(
  ctx: IpcContext,
  limit: number
): { ok: boolean; items: WatchRecentEntry[] } {
  if (!ctx.state.videoCacheReady) return { ok: true, items: [] }
  return { ok: true, items: resolveWatchEntries(ctx, ctx.watchStore.recent(limit)) }
}

/**
 * 播放历史（历史记录页）：和「继续观看」同一套条目口径，但不排除已经看完的集；
 * `offset` 按视频算，`total` 是历史里一共涉及多少部片。
 *
 * `categoryId` 传本地一级分类 id 时只返回该分类（含子分类）下的视频：
 * 进度表里没有分类，只能先把全部历史行按 `name_key` 换成缓存 id，再看这些视频的
 * 来源有没有命中这个分类绑定的在线分类。历史最多 5000 行，一次全量解析在几十毫秒内，
 * 换来的是「分类页的 total 和分页都准」——只筛当前一页的话翻页会漂。
 */
function readWatchHistory(
  ctx: IpcContext,
  limit: number,
  offset: number,
  categoryId?: string
): { ok: boolean; items: WatchRecentEntry[]; total: number } {
  if (!ctx.state.videoCacheReady) return { ok: true, items: [], total: 0 }
  const category = typeof categoryId === 'string' ? categoryId.trim() : ''
  if (!category) {
    return {
      ok: true,
      items: resolveWatchEntries(ctx, ctx.watchStore.history(limit, offset)),
      total: ctx.watchStore.historyCount()
    }
  }
  const { filters, empty } = resolveVideoFilters(ctx, {
    categoryId: category,
    visibility: 'shown'
  })
  if (empty || !filters) return { ok: true, items: [], total: 0 }
  const pairs = new Set(filters.map((filter) => `${filter.siteId}\u0000${filter.categoryId}`))
  const rows = ctx.watchStore.history(WATCH_MAX_ROWS, 0)
  const rowIds = ctx.videoStore.findVideoIdsByNameKeys(rows.map((row) => row.videoKey))
  const videoIds = [...new Set(rows.map((row) => rowIds.get(row.videoKey) ?? 0))].filter(
    (id) => id > 0
  )
  const allowed = new Set<number>()
  for (const source of ctx.videoStore.listSourceCategories(videoIds)) {
    if (pairs.has(`${source.siteId}\u0000${source.categoryId}`)) allowed.add(source.videoId)
  }
  const matched = rows.filter((row) => {
    const videoId = rowIds.get(row.videoKey) ?? 0
    return videoId > 0 && allowed.has(videoId)
  })
  return {
    ok: true,
    items: resolveWatchEntries(ctx, matched.slice(offset, offset + limit)),
    total: matched.length
  }
}

/** 收藏列表的一条：视频失效时仍用 name 快照显示「已失效」占位 */
interface FavoriteEntry {
  videoKey: string
  videoId: number
  name: string
  createdAt: string
  seenEpisodeCount: number
  seenSourceCount: number
  hasUpdate: boolean
  lastUpdateAt: string
  /** 当前详情里的集数（「更新至 N 集」角标） */
  episodeCount: number
  /** 有没看完的观看进度（卡片按钮显示「继续观看」） */
  hasProgress: boolean
  item?: VideoListItem
}

/** 收藏列表：先按 name_key 反查回填，再读出视频信息；失效的保留占位 */
function readFavorites(ctx: IpcContext): { ok: boolean; items: FavoriteEntry[] } {
  const rows = ctx.favoriteStore.list()
  if (rows.length === 0) return { ok: true, items: [] }
  // 展示端口径：隐藏视频 / 关闭 18+ 时的 18+ 内容、只剩禁用来源的视频都不出现。
  // 但「视频已经彻底没了」要保留占位（让用户能删掉这条收藏），所以再读一份管理口径做对照。
  const visible = new Map<number, VideoListItem>()
  const known = new Map<number, VideoListItem>()
  /** 每行 id 当前的 name_key：不匹配说明缓存重建后 id 已指向别的片 */
  let identity = new Map<number, string>()
  if (ctx.state.videoCacheReady) {
    identity = ctx.videoStore.listVideoNameKeys(rows.map((row) => row.videoId))
    for (const item of ctx.videoStore.listVideosByIds(rows.map((row) => row.videoId))) {
      visible.set(item.id, item)
    }
    for (const item of ctx.videoStore.listVideosByIds(
      rows.map((row) => row.videoId),
      {
        includeDisabledSites: true,
        includeAdult: true
      }
    )) {
      known.set(item.id, item)
    }
    const missing = rows.filter((row) => identity.get(row.videoId) !== row.videoKey)
    if (missing.length > 0) {
      const found = ctx.videoStore.findVideoIdsByNameKeys(missing.map((row) => row.videoKey))
      const rebinds: { videoKey: string; videoId: number }[] = []
      for (const row of missing) {
        const id = found.get(row.videoKey)
        if (id) rebinds.push({ videoKey: row.videoKey, videoId: id })
      }
      if (rebinds.length > 0) {
        ctx.favoriteStore.rebind(rebinds)
        for (const item of ctx.videoStore.listVideosByIds(rebinds.map((entry) => entry.videoId))) {
          visible.set(item.id, item)
        }
        for (const item of ctx.videoStore.listVideosByIds(
          rebinds.map((entry) => entry.videoId),
          {
            includeDisabledSites: true,
            includeAdult: true
          }
        )) {
          known.set(item.id, item)
        }
      }
      identity = ctx.videoStore.listVideoNameKeys(rows.map((row) => row.videoId))
    }
  }
  const countsById = ctx.state.videoCacheReady
    ? new Map(ctx.videoStore.listVideoCounts([...known.keys()]).map((count) => [count.id, count]))
    : new Map<number, { id: number; episodeCount: number; sourceCount: number }>()

  const items: FavoriteEntry[] = []
  const progressKeys = ctx.watchStore.unfinishedKeys()
  for (const row of rows) {
    // id 对不上 name_key（缓存重建后 id 被别的片占用 / 已删除）：按「已失效」占位，
    // 绝不能拿当前 id 对应的另一部片来展示
    if (identity.get(row.videoId) !== row.videoKey) {
      items.push({
        videoKey: row.videoKey,
        videoId: row.videoId,
        name: row.name,
        createdAt: row.createdAt,
        seenEpisodeCount: row.seenEpisodeCount,
        seenSourceCount: row.seenSourceCount,
        hasUpdate: row.hasUpdate,
        lastUpdateAt: row.lastUpdateAt,
        episodeCount: 0,
        hasProgress: progressKeys.has(row.videoKey)
      })
      continue
    }
    const found = visible.get(row.videoId)
    if (!found) {
      // 缓存里还有，但当前展示端看不到（隐藏 / 18+ / 只剩禁用站点）：不展示也不提示已失效
      if (known.has(row.videoId)) continue
      items.push({
        videoKey: row.videoKey,
        videoId: row.videoId,
        name: row.name,
        createdAt: row.createdAt,
        seenEpisodeCount: row.seenEpisodeCount,
        seenSourceCount: row.seenSourceCount,
        hasUpdate: row.hasUpdate,
        lastUpdateAt: row.lastUpdateAt,
        episodeCount: 0,
        hasProgress: progressKeys.has(row.videoKey)
      })
      continue
    }
    if (found.hidden) continue
    items.push({
      videoKey: row.videoKey,
      videoId: found.id,
      name: found.name,
      createdAt: row.createdAt,
      seenEpisodeCount: row.seenEpisodeCount,
      seenSourceCount: row.seenSourceCount,
      hasUpdate: row.hasUpdate,
      lastUpdateAt: row.lastUpdateAt,
      episodeCount: countsById.get(found.id)?.episodeCount ?? 0,
      hasProgress: progressKeys.has(row.videoKey),
      item: found
    })
  }
  return { ok: true, items }
}

/** 追剧更新对账的防抖定时器：详情写入 / 采集完成 / 启动都会触发一次 */
let favoriteReconcileTimer: ReturnType<typeof setTimeout> | null = null
let favoriteReconcileNotify = false

export function scheduleFavoriteReconcile(ctx: IpcContext, notify: boolean): void {
  favoriteReconcileNotify = favoriteReconcileNotify || notify
  if (favoriteReconcileTimer) return
  favoriteReconcileTimer = setTimeout(() => {
    favoriteReconcileTimer = null
    const shouldNotify = favoriteReconcileNotify
    favoriteReconcileNotify = false
    reconcileFavoriteUpdates(ctx, shouldNotify)
  }, 1500)
}

/**
 * 追剧更新检测（A-07）：拿收藏时记下的集数 / 来源数快照和当前值比较，
 * 变大就置 `has_update` 并记时间；一次采集只发一条聚合通知，不按片刷屏。
 */
export function reconcileFavoriteUpdates(
  ctx: IpcContext,
  notify: boolean
): {
  changed: number
  entries: { videoKey: string; name: string; episodeCount: number }[]
} {
  if (!ctx.state.videoCacheReady) return { changed: 0, entries: [] }
  const favorites = ctx.favoriteStore.list()
  if (favorites.length === 0) return { changed: 0, entries: [] }

  const countsById = new Map(
    ctx.videoStore
      .listVideoCounts(favorites.map((row) => row.videoId))
      .map((count) => [count.id, count] as const)
  )
  // 同一个理由：id 必须和 name_key 对得上，否则缓存重建后的旧 id 会把别的片的集数当成自己的
  const identity = ctx.videoStore.listVideoNameKeys(favorites.map((row) => row.videoId))
  const resolvedByKey = new Map<string, number>()
  const missing = favorites.filter((row) => identity.get(row.videoId) !== row.videoKey)
  if (missing.length > 0) {
    const found = ctx.videoStore.findVideoIdsByNameKeys(missing.map((row) => row.videoKey))
    const rebinds: { videoKey: string; videoId: number }[] = []
    for (const row of missing) {
      const id = found.get(row.videoKey)
      if (!id) continue
      resolvedByKey.set(row.videoKey, id)
      rebinds.push({ videoKey: row.videoKey, videoId: id })
    }
    if (rebinds.length > 0) {
      ctx.favoriteStore.rebind(rebinds)
      for (const count of ctx.videoStore.listVideoCounts(rebinds.map((entry) => entry.videoId))) {
        countsById.set(count.id, count)
      }
    }
  }

  const now = new Date().toISOString()
  const entries = favorites.map((row) => {
    const id =
      identity.get(row.videoId) === row.videoKey
        ? row.videoId
        : (resolvedByKey.get(row.videoKey) ?? 0)
    const counts = countsById.get(id)
    return {
      videoKey: row.videoKey,
      counts: {
        episodeCount: counts?.episodeCount ?? 0,
        sourceCount: counts?.sourceCount ?? 0
      },
      at: now
    }
  })
  const result = ctx.favoriteStore.applyUpdates(entries)
  if (notify && result.changed > 0) {
    const names = result.entries
      .slice(0, 3)
      .map((entry) => `《${entry.name}》`)
      .join('、')
    ctx.notifications.notify({
      title: '追剧更新',
      body:
        result.entries.length > 3
          ? `${names} 等 ${result.entries.length} 部有新集`
          : `${names} 有新集了`,
      route: 'favorites'
    })
  }
  return result
}

/** 退出前取消还没跑的追剧对账（别在关库之后再查一次） */
export function disposeFavoriteReconcile(): void {
  if (favoriteReconcileTimer) {
    clearTimeout(favoriteReconcileTimer)
    favoriteReconcileTimer = null
  }
}

export function registerWatch(ctx: IpcContext): void {
  const { handleIpc, handleIpcValidated } = ctx.registry
  const { watchStore, favoriteStore, videoStore } = ctx

  handleIpcValidated('watch:progress', (input) => saveWatchProgress(ctx, input))
  // 播放页关窗最后一下用 ipcRenderer.send（不等返回）：同一通道再注册一份 fire-and-forget，
  // 同样过 schema，非法载荷直接丢弃（saveWatchProgress 本身也会兜底）
  ipcMain.on('watch:progress', (_event, raw: unknown) => {
    const parsed = ipcSchemas['watch:progress'].safeParse(raw)
    if (parsed.success) saveWatchProgress(ctx, parsed.data)
  })

  handleIpc('watch:recent', (_event, options?: { limit?: number }) =>
    readWatchRecent(ctx, Math.min(Math.max(Number(options?.limit) || 20, 1), 50))
  )

  // 历史记录页按视频分页：一次 30 部，最多 100 部（off 之后的页同样按视频算）；
  // 带 categoryId 时只返回该本地一级分类（含子分类）下的视频
  handleIpc(
    'watch:history',
    (_event, options?: { limit?: number; offset?: number; categoryId?: string }) => {
      const limit = Math.min(Math.max(Number(options?.limit) || 30, 1), 100)
      const offset = Math.max(Math.floor(Number(options?.offset) || 0), 0)
      return readWatchHistory(ctx, limit, offset, options?.categoryId)
    }
  )

  handleIpc('watch:forVideo', (_event, videoId: number) => {
    if (!ctx.state.videoCacheReady) return { ok: true, items: [] }
    return { ok: true, items: watchStore.forVideo(Number(videoId)) }
  })

  handleIpc('watch:clear', (_event, input?: WatchClearInput) => {
    const result = watchStore.clear(input ?? {})
    return { ok: true, ...result }
  })

  handleIpc('watch:latest', (_event, videoId: number) => {
    if (!ctx.state.videoCacheReady) return { ok: false, error: 'CACHE_UNAVAILABLE' }
    const identity = videoStore.getVideoIdentity(Number(videoId))
    if (!identity) return { ok: false, error: 'VIDEO_MISSING' }
    const row = watchStore.latestFor(identity.nameKey)
    return { ok: true, item: row }
  })

  handleIpc('favorites:list', () => {
    // 先对一次更新角标，列表里的「更新至 N 集」就是最新的
    reconcileFavoriteUpdates(ctx, false)
    return readFavorites(ctx)
  })

  handleIpc('favorites:keys', () => {
    if (!ctx.state.videoCacheReady) return { ok: true, keys: [] }
    return { ok: true, keys: favoriteStore.keys() }
  })

  /** 播放窗标题栏的心形：渲染层只有 videoId，按 name_key 查一次在不在收藏里 */
  handleIpc('favorites:get', (_event, videoId: number) => {
    if (!ctx.state.videoCacheReady) return { ok: false, favorited: false }
    const identity = videoStore.getVideoIdentity(Number(videoId))
    if (!identity) return { ok: false, favorited: false }
    return { ok: true, favorited: favoriteStore.has(identity.nameKey) }
  })

  handleIpcValidated('favorites:toggle', (input) => {
    if (!ctx.state.videoCacheReady) return { ok: false, favorited: false, error: 'VIDEO_MISSING' }
    const result = favoriteStore.toggle({ videoId: input.videoId })
    // 卡片心形跟着收藏状态走：推荐页那份 feed 里的 favorited 也要重算
    if (result.ok) invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('favorites:remove', (_event, videoKey: string) => {
    const result = favoriteStore.remove(String(videoKey))
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('favorites:markSeen', (_event, videoId: number) => {
    if (!ctx.state.videoCacheReady) return { ok: false }
    const id = Number(videoId)
    const identity = videoStore.getVideoIdentity(id)
    if (!identity) return { ok: false }
    const counts = videoStore.listVideoCounts([id])[0]
    favoriteStore.markSeen(identity.nameKey, {
      episodeCount: counts?.episodeCount ?? 0,
      sourceCount: counts?.sourceCount ?? 0
    })
    return { ok: true }
  })
}
