import { isSameSiteHost } from '../site-store'
import type { VideoCategory } from '../category-store'
import type { VideoListQuery, VideoListItem } from '../video-types'
import type { IpcContext } from './context'

/**
 * 本机缓存播放的有效期：30 分钟没再碰就当作已经不在播了。
 * 下载自动清理据此跳过正在播放的记录。
 */
export const PLAYBACK_GUARD_TTL = 30 * 60 * 1000

/** 正在播放的缓存记录 id → 最后使用时间 */
const recentlyPlayed = new Map<string, number>()

export function markDownloadPlayed(id: string): void {
  if (!id) return
  const now = Date.now()
  for (const [key, at] of recentlyPlayed) {
    if (now - at > PLAYBACK_GUARD_TTL) recentlyPlayed.delete(key)
  }
  recentlyPlayed.set(id, now)
}

/** 这条缓存是不是在本机播放过（自动清理不能删；超过有效期由 markDownloadPlayed / 清理逻辑自己判断） */
export function hasDownloadPlayed(id: string): boolean {
  return recentlyPlayed.has(id)
}

/** 缓存库不可用时的统一返回：视频相关 IPC 都用它，前端按 error 显示空态 */
export function cacheUnavailable(): { ok: false; error: string } {
  return { ok: false, error: 'CACHE_UNAVAILABLE' }
}

/** 站点 id → 展示名：容量页 / 局域网结果里给来源标名字用 */
export function siteNameMap(ctx: IpcContext): Map<string, string> {
  return new Map(ctx.siteStore.list().map((site) => [site.id, site.display || site.name]))
}

/** 启动 / 恢复备份后按 cache_sites 对账，不扫 video_sources 大表 */
export async function reconcileVideoCache(ctx: IpcContext): Promise<void> {
  if (!ctx.state.videoCacheReady) return
  const sites = new Map(ctx.siteStore.list().map((site) => [site.id, site]))
  for (const row of ctx.videoStore.listCacheSites()) {
    const site = sites.get(row.siteId)
    // 只按 host 比：同一个域名下改路径 / 补斜杠不算换站点，缓存继续用
    if (!site || !isSameSiteHost(site.address, row.address) || site.format !== row.format) {
      ctx.videoStore.removeSite(row.siteId)
      await ctx.detailCache.removeSite(row.siteId)
    }
  }
}

/**
 * 站点缓存的后台清理队列（key = 站点 id）。
 *
 * 改地址 / 删站点之后旧来源、旧视频和详情文件都要丢掉：5.5 万条来源的站点实测
 * 1.4s 删库（SQLite 同步，会占满主进程）+ 4s 删 5.5 万个详情文件，全程十几秒。
 * 所以它不堵在 IPC 的返回路径上——调用方立刻拿到结果，这里排队慢慢清；
 * 同一站点连续触发时串行执行，第二次不会插到第一次中间。
 */
export type SiteCachePurgeStats = { sources: number; videos: number; shared: number }

const siteCachePurges = new Map<string, Promise<SiteCachePurgeStats | null>>()

async function purgeSiteCache(
  ctx: IpcContext,
  siteId: string
): Promise<SiteCachePurgeStats | null> {
  // 先停掉这个站点的采集并等它退出：只置取消标记的话，在途那一页会在删完之后写回来
  await ctx.collector.stopAndWait(siteId)
  // 先作废推荐页那份缓存：清理期间重建也不会再看到这个站点的视频
  invalidateHomeFeed(ctx)
  if (!ctx.state.videoCacheReady) return null
  let removed: SiteCachePurgeStats
  try {
    removed = ctx.videoStore.removeSite(siteId)
  } catch (error) {
    console.error('清理站点视频缓存失败', error)
    return null
  }
  await ctx.detailCache.removeSite(siteId).catch(() => {})
  invalidateHomeFeed(ctx)
  return removed
}

/**
 * 排队清理一个站点的缓存。返回的是这次（含前面排着的同站点清理）的 Promise：
 * `sites:update` / `sites:remove` 不关心结果，容量页的「删除站点数据」要等它删完报数字。
 */
export function scheduleSiteCachePurge(
  ctx: IpcContext,
  siteId: string
): Promise<SiteCachePurgeStats | null> {
  const next = (siteCachePurges.get(siteId) ?? Promise.resolve())
    .catch(() => {})
    .then(() => purgeSiteCache(ctx, siteId))
    .finally(() => {
      if (siteCachePurges.get(siteId) === next) siteCachePurges.delete(siteId)
    })
  siteCachePurges.set(siteId, next)
  return next
}

/** 采集 / 清空缓存 / 恢复备份前先等后台清理做完，否则刚写进去的数据会被它删掉 */
export function waitSiteCachePurge(_ctx: IpcContext, siteId?: string): Promise<void> {
  const pending = siteId ? [siteCachePurges.get(siteId)] : [...siteCachePurges.values()]
  return Promise.all(pending.map((item) => item?.catch(() => {}))).then(() => undefined)
}

/** 这个站点是否正在后台清理缓存（在线检索要跳过它） */
export function isSiteCachePurgePending(siteId: string): boolean {
  return siteCachePurges.has(siteId)
}

export function invalidateHomeFeed(ctx: IpcContext): void {
  ctx.state.displayFeed = null
  ctx.state.picStatsCache = null
}

/**
 * 把「禁用的站点」同步给缓存库：列表 / 搜索 / 首页默认只返回「还有启用站点来源」的视频，
 * 只被禁用站点收录的视频等于不存在；多个来源时只要还有一个启用站点就照常显示。
 * 站点增删改、恢复备份之后都要调一次。
 */
let disabledSiteIds = new Set<string>()

export function refreshDisabledSites(ctx: IpcContext): void {
  if (!ctx.state.videoCacheReady) return
  const ids = ctx.siteStore
    .list()
    .filter((site) => site.disabled)
    .map((site) => site.id)
  disabledSiteIds = new Set(ids)
  ctx.videoStore.setDisabledSites(ids)
  invalidateHomeFeed(ctx)
}

/**
 * 有效 18+ 分类：自身被标记，或任一上级被标记（和展示端 visible 的继承口径一致）。
 * 父分类标成 18+ 时整棵子树都算 18+，不需要逐个改写子分类。
 */
export function effectiveAdultCategoryIds(rows: VideoCategory[]): Set<string> {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const adult = new Set<string>()
  for (const row of rows) {
    const seen = new Set<string>()
    let cursor: VideoCategory | undefined = row
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id)
      if (cursor.adult) {
        adult.add(row.id)
        break
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    }
  }
  return adult
}

/**
 * 把 18+ 开关、18+ 站点与「18+ 分类绑定的在线分类」灌进缓存库，并作废推荐缓存。
 * 设置里改开关、站点 / 分类 / 绑定变化、恢复备份之后都要调一次。
 */
export function refreshAdultVisibility(ctx: IpcContext): void {
  const { state } = ctx
  state.adultHidden = !ctx.appSettingsStore.get().allowAdult
  if (!state.videoCacheReady) return
  ctx.videoStore.setAdultHidden(state.adultHidden)
  const siteIds = ctx.siteStore
    .list()
    .filter((site) => site.adult)
    .map((site) => site.id)
  const adultCategories = effectiveAdultCategoryIds(ctx.categoryStore.list())
  const filters = ctx.bindingStore
    .pathsForSourceCategories()
    .filter((row) => adultCategories.has(row.categoryId))
    .map((row) => ({ siteId: row.siteId, categoryId: row.sourceCategoryId }))
  ctx.videoStore.setAdultFilters(siteIds, filters)
  invalidateHomeFeed(ctx)
}

/** 单个视频是不是 18+（播放页 / 下载中心拦截用；批量时走 listAdultVideoIds） */
export function isAdultVideoId(ctx: IpcContext, videoId: number): boolean {
  if (!Number.isInteger(videoId) || videoId <= 0 || !ctx.state.videoCacheReady) return false
  return ctx.videoStore.listAdultVideoIds([videoId]).length > 0
}

/**
 * 给一批视频行打上收藏标（卡片右上角心形）：收藏 key 只取一次，name_key 一页一次 IN 查询。
 * 推荐 feed / 搜索推荐 / 列表 / 搜索都走这里，保证卡片状态一致。
 */
export function markFavoriteItems(ctx: IpcContext, items: VideoListItem[]): VideoListItem[] {
  if (items.length === 0) return items
  const favoriteKeys = new Set(ctx.favoriteStore.keys())
  if (favoriteKeys.size === 0) {
    return items.map((item) => (item.favorited ? { ...item, favorited: false } : item))
  }
  const nameKeys = ctx.videoStore.listVideoNameKeys(items.map((item) => item.id))
  return items.map((item) => ({
    ...item,
    favorited: favoriteKeys.has(nameKeys.get(item.id) ?? '')
  }))
}

/** 展示侧只统计启用站点的来源：禁用站点虽然还留着缓存，但不再参与视频分类 */
export function filterEnabledSources<T extends { siteId: string }>(
  _ctx: IpcContext,
  sources: T[]
): T[] {
  if (disabledSiteIds.size === 0) return sources
  return sources.filter((source) => !disabledSiteIds.has(source.siteId))
}

/** 在线分类（站点 + 分类）→ 绑定的本地分类路径，列表和播放页详情共用 */
export function bindingPathMap(ctx: IpcContext): Map<string, string> {
  return new Map(
    ctx.bindingStore
      .pathsForSourceCategories()
      .map((row) => [`${row.siteId}\u0000${row.sourceCategoryId}`, row.categoryPath])
  )
}

/** 视频各来源的在线分类映射成本地分类路径（去重、按名称排序） */
export function localCategoryPathsOf(
  bindingPaths: Map<string, string>,
  sources: { siteId: string; categoryId: string }[]
): string[] {
  const paths: string[] = []
  for (const source of sources) {
    const path = bindingPaths.get(`${source.siteId}\u0000${source.categoryId}`)
    if (path && !paths.includes(path)) paths.push(path)
  }
  return paths.sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'))
}

/**
 * 把渲染层传的分类 id 解析成缓存库的（站点 + 在线分类）过滤条件。
 * empty = true 表示「这次筛选没有任何可查的分类」（显式传了空数组 / 子树一条绑定都没有），
 * 调用方要直接返回空结果，不能退化成查全库。
 */
export function resolveVideoFilters(
  ctx: IpcContext,
  query: VideoListQuery | undefined
): {
  filters?: { siteId: string; categoryId: string }[]
  empty: boolean
} {
  // 列表页「全部」会一次传多个一级分类，把它们各自的子树一起解析成绑定过滤
  const rawCategoryIds = query?.categoryIds
  const categoryIds: string[] = Array.isArray(rawCategoryIds)
    ? rawCategoryIds.filter((id) => typeof id === 'string' && id !== '')
    : query && query.categoryId
      ? [query.categoryId]
      : []
  // 显式传了空数组（没有任何可见分类）：直接空结果，不要退化成全库
  if (Array.isArray(rawCategoryIds) && categoryIds.length === 0) return { empty: true }
  if (categoryIds.length === 0) return { empty: false }
  // 展示侧不能用禁用站点的绑定筛分类：否则一个启用来源 + 一个禁用来源的视频
  // 会顺着禁用来源的在线分类混进来（找片看 / 局域网 / 首页轨道都走这里）
  const includeDisabledSites = query?.includeDisabledSites === true
  const seen = new Set<string>()
  const filters: { siteId: string; categoryId: string }[] = []
  for (const categoryId of categoryIds) {
    // 选中的是父分类时，把它下面各级子分类的绑定一起算进来
    for (const binding of ctx.bindingStore.forCategories(
      ctx.categoryStore.subtreeIds(categoryId)
    )) {
      if (!includeDisabledSites && disabledSiteIds.has(binding.siteId)) continue
      const key = `${binding.siteId}\u0000${binding.sourceId}`
      if (seen.has(key)) continue
      seen.add(key)
      filters.push({ siteId: binding.siteId, categoryId: binding.sourceId })
    }
  }
  return { filters, empty: filters.length === 0 }
}
