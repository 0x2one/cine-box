/**
 * 渲染层看到的 window.api 类型。
 *
 * 数据契约统一放在 src/shared/ipc.ts（类型 + zod schema 单一来源），这里只为保持
 * ambient 全局类型而保留一行一个别名；新增 / 修改字段请改 shared/ipc.ts。
 * 迁移通道的入参 / 返回类型直接内联 import('../shared/ipc')；多参数方法保持渲染层
 * 现有调用习惯，由 preload 包成主进程校验用的那个单对象载荷。
 */

type WindowControls = import('../shared/ipc').WindowControls
type AppInfo = import('../shared/ipc').AppInfo
type AppStartView = import('../shared/ipc').AppStartView
type AppWindowSize = import('../shared/ipc').AppWindowSize
type PlayerOpenInput = import('../shared/ipc').PlayerOpenInput
type PlayerPayload = import('../shared/ipc').PlayerPayload
type PlayerOpenResult = import('../shared/ipc').PlayerOpenResult
/** E-06：`player:streamUrl` 的结果；本机 / 内网 / 非法地址时 ok 为假，渲染层回退原始地址 */
type PlayerStreamUrlResult = { ok: boolean; url?: string; error?: string }
type ScreenshotSaveInput = import('../shared/ipc').ScreenshotSaveInput
type ScreenshotSaveResult = import('../shared/ipc').ScreenshotSaveResult
type PipOpenInput = import('../shared/ipc').PipOpenInput
type PipPayload = import('../shared/ipc').PipPayload
type PipCloseInput = import('../shared/ipc').PipCloseInput
type PlayerAppearance = import('../shared/ipc').PlayerAppearance
type McpSettings = import('../shared/ipc').McpSettings
type McpError = import('../shared/ipc').McpError
type McpState = import('../shared/ipc').McpState
type McpSnapshot = import('../shared/ipc').McpSnapshot
type McpConfigureResult = import('../shared/ipc').McpConfigureResult
type AppSettings = import('../shared/ipc').AppSettings
type NetworkProxyMode = import('../shared/ipc').NetworkProxyMode
type NetworkProxyType = import('../shared/ipc').NetworkProxyType
type NetworkSettings = import('../shared/ipc').NetworkSettings
type SetNetworkResult = import('../shared/ipc').SetNetworkResult
type NetworkTestInput = import('../shared/ipc').NetworkTestInput
type NetworkTestResult = import('../shared/ipc').NetworkTestResult
type SetShortcutResult = import('../shared/ipc').SetShortcutResult
type SiteFormat = import('../shared/ipc').SiteFormat
type Site = import('../shared/ipc').Site
type SiteInput = import('../shared/ipc').SiteInput
type AddSiteResult = import('../shared/ipc').AddSiteResult
type UpdateSiteResult = import('../shared/ipc').UpdateSiteResult
type RemoveSiteResult = import('../shared/ipc').RemoveSiteResult
type SiteSearchTestItem = import('../shared/ipc').SiteSearchTestItem
type SiteSearchTestResult = import('../shared/ipc').SiteSearchTestResult
type SiteCategory = import('../shared/ipc').SiteCategory
type SiteCategoriesResult = import('../shared/ipc').SiteCategoriesResult
type SiteCategoryChange = import('../shared/ipc').SiteCategoryChange
type SiteCategoryRename = import('../shared/ipc').SiteCategoryRename
type SiteCategoryDiff = import('../shared/ipc').SiteCategoryDiff
type SiteCategoriesRefreshResult = import('../shared/ipc').SiteCategoriesRefreshResult
type SiteCategoriesApplyResult = import('../shared/ipc').SiteCategoriesApplyResult
type VideoCategory = import('../shared/ipc').VideoCategory
type VideoCategoryInput = import('../shared/ipc').VideoCategoryInput
type CategoryPlacement = import('../shared/ipc').CategoryPlacement
type VideoCategoryResult = import('../shared/ipc').VideoCategoryResult
type BindingTarget = import('../shared/ipc').BindingTarget
type SiteCategoryBinding = import('../shared/ipc').SiteCategoryBinding
type CategoryBinding = import('../shared/ipc').CategoryBinding
type BindingResult = import('../shared/ipc').BindingResult
type BackupCounts = import('../shared/ipc').BackupCounts
type BackupRecord = import('../shared/ipc').BackupRecord
type BackupListResult = import('../shared/ipc').BackupListResult
type BackupCreateResult = import('../shared/ipc').BackupCreateResult
type BackupRemoveResult = import('../shared/ipc').BackupRemoveResult
type BackupExportResult = import('../shared/ipc').BackupExportResult
type BackupPickResult = import('../shared/ipc').BackupPickResult
type BackupRestoreResult = import('../shared/ipc').BackupRestoreResult
type RestoreSource = import('../shared/ipc').RestoreSource
type CachePhase = import('../shared/ipc').CachePhase
type CacheProgress = import('../shared/ipc').CacheProgress
type CacheSummary = import('../shared/ipc').CacheSummary
type CacheClearResult = import('../shared/ipc').CacheClearResult
type CollectMode = import('../shared/ipc').CollectMode
type ScheduleMode = import('../shared/ipc').ScheduleMode
type FetchRange = import('../shared/ipc').FetchRange
type ScheduleTiming = import('../shared/ipc').ScheduleTiming
type CollectStatus = import('../shared/ipc').CollectStatus
type CollectOrigin = import('../shared/ipc').CollectOrigin
type LogLevel = import('../shared/ipc').LogLevel
type SearchWordStatus = import('../shared/ipc').SearchWordStatus
type CollectSearchWord = import('../shared/ipc').CollectSearchWord
type VideoCollectProgress = import('../shared/ipc').VideoCollectProgress
type VideoCollectStartInput = import('../shared/ipc').VideoCollectStartInput
type VideoCollectStartResult = import('../shared/ipc').VideoCollectStartResult
type VideoSchedule = import('../shared/ipc').VideoSchedule
type VideoScheduleInput = import('../shared/ipc').VideoScheduleInput
type VideoScheduleListResult = import('../shared/ipc').VideoScheduleListResult
type VideoScheduleSaveResult = import('../shared/ipc').VideoScheduleSaveResult
type VideoCollectLog = import('../shared/ipc').VideoCollectLog
type VideoLogQuery = import('../shared/ipc').VideoLogQuery
type VideoLogListResult = import('../shared/ipc').VideoLogListResult
type VideoCapacitySite = import('../shared/ipc').VideoCapacitySite
type VideoCapacity = import('../shared/ipc').VideoCapacity
type VideoCapacityDrift = import('../shared/ipc').VideoCapacityDrift
type VideoCapacityScanResult = import('../shared/ipc').VideoCapacityScanResult
type VideoVacuumResult = import('../shared/ipc').VideoVacuumResult
type VideoOrphanPurgeResult = import('../shared/ipc').VideoOrphanPurgeResult
type VideoStats = import('../shared/ipc').VideoStats
type VideoListQuery = import('../shared/ipc').VideoListQuery
type VideoListItem = import('../shared/ipc').VideoListItem
type VideoListResult = import('../shared/ipc').VideoListResult
type VideoCountResult = import('../shared/ipc').VideoCountResult
type VideoOnlineSearchSite = import('../shared/ipc').VideoOnlineSearchSite
type VideoOnlineSearchResult = import('../shared/ipc').VideoOnlineSearchResult
type VideoUpdateInput = import('../shared/ipc').VideoUpdateInput
type VideoUpdateResult = import('../shared/ipc').VideoUpdateResult
type VideoPlayEpisode = import('../shared/ipc').VideoPlayEpisode
type VideoPlayLine = import('../shared/ipc').VideoPlayLine
type CachedVideoDetail = import('../shared/ipc').CachedVideoDetail
type VideoDetailSource = import('../shared/ipc').VideoDetailSource
type VideoDetail = import('../shared/ipc').VideoDetail
type VideoDetailResult = import('../shared/ipc').VideoDetailResult
type VideoDetailRefreshResult = import('../shared/ipc').VideoDetailRefreshResult
type VideoDetailSourceResult = import('../shared/ipc').VideoDetailSourceResult
type DetailClearResult = import('../shared/ipc').DetailClearResult
type VideoSitePurgeResult = import('../shared/ipc').VideoSitePurgeResult
type PicCleanProgress = import('../shared/ipc').PicCleanProgress
type PicCleanResult = import('../shared/ipc').PicCleanResult
type PicCleanOutcome = import('../shared/ipc').PicCleanOutcome
type PicCleanStatus = import('../shared/ipc').PicCleanStatus
type PicSiteCoverage = import('../shared/ipc').PicSiteCoverage
type PicSample = import('../shared/ipc').PicSample
type PicCleanStats = import('../shared/ipc').PicCleanStats
type VideoCacheClearResult = import('../shared/ipc').VideoCacheClearResult
type HomeRule = import('../shared/ipc').HomeRule
type HomeCrop = import('../shared/ipc').HomeCrop
type HomeItemFields = import('../shared/ipc').HomeItemFields
type HomeItemPatch = import('../shared/ipc').HomeItemPatch
type HomeSectionPatch = import('../shared/ipc').HomeSectionPatch
type HomeSearchPatch = import('../shared/ipc').HomeSearchPatch
type HomeItemView = import('../shared/ipc').HomeItemView
type HomeSectionView = import('../shared/ipc').HomeSectionView
type HomeSearchView = import('../shared/ipc').HomeSearchView
type HomeFeedView = import('../shared/ipc').HomeFeedView
type HomeFeed = import('../shared/ipc').HomeFeed
type HomeFeedResult = import('../shared/ipc').HomeFeedResult
type HomeSearchResult = import('../shared/ipc').HomeSearchResult
type HomeActionResult = import('../shared/ipc').HomeActionResult
type HomeImageResult = import('../shared/ipc').HomeImageResult
type LanAddress = import('../shared/ipc').LanAddress
type LanServiceState = import('../shared/ipc').LanServiceState
type LanStartError = import('../shared/ipc').LanStartError
type LanStartResult = import('../shared/ipc').LanStartResult
type LanSetAuthInput = import('../shared/ipc').LanSetAuthInput
type LanSetAuthResult = import('../shared/ipc').LanSetAuthResult
type CastDevice = import('../shared/ipc').CastDevice
type CastStatus = import('../shared/ipc').CastStatus
type CastState = import('../shared/ipc').CastState
type CastStartInput = import('../shared/ipc').CastStartInput
type CastDeviceListResult = import('../shared/ipc').CastDeviceListResult
type CastStartResult = import('../shared/ipc').CastStartResult
type UpdaterState = import('../shared/ipc').UpdaterState
type UpdaterProgress = import('../shared/ipc').UpdaterProgress
type UpdaterStatus = import('../shared/ipc').UpdaterStatus
type DownloadStatus = import('../shared/ipc').DownloadStatus
type DownloadKind = import('../shared/ipc').DownloadKind
type DownloadMp4Status = import('../shared/ipc').DownloadMp4Status
type DownloadRecord = import('../shared/ipc').DownloadRecord
type DownloadRecordView = import('../shared/ipc').DownloadRecordView
type DownloadCacheInput = import('../shared/ipc').DownloadCacheInput
type DownloadCacheResult = import('../shared/ipc').DownloadCacheResult
type DownloadCachedEpisode = import('../shared/ipc').DownloadCachedEpisode
type DownloadCachedEpisodesResult = import('../shared/ipc').DownloadCachedEpisodesResult
type DownloadPlaybackResult = import('../shared/ipc').DownloadPlaybackResult
type DownloadRetryResult = import('../shared/ipc').DownloadRetryResult
type DownloadExportResult = import('../shared/ipc').DownloadExportResult
type DownloadRemoveResult = import('../shared/ipc').DownloadRemoveResult
type DownloadPathResult = import('../shared/ipc').DownloadPathResult
type DownloadCleanupPatch = import('../shared/ipc').DownloadCleanupPatch
type DownloadCleanupReason = import('../shared/ipc').DownloadCleanupReason
type DownloadCleanupResult = import('../shared/ipc').DownloadCleanupResult
type DownloadCleanupStatus = import('../shared/ipc').DownloadCleanupStatus
type DetailCleanupPatch = import('../shared/ipc').DetailCleanupPatch
type DetailCleanupReason = import('../shared/ipc').DetailCleanupReason
type DetailCleanupResult = import('../shared/ipc').DetailCleanupResult
type DetailCleanupStatus = import('../shared/ipc').DetailCleanupStatus
type DownloadUsage = import('../shared/ipc').DownloadUsage
type WatchProgressInput = import('../shared/ipc').WatchProgressInput
type WatchProgressRow = import('../shared/ipc').WatchProgressRow
type WatchSaveResult = import('../shared/ipc').WatchSaveResult
type WatchClearInput = import('../shared/ipc').WatchClearInput
type WatchRecentEntry = import('../shared/ipc').WatchRecentEntry
type WatchRecentResult = import('../shared/ipc').WatchRecentResult
type WatchHistoryResult = import('../shared/ipc').WatchHistoryResult
type WatchForVideoResult = import('../shared/ipc').WatchForVideoResult
type WatchLatestResult = import('../shared/ipc').WatchLatestResult
type FavoriteRow = import('../shared/ipc').FavoriteRow
type FavoriteEntry = import('../shared/ipc').FavoriteEntry
type FavoriteListResult = import('../shared/ipc').FavoriteListResult
type FavoriteGetResult = import('../shared/ipc').FavoriteGetResult
type FavoriteToggleResult = import('../shared/ipc').FavoriteToggleResult
type RendererErrorInput = import('../shared/ipc').RendererErrorInput
type DiagnosticsExportResult = import('../shared/ipc').DiagnosticsExportResult

interface AppApi {
  info: () => Promise<AppInfo>
  /** 启动时打开的页面（主进程通过启动参数传入，同步读取） */
  startView: () => AppStartView
  /** 点击系统通知后主进程推来的页面：downloads / favorites / console … */
  onNavigate: (callback: (route: string) => void) => () => void
}

interface PlayerApi {
  open: (
    input: import('../shared/ipc').PlayerOpenInput
  ) => Promise<import('../shared/ipc').PlayerOpenOutput>
  payload: () => Promise<PlayerPayload | null>
  onLoad: (callback: (payload: PlayerPayload) => void) => () => void
  /** 截图（C-04）：把当前画面的 PNG 交给主进程存到「下载目录 / 截图」 */
  saveScreenshot: (input: ScreenshotSaveInput) => Promise<ScreenshotSaveResult>
  /** 打开「截图」目录（没有就先建出来） */
  openScreenshotFolder: () => Promise<{ ok: boolean }>
  /** E-06：把远程 m3u8 换成本机代理入口（只有播放窗 / 画中画窗能调） */
  streamUrl: (url: string) => Promise<PlayerStreamUrlResult>
}

interface PipApi {
  open: (input: PipOpenInput) => Promise<{ ok: boolean; error?: string }>
  close: (input: PipCloseInput) => Promise<void>
  payload: () => Promise<PipPayload | null>
  /** 小窗里的播放位置：窗口被系统关掉时主进程靠它把进度带回去 */
  report: (position: number) => void
  onLoad: (callback: (payload: PipPayload) => void) => () => void
  /** 播放页：小窗关了，按带回来的位置续播 */
  onClosed: (callback: (info: { position: number }) => void) => () => void
}

interface AppearanceApi {
  /** 播放窗挂载时取当前外观；主窗口还没上报过时为 null */
  get: () => Promise<PlayerAppearance | null>
  /** 主窗口每次应用主题后上报，主进程中转给已打开的播放窗 */
  set: (value: PlayerAppearance) => Promise<void>
  onChange: (callback: (value: PlayerAppearance) => void) => () => void
}

interface McpApi {
  /** 服务配置 + 运行状态 */
  get: () => Promise<McpSnapshot>
  /** 保存并应用 enabled / host / port / token */
  set: (patch: Partial<McpSettings>) => Promise<McpConfigureResult>
  /** 服务启动 / 停止 / 启动失败时推送最新快照 */
  onChange: (callback: (snapshot: McpSnapshot) => void) => () => void
}

interface SettingsApi {
  get: () => Promise<AppSettings>
  setOpenAtLogin: (value: boolean) => Promise<AppSettings>
  setCloseToTray: (value: boolean) => Promise<AppSettings>
  setAutoDownload: (value: boolean) => Promise<AppSettings>
  /** 是否显示 18+ 内容：保存后展示端与共享页立刻按新值隐藏 / 恢复 */
  setAllowAdult: (value: boolean) => Promise<import('../shared/ipc').SettingsSetAllowAdultOutput>
  setShowShortcut: (value: string | null) => Promise<SetShortcutResult>
  resetShowShortcut: () => Promise<SetShortcutResult>
  /** 设置默认首页，返回保存后的设置；下次启动生效 */
  setStartView: (value: AppStartView) => Promise<AppSettings>
  /** 设置启动时的窗口大小，返回保存后的设置；下次启动生效 */
  setWindowSize: (value: AppWindowSize) => Promise<AppSettings>
  /** 设置默认 pic 来源站点（空串 = 不指定），立即影响后续采集 */
  setDefaultPicSite: (value: string) => Promise<AppSettings>
  /** 设置同时采集的站点数（1–4），返回保存后的设置；立即影响填槽，不打断在跑任务 */
  setCollectConcurrency: (value: number) => Promise<AppSettings>
  /** 打开视频时自动续播（普通卡片入口），下一次打开视频生效 */
  setAutoResume: (value: boolean) => Promise<AppSettings>
  /** 下载中心播放时打开带详情的播放页（默认关），下一次点「播放」生效 */
  setDownloadPlayWithDetail: (value: boolean) => Promise<AppSettings>
  /** 系统通知总开关 */
  setNotifications: (value: boolean) => Promise<AppSettings>
  /** 仅在夜间下载（23:00–07:00）：关掉后排队中的任务立刻开始 */
  setDownloadNightOnly: (
    value: boolean
  ) => Promise<import('../shared/ipc').SettingsSetDownloadNightOnlyOutput>
  /** 下载自动清理：开关 / 保留天数 / 总量上限；打开或调小阈值后立刻跑一轮 */
  setDownloadCleanup: (
    value: import('../shared/ipc').SettingsSetDownloadCleanupInput
  ) => Promise<import('../shared/ipc').SettingsSetDownloadCleanupOutput>
  /** 详情缓存自动清理：开关 / 总量上限 / 保留天数；启用时保存后立刻跑一轮 */
  setCacheLimits: (
    value: import('../shared/ipc').SettingsSetCacheLimitsInput
  ) => Promise<import('../shared/ipc').SettingsSetCacheLimitsOutput>
  /** 保存网络代理配置并立即套用 */
  setNetwork: (
    value: import('../shared/ipc').SettingsSetNetworkInput
  ) => Promise<import('../shared/ipc').SettingsSetNetworkOutput>
  /** 用当前草稿配置验证代理链路（未保存也可以） */
  testNetwork: (input: NetworkTestInput) => Promise<NetworkTestResult>
}

interface SitesApi {
  list: () => Promise<Site[]>
  add: (
    input: import('../shared/ipc').SiteAddInput
  ) => Promise<import('../shared/ipc').SiteAddOutput>
  update: (
    id: string,
    input: import('../shared/ipc').SiteInput
  ) => Promise<import('../shared/ipc').SiteUpdateOutput>
  remove: (id: string) => Promise<import('../shared/ipc').SiteRemoveOutput>
  /** 在线检索自检：真实发一次 wd 请求，只解析不写缓存库，用来确认站点支不支持按片名检索 */
  testSearch: (input: { siteId: string; keyword: string }) => Promise<SiteSearchTestResult>
  /** 已入库就直接读库；库里没有时抓取 ac=list 并全量入库 */
  categories: (id: string) => Promise<SiteCategoriesResult>
  /** 重新抓取并与库内对比，只返回差异，不写库 */
  refreshCategories: (id: string) => Promise<SiteCategoriesRefreshResult>
  /** 用户确认后按增量 / 全量写入 */
  applyCategories: (id: string, mode: 'incremental' | 'full') => Promise<SiteCategoriesApplyResult>
}

interface CategoriesApi {
  /** 控制台传 { includeAdult: true } 才能看到 18+ 分类（展示端默认看不到） */
  list: (options?: { includeAdult?: boolean }) => Promise<VideoCategory[]>
  create: (
    input: import('../shared/ipc').CategoryCreateInput
  ) => Promise<import('../shared/ipc').CategoryCreateOutput>
  update: (
    id: string,
    input: import('../shared/ipc').VideoCategoryInput
  ) => Promise<import('../shared/ipc').CategoryUpdateOutput>
  /** 切换展示端的显示状态：关闭父分类会让整棵子树一起隐藏（管理页始终返回全部分类） */
  setVisible: (
    id: string,
    visible: boolean
  ) => Promise<import('../shared/ipc').CategorySetVisibleOutput>
  /** 切换 18+ 标记：父分类打开后整棵子树都按 18+ 处理 */
  setAdult: (id: string, adult: boolean) => Promise<import('../shared/ipc').CategorySetAdultOutput>
  /** 拖拽移动：改变上级并插入到指定位置 */
  move: (
    id: string,
    targetId: string | null,
    placement: import('../shared/ipc').CategoryPlacement
  ) => Promise<import('../shared/ipc').CategoryMoveOutput>
  /** 删除分类及其所有子分类 */
  remove: (id: string) => Promise<import('../shared/ipc').CategoryRemoveOutput>
}

interface BindingsApi {
  /** 某个站点已绑定的在线分类 */
  forSite: (siteId: string) => Promise<SiteCategoryBinding[]>
  /** 某个本地分类已绑定的在线分类 */
  forCategory: (categoryId: string) => Promise<CategoryBinding[]>
  /** 每个本地分类的绑定数量，未绑定的不出现 */
  counts: () => Promise<Record<string, number>>
  /** 把一批在线分类绑到指定本地分类，已绑定的直接改绑 */
  bind: (
    items: import('../shared/ipc').BindingTarget[],
    categoryId: string
  ) => Promise<import('../shared/ipc').BindingsBindOutput>
  unbind: (
    items: import('../shared/ipc').BindingTarget[]
  ) => Promise<import('../shared/ipc').BindingsUnbindOutput>
}

interface BackupApi {
  list: () => Promise<BackupListResult>
  /** 把当前站点、在线分类、本地分类与绑定关系写成一份备份 */
  create: () => Promise<BackupCreateResult>
  remove: (id: string) => Promise<BackupRemoveResult>
  /** 另存到用户选择的位置，便于分享 */
  export: (id: string) => Promise<BackupExportResult>
  /** 打开备份目录 */
  openFolder: () => Promise<boolean>
  /** 选择自定义备份文件并解析，不写库 */
  pick: () => Promise<BackupPickResult>
  /** 用备份覆盖当前数据，恢复前自动备份现状 */
  restore: (
    source: import('../shared/ipc').BackupRestoreInput
  ) => Promise<import('../shared/ipc').BackupRestoreOutput>
}

interface CacheApi {
  /** 扫描缓存目录并返回体积，过程中通过 onProgress 推送进度 */
  scan: () => Promise<CacheSummary>
  /** 清理全部缓存，返回清理后的体积与释放量 */
  clear: () => Promise<CacheClearResult>
  onProgress: (callback: (progress: CacheProgress) => void) => () => void
}

interface VideosApi {
  list: (query: VideoListQuery) => Promise<VideoListResult>
  /** 只问数量、不取行 */
  count: (query: VideoListQuery) => Promise<VideoCountResult>
  update: (
    videoId: number,
    patch: import('../shared/ipc').VideoUpdateInput
  ) => Promise<import('../shared/ipc').VideosUpdateOutput>
  detail: (
    videoId: number,
    options?: { autoFetch?: boolean; includeAdult?: boolean }
  ) => Promise<VideoDetailResult>
  /** 只补一个来源的详情：播放页先播已缓存的来源，别的来源后台逐个补 */
  detailSource: (videoId: number, sourceId: number) => Promise<VideoDetailSourceResult>
  refreshDetail: (
    videoId: number,
    options?: { force?: boolean; includeAdult?: boolean }
  ) => Promise<VideoDetailRefreshResult>
  stats: () => Promise<VideoStats>
  /** { sites: false } 跳过按站点分组的统计 */
  capacity: (options?: { sites?: boolean }) => Promise<VideoCapacity>
  scanCapacity: (options?: { fixMissing?: boolean }) => Promise<VideoCapacityScanResult>
  /** 整理缓存库（E-09）：wal_checkpoint + VACUUM，主进程不阻塞（worker 线程里跑） */
  vacuum: () => Promise<VideoVacuumResult>
  /** 清掉没有任何来源的视频（容量页的手动修复入口） */
  clearOrphans: () => Promise<VideoOrphanPurgeResult>
  clearDetails: (options?: { siteId?: string }) => Promise<DetailClearResult>
  /** 详情缓存自动清理的状态：开关、是否在跑、上次结果 */
  detailCleanupStatus: () => Promise<DetailCleanupStatus>
  /** 立刻按当前设置清理一轮详情缓存 */
  runDetailCleanup: () => Promise<DetailCleanupResult>
  /** 后台清理完成时推送结果 */
  onDetailCleanup: (callback: (result: DetailCleanupResult) => void) => () => void
  /** 按选定来源批量重写 videos.pic */
  cleanPics: (input?: { siteId?: string }) => Promise<PicCleanResult>
  cancelPicsClean: () => Promise<void>
  onPicsCleanProgress: (callback: (progress: PicCleanProgress) => void) => () => void
  /** 同步任务状态：页面重新进入时回填进度与上次结果 */
  picsCleanStatus: () => Promise<PicCleanStatus>
  /** 封面规则统计 + 效果抽样；siteId 可以传未保存的候选来源 */
  picsStats: (options?: { siteId?: string }) => Promise<PicCleanStats>
  /** 删除一个站点的全部缓存数据（来源 / 视频 / 详情 / 进度 / 日志） */
  purgeSite: (input: { siteId: string }) => Promise<VideoSitePurgeResult>
  progress: (siteId?: string) => Promise<VideoCollectProgress[]>
  /** 一键清空采集进度（含检索关键词）；有任务在跑 / 排队时返回 BUSY */
  clearProgress: () => Promise<{ ok: boolean; removed?: number; error?: string }>
  /** 展示端搜索页「在线」模式：只查开启在线检索的站点，每站 1 页 20 条，合并排序后返回 */
  searchOnline: (input: { keyword: string }) => Promise<VideoOnlineSearchResult>
  collect: (input: VideoCollectStartInput) => Promise<VideoCollectStartResult>
  cancelCollect: (input: {
    siteId: string
    mode?: CollectMode
    fetchRange?: FetchRange
  }) => Promise<{ ok: boolean; error?: string }>
  schedules: () => Promise<VideoScheduleListResult>
  saveSchedule: (input: VideoScheduleInput) => Promise<VideoScheduleSaveResult>
  removeSchedule: (siteId: string) => Promise<{ ok: boolean; error?: string }>
  logs: (query?: VideoLogQuery) => Promise<VideoLogListResult>
  clearLogs: (options?: { siteId?: string }) => Promise<{ ok: boolean; removed?: number }>
  clear: () => Promise<VideoCacheClearResult>
  onProgress: (callback: (progress: VideoCollectProgress) => void) => () => void
  onLogAppend: (callback: (log: VideoCollectLog) => void) => () => void
}

interface HomeApi {
  /** 推荐页传 { view: 'display' }（默认），控制台不传 */
  get: (options?: { view?: HomeFeedView }) => Promise<HomeFeedResult>
  addPoster: (videoId: number) => Promise<HomeActionResult>
  updatePoster: (videoId: number, patch: HomeItemPatch) => Promise<HomeActionResult>
  removePoster: (videoId: number) => Promise<HomeActionResult>
  reorderPosters: (videoIds: number[]) => Promise<HomeActionResult>
  saveSection: (categoryId: string, patch: HomeSectionPatch) => Promise<HomeActionResult>
  addSectionItem: (categoryId: string, videoId: number) => Promise<HomeActionResult>
  updateSectionItem: (
    categoryId: string,
    videoId: number,
    patch: HomeItemPatch
  ) => Promise<HomeActionResult>
  removeSectionItem: (categoryId: string, videoId: number) => Promise<HomeActionResult>
  restoreSectionItem: (categoryId: string, videoId: number) => Promise<HomeActionResult>
  reorderSectionItems: (categoryId: string, videoIds: number[]) => Promise<HomeActionResult>
  /** 清空「自定义」轨道的全部推荐 */
  clearSectionItems: (categoryId: string) => Promise<HomeActionResult>
  /** 调整一级分类在推荐页上的先后顺序（控制台「分类推荐」拖动排序） */
  reorderSections: (categoryIds: string[]) => Promise<HomeActionResult>
  /** 搜索页底部推荐 */
  getSearch: (options?: { view?: HomeFeedView }) => Promise<HomeSearchResult>
  saveSearch: (patch: HomeSearchPatch) => Promise<HomeActionResult>
  addSearchItem: (videoId: number) => Promise<HomeActionResult>
  updateSearchItem: (videoId: number, patch: HomeItemPatch) => Promise<HomeActionResult>
  removeSearchItem: (videoId: number) => Promise<HomeActionResult>
  restoreSearchItem: (videoId: number) => Promise<HomeActionResult>
  reorderSearchItems: (videoIds: number[]) => Promise<HomeActionResult>
  /** 清空「自定义」的搜索推荐 */
  clearSearchItems: () => Promise<HomeActionResult>
  pickImage: () => Promise<HomeImageResult>
}

interface LanApi {
  state: () => Promise<LanServiceState>
  /** 启动 / 换地址重启：成功后配置落盘 */
  start: (input: { host: string; port: number }) => Promise<LanStartResult>
  stop: () => Promise<LanServiceState>
  /** 整权（D-01）：开关 PIN、设新 PIN、重置 */
  setAuth: (input: LanSetAuthInput) => Promise<LanSetAuthResult>
  /** 用系统默认浏览器打开当前访问地址 */
  open: () => Promise<boolean>
  /** 服务在别处启动 / 停止 / 意外退出时推送最新状态 */
  onChange: (callback: (state: LanServiceState) => void) => () => void
}

interface CastApi {
  /** 搜索局域网 MediaRenderer；refresh 忽略 15 秒缓存 */
  devices: (input?: { refresh?: boolean }) => Promise<CastDeviceListResult>
  start: (input: CastStartInput) => Promise<CastStartResult>
  stop: () => Promise<CastState>
  pause: () => Promise<CastState>
  resume: () => Promise<CastState>
  seek: (seconds: number) => Promise<CastState>
  state: () => Promise<CastState>
  /** 起播 / 暂停 / 停止 / 设备离线时推送 */
  onChange: (callback: (state: CastState) => void) => () => void
}

interface UpdaterApi {
  check: () => Promise<UpdaterStatus>
  download: () => Promise<UpdaterStatus>
  install: () => Promise<boolean>
  getStatus: () => Promise<UpdaterStatus>
  onStatus: (callback: (status: UpdaterStatus) => void) => () => void
}

interface DownloadsApi {
  list: () => Promise<DownloadRecordView[]>
  /** 下载目录占用 + 磁盘容量；读取失败时 ok 为假 */
  usage: () => Promise<{ ok: boolean; usage?: DownloadUsage }>
  /** 用播放窗播本机文件；文件被删 / 记录不存在时返回 ok: false */
  play: (id: string) => Promise<{ ok: boolean; error?: string }>
  /** 不带 id 打开下载目录，带 id 在文件管理器里定位该文件 */
  openFolder: (id?: string) => Promise<{ ok: boolean }>
  remove: (
    input: import('../shared/ipc').DownloadsRemoveInput
  ) => Promise<import('../shared/ipc').DownloadsRemoveOutput>
  clearFinished: (input?: { deleteFiles?: boolean }) => Promise<DownloadRemoveResult>
  pickPath: () => Promise<{ ok: boolean; canceled?: boolean; path?: string }>
  setPath: (value: string) => Promise<import('../shared/ipc').DownloadsSetPathOutput>
  /** 设置同时下载的任务数（1–5），返回保存后的设置 */
  setConcurrency: (value: number) => Promise<AppSettings>
  /** 设置单集内部的分片并发（1–6），返回保存后的设置 */
  setSegmentConcurrency: (value: number) => Promise<AppSettings>
  /** 设置全局限速（KB/s，0 = 不限）：立即生效，不打断在下载的任务 */
  setSpeedLimit: (value: number) => Promise<AppSettings>
  /** 自动清理的状态：开关、是否在跑、上次结果 */
  cleanupStatus: () => Promise<DownloadCleanupStatus>
  /** 立刻按当前设置跑一轮自动清理 */
  runCleanup: () => Promise<DownloadCleanupResult>
  /** 播放页缓存当前集 / 多选批量：主进程解析地址并入队 */
  cache: (
    input: import('../shared/ipc').DownloadsCacheInput
  ) => Promise<import('../shared/ipc').DownloadsCacheOutput>
  /** 某部视频已缓存 / 缓存中的集（播放页状态与优先缓存用） */
  cachedEpisodes: (videoId: number) => Promise<DownloadCachedEpisodesResult>
  /** 缓存的 hls 包取本机播放地址；mode 'live' 表示优先要下载中的边下边看地址 */
  playbackUrl: (id: string, mode?: 'done' | 'live') => Promise<DownloadPlaybackResult>
  /** 取消等待 / 下载中 / 暂停的任务，返回时任务已停下 */
  cancel: (id: string) => Promise<{ ok: boolean }>
  /** 暂停下载；已下载分片保留，继续时从断点接着下 */
  pause: (id: string) => Promise<import('../shared/ipc').DownloadsPauseOutput>
  /** 继续暂停的任务 */
  resume: (id: string) => Promise<import('../shared/ipc').DownloadsResumeOutput>
  /** 用记录里保存的地址重试 */
  retry: (id: string) => Promise<DownloadRetryResult>
  /** 把已完成的缓存包导出成 MP4；force 覆盖已导出的文件 */
  exportMp4: (input: { ids: string[]; force?: boolean }) => Promise<DownloadExportResult>
  /** 取消排队 / 转换中的 MP4 导出 */
  cancelExport: (ids: string[]) => Promise<{ ok: boolean }>
  /** 在文件管理器里定位导出的 MP4 */
  openMp4Folder: (id: string) => Promise<{ ok: boolean; error?: string }>
  /** 删除导出的 MP4，缓存包保留 */
  removeMp4: (id: string) => Promise<{ ok: boolean; error?: string }>
  /** 记录结构变化（增 / 删 / 清空）时通知，重拉列表 */
  onChange: (callback: () => void) => () => void
  /** 进度 / 状态更新：按记录 id 就地打补丁 */
  onProgress: (callback: (record: DownloadRecordView) => void) => () => void
  /** 自动清理跑完一轮（含手动）时推送结果 */
  onCleanup: (callback: (result: DownloadCleanupResult) => void) => () => void
}

interface WatchApi {
  progress: (
    input: import('../shared/ipc').WatchProgressInput
  ) => Promise<import('../shared/ipc').WatchProgressOutput>
  /** 关窗最后一下：不等返回 */
  report: (input: import('../shared/ipc').WatchProgressInput) => void
  recent: (options?: { limit?: number }) => Promise<WatchRecentResult>
  /** 播放历史：每个视频最近一集（含已看完），按视频分页；categoryId 传本地一级分类 */
  history: (options?: {
    limit?: number
    offset?: number
    categoryId?: string
  }) => Promise<WatchHistoryResult>
  forVideo: (videoId: number) => Promise<WatchForVideoResult>
  latest: (videoId: number) => Promise<WatchLatestResult>
  clear: (input: WatchClearInput) => Promise<{ ok: boolean; removed: number }>
}

interface FavoritesApi {
  list: () => Promise<FavoriteListResult>
  keys: () => Promise<{ ok: boolean; keys: string[] }>
  /** 播放窗标题栏用：查这部片在不在收藏里 */
  get: (videoId: number) => Promise<FavoriteGetResult>
  toggle: (
    input: import('../shared/ipc').FavoritesToggleInput
  ) => Promise<import('../shared/ipc').FavoritesToggleOutput>
  remove: (videoKey: string) => Promise<{ ok: boolean; removed: number }>
  markSeen: (videoId: number) => Promise<{ ok: boolean }>
}

interface Api {
  app: AppApi
  player: PlayerApi
  watch: WatchApi
  favorites: FavoritesApi
  pip: PipApi
  appearance: AppearanceApi
  settings: SettingsApi
  downloads: DownloadsApi
  sites: SitesApi
  categories: CategoriesApi
  bindings: BindingsApi
  backup: BackupApi
  home: HomeApi
  videos: VideosApi
  cache: CacheApi
  updater: UpdaterApi
  log: LogApi
  diagnostics: DiagnosticsApi
  lan: LanApi
  cast: CastApi
  mcp: McpApi
  windowControls: WindowControls
}

interface LogApi {
  /** 上报一条渲染层错误：主进程写进 Data/Logs/main.log（一分钟最多 20 条） */
  error: (input: RendererErrorInput) => Promise<{ ok: boolean; error?: string }>
}

interface DiagnosticsApi {
  /** 导出诊断信息 zip（版本、设置快照、库统计、日志；密码 / token / PIN 已打码） */
  export: () => Promise<DiagnosticsExportResult>
  /** 打开日志目录 */
  openLogs: () => Promise<{ ok: boolean }>
}

interface Window {
  electron: import('@electron-toolkit/preload').ElectronAPI
  api: Api
}
