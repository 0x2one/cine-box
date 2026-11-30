import { probePageSize } from '../video-collect-probe'
import type { VideoScheduleInput } from '../video-types'
import type { IpcContext } from './context'
import { syncHomeRecommendations } from './home'
import {
  cacheUnavailable,
  effectiveAdultCategoryIds,
  invalidateHomeFeed,
  refreshAdultVisibility
} from './shared'
import { knownPageSize } from './videos'

export function registerCategories(ctx: IpcContext): void {
  const { handleIpc, handleIpcValidated } = ctx.registry
  const { state } = ctx

  handleIpc('videos:schedules:list', () => {
    if (!state.videoCacheReady) return { ...cacheUnavailable(), schedules: [] }
    return { ok: true, schedules: ctx.scheduleStore.list() }
  })

  handleIpc('videos:schedules:save', async (_event, input: VideoScheduleInput) => {
    if (!state.videoCacheReady) return cacheUnavailable()
    const siteId = String(input?.siteId ?? '').trim()
    const existing = siteId ? ctx.scheduleStore.get(siteId) : null
    const site = siteId ? ctx.siteStore.list().find((item) => item.id === siteId) : undefined
    // 计划里存过、或该站历史任务确认过真实页大小就直接用；都没有才试抓一页（关闭计划不联网）
    let pageSize =
      existing?.pageSize || knownPageSize(ctx, siteId, input?.mode, input?.fetchRange) || 0
    if (!pageSize && site && input?.enabled) pageSize = (await probePageSize(site)).pageSize
    return ctx.scheduleStore.save({ ...input, pageSize })
  })

  handleIpc('videos:schedules:remove', (_event, siteId: string) => {
    if (!state.videoCacheReady) return { ok: false, error: 'CACHE_UNAVAILABLE' }
    return { ok: ctx.scheduleStore.remove(String(siteId)) }
  })

  /* ── IPC：视频分类 ── */

  handleIpc('categories:list', (_event, options?: { includeAdult?: boolean }) => {
    const rows = ctx.categoryStore.list()
    // 展示端（找片看 / 搜索的分类入口）看不到 18+ 分类及其子树；控制台要看全部才能管理
    if (!state.adultHidden || options?.includeAdult === true) return rows
    const adult = effectiveAdultCategoryIds(rows)
    return rows.filter((row) => !adult.has(row.id))
  })

  handleIpcValidated('categories:create', (input) => {
    const result = ctx.categoryStore.create(input)
    // 新分类不代表就有轨道，但「推荐在哪几条轨道上」可能变，缓存一并作废
    invalidateHomeFeed(ctx)
    // 新建时就带 18+ 标记的分类要立刻生效
    if (result.ok) refreshAdultVisibility(ctx)
    return result
  })

  handleIpcValidated('categories:update', ({ id, input }) => {
    const result = ctx.categoryStore.update(id, input)
    // 改了上级分类，视频所属的大类可能跟着变
    if (result.ok && input?.parentId !== undefined) syncHomeRecommendations(ctx)
    invalidateHomeFeed(ctx)
    // 改名 / 换上级 / 改 18+ 标记都会影响 18+ 判定
    if (result.ok) refreshAdultVisibility(ctx)
    return result
  })

  handleIpcValidated('categories:setVisible', ({ id, visible }) => {
    const result = ctx.categoryStore.setVisible(id, visible)
    // 分类的显示开关决定推荐页有没有这条轨道
    invalidateHomeFeed(ctx)
    return result
  })

  // 18+ 分类开关：父分类打开后整棵子树都算 18+，展示端立刻按新口径过滤
  handleIpcValidated('categories:setAdult', ({ id, adult }) => {
    const result = ctx.categoryStore.setAdult(id, adult)
    refreshAdultVisibility(ctx)
    return result
  })

  handleIpcValidated('categories:move', ({ id, targetId, placement }) => {
    const result = ctx.categoryStore.move(id, targetId, placement)
    // 拖到别的大类下面（before / after 也可能换了上级），推荐跟着换分类
    if (result.ok) syncHomeRecommendations(ctx)
    invalidateHomeFeed(ctx)
    // 换了上级会改变「父分类 18+」的继承关系
    if (result.ok) refreshAdultVisibility(ctx)
    return result
  })

  handleIpcValidated('categories:remove', ({ id }) => {
    const result = ctx.categoryStore.remove(id)
    // 分类删了，绑在它（或子树）上的视频就没有归属了，推荐一并清掉
    if (result.ok) syncHomeRecommendations(ctx)
    invalidateHomeFeed(ctx)
    if (result.ok) refreshAdultVisibility(ctx)
    return result
  })

  /* ── IPC：在线分类与本地分类的绑定 ── */

  handleIpc('bindings:forSite', (_event, siteId: string) =>
    ctx.bindingStore.forSite(String(siteId))
  )

  handleIpc('bindings:forCategory', (_event, categoryId: string) =>
    ctx.bindingStore.forCategory(String(categoryId))
  )

  handleIpc('bindings:counts', () => ctx.bindingStore.counts())

  handleIpcValidated('bindings:bind', ({ items, categoryId }) => {
    const result = ctx.bindingStore.bind(items, categoryId)
    // 绑定关系变了：已推荐到这个在线分类的视频要跟着换大类
    if (result.ok) syncHomeRecommendations(ctx)
    invalidateHomeFeed(ctx)
    // 绑到 18+ 分类上（或从中解绑）会改变视频的 18+ 判定
    if (result.ok) refreshAdultVisibility(ctx)
    return result
  })

  handleIpcValidated('bindings:unbind', ({ items }) => {
    const result = ctx.bindingStore.unbind(items)
    // 解绑后视频不再属于原来的大类，推荐会被挪到别处或直接删掉
    if (result.ok) syncHomeRecommendations(ctx)
    invalidateHomeFeed(ctx)
    if (result.ok) refreshAdultVisibility(ctx)
    return result
  })
}
