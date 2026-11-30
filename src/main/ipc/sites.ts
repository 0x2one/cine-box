import {
  ONLINE_SEARCH_PAGE_SIZE,
  type SiteSearchTestResult,
  type VideoOnlineSearchResult,
  type VideoOnlineSearchSite
} from '../video-types'
import { isSameSiteHost, type CategoryUpdateMode, type Site } from '../site-store'
import { fetchSiteCategories } from '../site-categories'
import { fetchCollectText } from '../collect-http'
import { parseCollectPage } from '../video-collect-parser'
import type { CollectedPage } from '../video-collect-parser'
import { makeNameKey, nameMatchRank } from '../video-text'
import type { IpcContext } from './context'
import { syncHomeRecommendations } from './home'
import {
  invalidateHomeFeed,
  isSiteCachePurgePending,
  refreshAdultVisibility,
  refreshDisabledSites,
  scheduleSiteCachePurge
} from './shared'
import { enrichVideoItems } from './videos'

/** 「重新获取」的抓取结果等用户确认，超过这个时间就当过期 */
const PENDING_CATEGORY_TTL = 5 * 60 * 1000

/**
 * 在线检索的请求地址：`ac=detail&wd=<词>&pg=N&pagesize=N`。
 * 站点地址里残留的 ids / h 会让结果跑偏，这里一并去掉。
 */
export function buildOnlineSearchUrl(
  site: Site,
  keyword: string,
  page: number,
  pageSize: number
): string {
  const url = new URL(site.address)
  url.searchParams.set('ac', 'detail')
  url.searchParams.set('wd', keyword)
  url.searchParams.set('pg', String(page))
  url.searchParams.set('pagesize', String(Math.min(Math.max(pageSize, 1), 100)))
  url.searchParams.delete('ids')
  url.searchParams.delete('h')
  if (site.format === 'xml') url.searchParams.set('at', 'xml')
  else url.searchParams.delete('at')
  return url.toString()
}

/** 单站点的在线检索请求：交互式检索最多等 12s、重试 1 次，别让慢站点拖住整页结果 */
async function fetchOnlineSearchPage(
  site: Site,
  keyword: string
): Promise<{ ok: true; page: CollectedPage } | { ok: false; error: string }> {
  const response = await fetchCollectText(
    buildOnlineSearchUrl(site, keyword, 1, ONLINE_SEARCH_PAGE_SIZE),
    undefined,
    { timeoutMs: 12000, retries: 1 }
  )
  if (!response.ok) {
    return {
      ok: false,
      error: response.error === 'HTTP' ? `HTTP_${response.status ?? 0}` : 'NETWORK'
    }
  }
  try {
    return { ok: true, page: parseCollectPage(response.text, site.format) }
  } catch (error) {
    return { ok: false, error: String((error as { code?: string })?.code ?? 'PARSE') }
  }
}

/** 一个站点的在线检索结果：写入缓存（合并靠 writePage 的 name_key）并落详情文件 */
async function searchOneSite(
  ctx: IpcContext,
  site: Site,
  keyword: string
): Promise<{ summary: VideoOnlineSearchSite; videoIds: number[]; pageSize: number }> {
  const fetched = await fetchOnlineSearchPage(site, keyword)
  if (!fetched.ok) {
    return {
      summary: {
        siteId: site.id,
        ok: false,
        count: 0,
        recordCount: 0,
        error: fetched.error
      },
      videoIds: [],
      pageSize: 0
    }
  }
  const page = fetched.page
  try {
    const write = ctx.videoStore.writePage(site.id, page.items, '', false)
    if (write.sourceIds.length > 0) {
      // 整页就是 ac=detail：简介 / 播放线路直接落成详情文件，点开播放页不用再等一次请求
      const itemsById = new Map(page.items.map((entry) => [entry.sourceVideoId, entry]))
      const sources = write.sourceIds
        .map((id) => ctx.videoStore.getDetailSource(id))
        .filter((row): row is NonNullable<typeof row> => row !== null)
      await ctx.detailCache.warmFromPage(sources, itemsById).catch(() => {})
    }
    return {
      summary: {
        siteId: site.id,
        ok: true,
        count: write.fetched,
        recordCount: page.recordCount
      },
      videoIds: write.videoIds,
      pageSize: page.pageSize
    }
  } catch {
    return {
      summary: { siteId: site.id, ok: false, count: 0, recordCount: 0, error: 'DB' },
      videoIds: [],
      pageSize: 0
    }
  }
}

/** 在线结果最多展示这么多条（每站 20 条，站点多时也得限一下） */
const ONLINE_RESULT_LIMIT = 200

/**
 * 展示端搜索页「在线」模式：
 * 1. 只向开启了「支持在线检索」的站点发 `wd` 检索，每个站点取第 1 页（20 条）；
 * 2. 写进缓存库（writePage 按 name_key 合并跨站同名视频），再回读合并后的行；
 * 3. 过滤隐藏、按相关性排序后返回（最多 200 条）；
 * 4. 顺手把关键词追加到各站点的「检索」采集任务，后台继续把该词采完（每词最多 200 条）。
 */
export async function performOnlineSearch(
  ctx: IpcContext,
  input?: { keyword?: string }
): Promise<VideoOnlineSearchResult> {
  const keyword = String(input?.keyword ?? '')
    .trim()
    .slice(0, 60)
  const empty: VideoOnlineSearchResult = {
    ok: true,
    keyword,
    siteCount: 0,
    items: [],
    total: 0,
    truncated: false,
    sites: [],
    queued: 0
  }
  if (!ctx.state.videoCacheReady) return { ...empty, ok: false, error: 'CACHE_UNAVAILABLE' }
  if (!keyword) return empty
  // 正在后台清理缓存的站点先跳过：刚写进去的来源会被清理一起删掉；禁用的站点也不问
  // 关闭 18+ 时，标记为 18+ 的站点连检索都不发（免得把这类内容采进库里）
  const sites = ctx.siteStore
    .list()
    .filter(
      (site) =>
        site.onlineSearch &&
        !site.disabled &&
        !isSiteCachePurgePending(site.id) &&
        !(ctx.state.adultHidden && site.adult)
    )
  if (sites.length === 0) return empty

  const results = await Promise.all(sites.map((site) => searchOneSite(ctx, site, keyword)))
  const videoIds: number[] = []
  for (const result of results) videoIds.push(...result.videoIds)
  const ids = [...new Set(videoIds)]
  const merged =
    ids.length > 0 ? ctx.videoStore.listVideosByIds(ids).filter((item) => !item.hidden) : []
  // 相关性：精确 > 前缀 > 包含，其次多站合并（来源越多越可信）、片名更短、更新时间更新
  merged.sort((left, right) => {
    const byRank = nameMatchRank(left.name, keyword) - nameMatchRank(right.name, keyword)
    if (byRank !== 0) return byRank
    if (left.sourceCount !== right.sourceCount) return right.sourceCount - left.sourceCount
    if (left.name.length !== right.name.length) return left.name.length - right.name.length
    if (left.latestTs !== right.latestTs) return right.latestTs - left.latestTs
    return left.id - right.id
  })
  const items = enrichVideoItems(ctx, merged.slice(0, ONLINE_RESULT_LIMIT))

  // 后台检索任务：带上响应里的真实页大小，省掉一次探测请求
  let queued = 0
  for (const result of results) {
    if (!result.summary.ok) continue
    const enqueued = await ctx.collector.enqueue(
      {
        siteId: result.summary.siteId,
        mode: 'search',
        fetchRange: 'all',
        words: [keyword],
        cacheDetail: true,
        pageSize: result.pageSize || undefined
      },
      'manual'
    )
    if (enqueued.ok) queued += 1
  }
  // 在线检索会往库里写新视频，推荐页缓存作废
  invalidateHomeFeed(ctx)
  return {
    ok: true,
    keyword,
    siteCount: sites.length,
    items,
    total: merged.length,
    truncated: merged.length > items.length,
    sites: results.map((result) => result.summary),
    queued
  }
}

export function registerSites(ctx: IpcContext): void {
  const { handleIpc, handleIpcValidated } = ctx.registry

  handleIpc('videos:search:online', (_event, input?: { keyword?: string }) =>
    performOnlineSearch(ctx, input)
  )

  /* ── IPC：采集站点 ── */

  handleIpc('sites:list', () => ctx.siteStore.list())

  handleIpcValidated('sites:add', (input) => {
    const result = ctx.siteStore.add(input)
    if (result.ok) {
      refreshDisabledSites(ctx)
      // 新站点可能一开始就被标成 18+
      refreshAdultVisibility(ctx)
    }
    return result
  })

  handleIpcValidated('sites:update', (input) => {
    const siteId = input.id
    // 地址 / 格式可能变化，之前抓取的待确认结果随之作废
    ctx.state.pendingCategoryRefresh.delete(siteId)
    const existing = ctx.siteStore.list().find((item) => item.id === siteId) ?? null
    const result = ctx.siteStore.update(siteId, input.input)
    if (!result.ok || !existing) return result

    const addressChanged = existing.address !== result.site.address
    const formatChanged = existing.format !== result.site.format
    // 地址一变，正在跑的那次采集就该停在断点：新地址返回的页混进同一次全量替换会缺页
    if (addressChanged || formatChanged) ctx.collector.cancel({ siteId })
    // 关掉「支持在线检索」就不再跑这个站点的检索任务（已经采到的视频和关键词记录保留）
    if (existing.onlineSearch && !result.site.onlineSearch) {
      ctx.collector.cancel({ siteId, mode: 'search' })
    }
    // 刚被禁用：该站点在跑 / 排队的采集都停掉；视频数据保留，重新启用即可恢复
    if (!existing.disabled && result.site.disabled) ctx.collector.cancel({ siteId })
    // 禁用状态影响列表 / 搜索 / 首页能查到哪些视频，同步给缓存库并作废 feed 缓存
    refreshDisabledSites(ctx)
    // 18+ 标记可能刚被改过：重新算一遍 18+ 站点与 18+ 分类绑定
    refreshAdultVisibility(ctx)
    // 只有真的换了站点（域名 / 格式变了）旧缓存才不可信。同一个 domain 下改路径、补斜杠
    // 通常只是笔误，为此把几万条来源和详情文件全清掉不值当；清理本身也放到后台，不堵保存。
    if (formatChanged || !isSameSiteHost(existing.address, result.site.address)) {
      // 先同步作废推荐页那份缓存：清理是异步的，别让接下来的 home:get 还拿到旧 feed
      invalidateHomeFeed(ctx)
      void scheduleSiteCachePurge(ctx, siteId)
    }
    return result
  })

  handleIpcValidated('sites:remove', (input) => {
    const siteId = input.id
    ctx.state.pendingCategoryRefresh.delete(siteId)
    const result = ctx.siteStore.remove(siteId)
    if (result.ok) {
      // 先把正在跑的采集停在断点（同步），再让后台清理去删数据，避免多写进来一页
      ctx.collector.cancel({ siteId })
      // collect_schedules 由业务库外键级联删除
      ctx.scheduleStore.remove(siteId)
      // 站点的绑定被级联删掉了，推荐要按剩下的绑定重算
      syncHomeRecommendations(ctx)
      refreshDisabledSites(ctx)
      refreshAdultVisibility(ctx)
      // 默认 pic 来源指向这个站点时清掉配置，别留下悬空 id
      if (ctx.appSettingsStore.get().defaultPicSiteId === siteId) {
        ctx.appSettingsStore.setDefaultPicSite('')
      }
      // 站点缓存与详情目录在后台清，几万条来源时不拖住删除操作
      void scheduleSiteCachePurge(ctx, siteId)
    }
    return result
  })

  /**
   * 站点在线检索自检（控制台「站点」卡片上的搜索图标）：真实发一次 `wd` 请求，
   * 只解析、**不写缓存库**，用来判断这个站点的采集接口到底支不支持按片名检索。
   * 老部署会静默忽略 `wd` 仍返回整页数据，所以除了「有没有结果」，还要看结果里
   * 有没有片名真的包含关键词：一条都没有基本就是参数没生效。
   */
  handleIpc(
    'sites:search:test',
    async (
      _event,
      input?: { siteId?: string; keyword?: string }
    ): Promise<SiteSearchTestResult> => {
      const site = ctx.siteStore.list().find((row) => row.id === String(input?.siteId ?? '').trim())
      const keyword = String(input?.keyword ?? '')
        .trim()
        .slice(0, 60)
      const base: SiteSearchTestResult = {
        ok: false,
        siteId: site?.id ?? '',
        keyword,
        url: '',
        elapsedMs: 0,
        status: 0,
        recordCount: 0,
        pageCount: 0,
        pageSize: 0,
        count: 0,
        matched: 0,
        items: [],
        verdict: 'failed',
        message: ''
      }
      if (!site) return { ...base, error: 'NOT_FOUND', message: '站点不存在，可能已被删除' }
      if (!keyword) return { ...base, error: 'INVALID_INPUT', message: '请先填写要测试的片名' }

      const url = buildOnlineSearchUrl(site, keyword, 1, ONLINE_SEARCH_PAGE_SIZE)
      const startedAt = Date.now()
      const response = await fetchCollectText(url, undefined, { timeoutMs: 12000, retries: 1 })
      const elapsedMs = Date.now() - startedAt
      if (!response.ok) {
        const error = response.error === 'HTTP' ? `HTTP_${response.status ?? 0}` : 'NETWORK'
        return {
          ...base,
          siteId: site.id,
          url,
          elapsedMs,
          status: response.status ?? 0,
          error,
          message:
            error === 'NETWORK'
              ? '请求失败：连不上站点（网络 / 地址不可达）'
              : `请求失败：站点返回 ${error}`
        }
      }

      let page: CollectedPage
      try {
        page = parseCollectPage(response.text, site.format)
      } catch (error) {
        const code = String((error as { code?: string })?.code ?? 'PARSE')
        const message =
          code === 'CLOSED'
            ? '站点采集接口已关闭（返回 closed）'
            : code === 'AUTH'
              ? '站点要求鉴权（多半是 IP 白名单）'
              : '返回内容无法解析，确认采集格式是否选对'
        return {
          ...base,
          siteId: site.id,
          url,
          elapsedMs,
          status: response.status,
          error: code,
          message
        }
      }

      const key = makeNameKey(keyword)
      const count = page.items.length
      const matched = key
        ? page.items.filter((item) => makeNameKey(item.name).includes(key)).length
        : 0
      const verdict: SiteSearchTestResult['verdict'] =
        count === 0 ? 'empty' : matched > 0 ? 'supported' : 'ignored'
      const message =
        verdict === 'supported'
          ? `接口支持按片名检索：本页 ${count} 条里有 ${matched} 条片名包含「${keyword}」`
          : verdict === 'ignored'
            ? `接口似乎忽略了关键词：返回 ${count} 条，但没有一条片名包含「${keyword}」（多半是不支持检索的老部署）`
            : '本页 0 条：换个更常见的片名再试；如果一直 0 条，接口可能不支持检索'
      return {
        ok: true,
        siteId: site.id,
        keyword,
        url,
        elapsedMs,
        status: response.status,
        recordCount: page.recordCount,
        pageCount: page.pageCount,
        pageSize: page.pageSize,
        count,
        matched,
        items: page.items.slice(0, 10).map((item) => ({
          sourceVideoId: item.sourceVideoId,
          name: item.name,
          note: item.note,
          sourceTime: item.sourceTime
        })),
        verdict,
        message
      }
    }
  )

  handleIpc('sites:categories', async (_event, id: string) => {
    const site = ctx.siteStore.list().find((item) => item.id === String(id))
    if (!site) return { ok: false, error: 'NOT_FOUND' }
    // 已入库的直接读库，不再请求采集站
    const stored = ctx.siteStore.listCategories(site.id)
    if (stored.length > 0) return { ok: true, categories: stored }
    const result = await fetchSiteCategories(site)
    if (!result.ok) return result
    // 首次抓取：全量入库后返回带主键与时间戳的数据
    return {
      ok: true,
      categories: ctx.siteStore.applyCategories(site.id, result.categories, 'full')
    }
  })

  handleIpc('sites:categories:refresh', async (_event, id: string) => {
    const site = ctx.siteStore.list().find((item) => item.id === String(id))
    if (!site) return { ok: false, error: 'NOT_FOUND' }
    const result = await fetchSiteCategories(site)
    if (!result.ok) return result
    const diff = ctx.siteStore.previewCategories(site.id, result.categories)
    const hasChanges = diff.added.length + diff.renamed.length + diff.removed.length > 0
    // 只缓存，等用户确认更新方式后再落库
    ctx.state.pendingCategoryRefresh.set(site.id, { categories: result.categories, at: Date.now() })
    return { ok: true, hasChanges, diff }
  })

  handleIpc('sites:categories:apply', (_event, id: string, mode: CategoryUpdateMode) => {
    const site = ctx.siteStore.list().find((item) => item.id === String(id))
    if (!site) return { ok: false, error: 'NOT_FOUND' }
    if (mode !== 'incremental' && mode !== 'full') return { ok: false, error: 'INVALID_MODE' }
    const pending = ctx.state.pendingCategoryRefresh.get(site.id)
    if (!pending || Date.now() - pending.at > PENDING_CATEGORY_TTL) {
      ctx.state.pendingCategoryRefresh.delete(site.id)
      return { ok: false, error: 'EXPIRED' }
    }
    ctx.state.pendingCategoryRefresh.delete(site.id)
    const categories = ctx.siteStore.applyCategories(site.id, pending.categories, mode)
    // 全量更新会删掉线上已不存在的分类，连带删绑定：推荐跟着重算
    if (mode === 'full') syncHomeRecommendations(ctx)
    // 全量更新删掉的在线分类会连带删绑定，18+ 分类过滤条件要重新算一次
    refreshAdultVisibility(ctx)
    return { ok: true, categories }
  })
}
