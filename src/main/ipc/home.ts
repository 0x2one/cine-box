import { dialog } from 'electron'
import { buildHomeFeed, buildSearchSection } from '../home-feed'
import { boundTopCategories, syncRecommendations } from '../home-recommend'
import type {
  HomeFeedResult,
  HomeFeedView,
  HomeItemPatch,
  HomeSearchPatch,
  HomeSearchResult,
  HomeSectionPatch
} from '../home-types'
import type { IpcContext } from './context'
import {
  cacheUnavailable,
  effectiveAdultCategoryIds,
  filterEnabledSources,
  invalidateHomeFeed,
  markFavoriteItems
} from './shared'

/**
 * 推荐页 feed 的缓存：只缓存展示端口径那一份。
 * 展示端每次切回「推荐」都会重新挂载并要一份 feed，而视频库、分类、绑定基本不变，
 * 所以缓存后重复进入是 0 次查询。所有写操作都会 invalidateHomeFeed()，
 * TTL 只是「漏掉某个写入口」时的兜底，不是刷新策略。
 */
const DISPLAY_FEED_TTL = 60 * 1000

/**
 * 首页数据：配置 + 分类绑定 + 视频库解析成一份可以直接渲染的 feed。
 * 展示端取 'display'（不算总数、不含隐藏轨道、不带搜索推荐位），控制台取 'console'。
 */
export function readHomeFeed(ctx: IpcContext, view: HomeFeedView): HomeFeedResult {
  const { state } = ctx
  if (
    view === 'display' &&
    state.displayFeed &&
    Date.now() - state.displayFeed.at < DISPLAY_FEED_TTL
  ) {
    return { ok: true, feed: state.displayFeed.feed }
  }
  try {
    // 展示端不构建 18+ 分类的轨道（里面的视频也已经被隐藏）；控制台要能重新打开它们
    const categoryRows = ctx.categoryStore.list()
    const adultCategories =
      view === 'console' || !state.adultHidden ? null : effectiveAdultCategoryIds(categoryRows)
    const feed = buildHomeFeed(
      {
        config: ctx.homeStore.get(),
        categories: adultCategories
          ? categoryRows.filter((row) => !adultCategories.has(row.id))
          : categoryRows,
        // 展示端只认启用站点的绑定；控制台要能看到全部（含禁用站点）的分类配置
        bindingsFor: (categoryId) => {
          const bindings = ctx.bindingStore.forCategory(categoryId)
          return view === 'console' ? bindings : filterEnabledSources(ctx, bindings)
        },
        // 控制台要把禁用站点、18+ 的条目也读出来（否则会显示成「视频已丢失」）；展示端按可见口径
        videosByIds: (videoIds) =>
          markFavoriteItems(
            ctx,
            ctx.videoStore.listVideosByIds(videoIds, {
              includeDisabledSites: view === 'console',
              includeAdult: view === 'console'
            })
          ),
        listVideos: (query, filters) => {
          const result = ctx.videoStore.listVideos(
            view === 'console' ? { ...query, includeAdult: true } : query,
            filters
          )
          return { ...result, items: markFavoriteItems(ctx, result.items) }
        },
        cacheReady: state.videoCacheReady
      },
      view
    )
    if (view === 'display') state.displayFeed = { at: Date.now(), feed }
    return { ok: true, feed }
  } catch (error) {
    console.error('读取首页数据失败', error)
    return { ok: false, error: 'DB' }
  }
}

/** 搜索页底部的推荐位：单独读，控制台和搜索页看到的是同一份结果 */
export function readHomeSearch(ctx: IpcContext, view: HomeFeedView = 'display'): HomeSearchResult {
  try {
    const search = buildSearchSection({
      config: ctx.homeStore.get().search,
      // 控制台要能看到 18+ / 禁用站点里的推荐条目，展示端按可见口径
      videosByIds: (videoIds) =>
        markFavoriteItems(
          ctx,
          ctx.videoStore.listVideosByIds(videoIds, {
            includeDisabledSites: view === 'console',
            includeAdult: view === 'console'
          })
        ),
      listVideos: (query, filters) => {
        const result = ctx.videoStore.listVideos(
          view === 'console' ? { ...query, includeAdult: true } : query,
          filters
        )
        return { ...result, items: markFavoriteItems(ctx, result.items) }
      },
      cacheReady: ctx.state.videoCacheReady
    })
    return { ok: true, search }
  } catch (error) {
    console.error('读取搜索推荐失败', error)
    return { ok: false, error: 'DB' }
  }
}

/**
 * 视频 → 它所属的本地一级分类（按绑定关系推导，顺序跟分类树一致）。
 * 「推荐到首页」只能进这些分类；绑定变了推荐要跟着搬家，彻底解绑就删掉。
 */
export function boundTopCategoriesByVideo(
  ctx: IpcContext,
  videoIds: number[]
): Map<number, string[]> {
  if (!ctx.state.videoCacheReady || videoIds.length === 0) return new Map()
  return boundTopCategories(
    ctx.categoryStore.list(),
    ctx.bindingStore.pathsForSourceCategories(),
    ctx.videoStore.listSourceCategories(videoIds)
  )
}

/**
 * 绑定 / 分类结构变了之后，把推荐条目挪到视频现在所属的大类：
 * 还绑着别的分类就搬过去（保留原来的覆盖字段），彻底解绑的直接从推荐里删掉。
 */
export function syncHomeRecommendations(ctx: IpcContext): void {
  if (!ctx.state.videoCacheReady) return
  syncRecommendations({
    config: ctx.homeStore.get(),
    categories: ctx.categoryStore.list(),
    bindings: ctx.bindingStore.pathsForSourceCategories(),
    loadVideoData: (videoIds) => ({
      sources: ctx.videoStore.listSourceCategories(videoIds),
      // 推荐的视频判定只看「视频还在不在」：18+ / 禁用站点不能把已有推荐当成丢失删掉
      knownVideoIds: ctx.videoStore
        .listVideosByIds(videoIds, { includeDisabledSites: true, includeAdult: true })
        .map((video) => video.id)
    }),
    move: (fromCategoryId, toCategoryId, videoId) =>
      ctx.homeStore.moveSectionItem(fromCategoryId, toCategoryId, videoId)
  })
  // 推荐条目可能被挪到别的大类里，展示端的缓存跟着作废
  invalidateHomeFeed(ctx)
}

export function registerHome(ctx: IpcContext): void {
  const { handleIpc } = ctx.registry
  const { homeStore, appWindow } = ctx

  // 默认给展示端那一份：推荐页是主要入口，控制台显式传 view: 'console'
  handleIpc('home:get', (_event, options?: { view?: HomeFeedView }) =>
    readHomeFeed(ctx, options?.view === 'console' ? 'console' : 'display')
  )

  handleIpc('home:posters:add', (_event, videoId: number) => {
    const result = homeStore.addPoster(Number(videoId))
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('home:posters:update', (_event, videoId: number, patch: HomeItemPatch) => {
    const result = homeStore.updatePoster(Number(videoId), patch ?? {})
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('home:posters:remove', (_event, videoId: number) => {
    const result = homeStore.removePoster(Number(videoId))
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('home:posters:reorder', (_event, videoIds: number[]) => {
    const result = homeStore.reorderPosters(Array.isArray(videoIds) ? videoIds : [])
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('home:sections:save', (_event, categoryId: string, patch: HomeSectionPatch) => {
    const result = homeStore.saveSection(String(categoryId), patch ?? {})
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('home:sections:addItem', (_event, categoryId: string, videoId: number) => {
    const target = String(categoryId)
    const vid = Number(videoId)
    // 只能推荐到视频实际绑定的大类；解绑之后推荐会被 syncHomeRecommendations 挪走或删掉
    const allowed = boundTopCategoriesByVideo(ctx, [vid]).get(vid) ?? []
    if (!allowed.includes(target)) return { ok: false, error: 'NOT_BOUND' }
    const result = homeStore.addSectionItem(target, vid)
    // 顺手把以前落在非绑定分类里的旧推荐拉回来（同一分类里会合并成一条）
    if (result.ok) syncHomeRecommendations(ctx)
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc(
    'home:sections:updateItem',
    (_event, categoryId: string, videoId: number, patch: HomeItemPatch) => {
      const result = homeStore.updateSectionItem(String(categoryId), Number(videoId), patch ?? {})
      invalidateHomeFeed(ctx)
      return result
    }
  )

  handleIpc('home:sections:removeItem', (_event, categoryId: string, videoId: number) => {
    const result = homeStore.removeSectionItem(String(categoryId), Number(videoId))
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('home:sections:restoreItem', (_event, categoryId: string, videoId: number) => {
    const result = homeStore.restoreSectionItem(String(categoryId), Number(videoId))
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('home:sections:reorder', (_event, categoryId: string, videoIds: number[]) => {
    const result = homeStore.reorderSectionItems(
      String(categoryId),
      Array.isArray(videoIds) ? videoIds : []
    )
    invalidateHomeFeed(ctx)
    return result
  })

  handleIpc('home:sections:clear', (_event, categoryId: string) => {
    const result = homeStore.clearSectionItems(String(categoryId))
    invalidateHomeFeed(ctx)
    return result
  })

  // 一级分类在推荐页上的先后顺序：控制台「分类推荐」拖动分组标题时提交
  handleIpc('home:sections:reorderCategories', (_event, categoryIds: string[]) => {
    const result = homeStore.reorderSections(Array.isArray(categoryIds) ? categoryIds : [])
    invalidateHomeFeed(ctx)
    return result
  })

  /* ── IPC：搜索页底部推荐（没有分类归属） ── */

  // 搜索页底部推荐：展示端只放行可见视频，控制台要完整的一份（管理 18+ / 禁用站点的条目）
  handleIpc('home:search:get', (_event, options?: { view?: HomeFeedView }) =>
    readHomeSearch(ctx, options?.view === 'console' ? 'console' : 'display')
  )

  handleIpc('home:search:save', (_event, patch: HomeSearchPatch) =>
    homeStore.saveSearch(patch ?? {})
  )

  handleIpc('home:search:addItem', (_event, videoId: number) => {
    if (!ctx.state.videoCacheReady) return cacheUnavailable()
    const vid = Number(videoId)
    // 只接受缓存库里还在的视频；列表页的「推荐」入口本来就来自它
    if (
      !Number.isInteger(vid) ||
      ctx.videoStore.listVideosByIds([vid], { includeAdult: true }).length === 0
    ) {
      return { ok: false, error: 'NOT_FOUND' }
    }
    return homeStore.addSearchItem(vid)
  })

  handleIpc('home:search:updateItem', (_event, videoId: number, patch: HomeItemPatch) =>
    homeStore.updateSearchItem(Number(videoId), patch ?? {})
  )

  handleIpc('home:search:removeItem', (_event, videoId: number) =>
    homeStore.removeSearchItem(Number(videoId))
  )

  handleIpc('home:search:restoreItem', (_event, videoId: number) =>
    homeStore.restoreSearchItem(Number(videoId))
  )

  handleIpc('home:search:reorder', (_event, videoIds: number[]) =>
    homeStore.reorderSearchItems(Array.isArray(videoIds) ? videoIds : [])
  )

  handleIpc('home:search:clear', () => homeStore.clearSearchItems())

  handleIpc('home:image:pick', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '选择首页图片',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'] }]
    }
    const mainWindow = appWindow.getMainWindow()
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return { ok: false, canceled: true }
    return homeStore.importImage(result.filePaths[0])
  })
}
