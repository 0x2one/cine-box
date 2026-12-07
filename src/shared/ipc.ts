/**
 * 主进程 / preload / 渲染层共用的 IPC 契约：数据形状 + zod 校验 schema。
 *
 * 这里是 IPC 类型的唯一来源：
 * - `api.d.ts` 通过内联 `import('../shared/ipc')` 引用这里的类型，不再手写接口；
 * - `preload` 的 `invoke()` 用 `IpcInputs` / `IpcOutputs` 约束通道与入参；
 * - 主进程的 `handleIpcValidated()` 用 `ipcSchemas` 校验入参，非法输入统一返回
 *   `{ ok: false, error: 'INVALID_INPUT' }`。
 *
 * 本文件只放纯类型与 schema，不 import electron / fs，也不读取任何运行时状态，
 * 所以可以同时被主进程、preload 与渲染层的类型检查引用。
 */
import { z } from 'zod'

export interface WindowControls {
  minimize: () => Promise<void>
  maximize: () => Promise<void>
  close: () => Promise<void>
  isMaximized: () => Promise<boolean>
  onMaximizeChange: (callback: (maximized: boolean) => void) => () => void
}

export interface AppInfo {
  name: string
  version: string
  electron: string
  chrome: string
  node: string
  v8: string
  platform: string
  arch: string
  /** 是否已打包（开发模式下不触发自动更新） */
  packaged: boolean
  /** 是否支持检查更新（开发模式可用 CINEBOX_DEV_UPDATE=1 联调） */
  canUpdate: boolean
}

/** 启动时打开的页面：推荐（首页）或搜索视频 */
export type AppStartView = 'home' | 'search'

/** 启动时主窗口的大小：适中 / 大屏 / 超大 */
export type AppWindowSize = 'medium' | 'large' | 'xlarge'

/** 渲染层点某一集时传给播放窗的信息：详情由播放页自己按 videoId 取 */
export interface PlayerOpenInput {
  videoId: number
  /** 优先起播的来源（VideoDetailSource.id） */
  sourceId?: number
  /** 来源里的线路下标（playLines 原始下标） */
  lineIndex?: number
  /** 线路里的集数下标（episodes 原始下标） */
  episodeIndex?: number
  /** 详情加载前先显示的片名 / 集数 */
  title?: string
  episodeName?: string
  /** 起播位置（秒）：续播用；<5 秒或离结尾不足 10 秒时播放页不跳 */
  startTime?: number
}

export interface PlayerPayload extends Omit<PlayerOpenInput, 'videoId'> {
  /** 每次打开都递增：播放页靠它重新取详情、重新起播 */
  token: number
  /** 库里的视频 id；播下载到本机的文件时没有 */
  videoId?: number
  /**
   * 本机文件（下载中心）的 cine-file:// 地址：有它时播放页直接播，
   * 不再按 videoId 取详情。只有主进程的 downloads:play 会填。
   */
  fileUrl?: string
  /** 本机文件名，详情加载前先当标题用 */
  fileName?: string
  /** fileUrl 是离线缓存包里的 m3u8：播放页按 HLS 处理 */
  hls?: boolean
  /** 缓存记录 id：本机播放页据此投屏（只有 downloads:play 会填） */
  downloadId?: string
}

export interface PlayerOpenResult {
  ok: boolean
  /** INVALID_INPUT：videoId 不合法 */
  error?: string
}

/** 播放页截图（C-04）：渲染层只给画面和时间，文件名由主进程拼 */
export interface ScreenshotSaveInput {
  /** `canvas.toDataURL('image/png')` 的结果 */
  dataUrl: string
  /** 片名 / 集名：拼进「片名-集名-时间.png」，缺省就只写时间 */
  title?: string
  episode?: string
}

export type ScreenshotSaveResult =
  | { ok: true; path: string }
  /** INVALID_IMAGE：不是合法 PNG（或被 canvas 污染拿不到像素）；WRITE_FAILED：写不进去 */
  | { ok: false; error: 'INVALID_IMAGE' | 'WRITE_FAILED' }

/**
 * 画中画小窗：应用自己的置顶小窗口（浏览器原生画中画顶部那颗来源标签是 Chromium 画的，
 * 开发时是 localhost:5173、打包后是 file://，页面改不了，所以改成自己开窗写片名 + 集数）。
 */
export interface PipOpenInput {
  /** 可播地址：在线 m3u8 / 本机缓存包（127.0.0.1）/ cine-file:// 本机文件 */
  url: string
  /** m3u8 走 hls.js；auto 交给 <video> 原生解码（本机 mp4） */
  type: 'm3u8' | 'auto'
  title: string
  /** 当前播放的集数，空串就不显示那颗胶囊 */
  episode?: string
  /** 从主播放器切过去的播放位置（秒） */
  position?: number
}

export interface PipPayload extends PipOpenInput {
  /** 每次推新载荷都递增：画中画页靠它重新起播 */
  token: number
}

export interface PipCloseInput {
  /** 关窗时小窗里的播放位置，交回主播放器续播 */
  position?: number
  /** 关掉之后把播放窗拉到前面（「回到播放器」） */
  focusPlayer?: boolean
  /** 只关窗、不通知播放页续播（换集 / 换片 / 播放窗关闭时用） */
  notify?: boolean
}

/**
 * 播放窗需要跟随的外观：播放页固定深色（不跟主窗口明暗模式），
 * 跟着主窗口选中的主题配色走深色那一份，再叠加强调色；窗口底色由主进程固定成深色。
 */
export interface PlayerAppearance {
  /** 强调色 key（见 theme/appearance.ts 的 ACCENTS） */
  accent: string
  /** 主题配色 key（见 theme/appearance.ts 的 THEMES） */
  theme: string
}

/** MCP 服务配置：是否开启、监听地址 / 端口、访问令牌 */
export interface McpSettings {
  enabled: boolean
  /** 127.0.0.1 / 0.0.0.0 / 本机 IPv4 */
  host: string
  /** 1024–65535 */
  port: number
  /** 访问令牌；回环监听可为空，非回环监听必须非空 */
  token: string
}

export type McpError =
  | 'INVALID_INPUT'
  | 'INVALID_HOST'
  | 'INVALID_PORT'
  | 'TOKEN_REQUIRED'
  | 'PORT_IN_USE'
  | 'ADDRESS_UNAVAILABLE'
  | 'PERMISSION'
  | 'START_FAILED'

export interface McpState {
  running: boolean
  /** 运行中是实际监听配置；未运行时是最近一次保存的配置 */
  host: string
  port: number
  /** 形如 http://127.0.0.1:3927/mcp；绑定 0.0.0.0 时列出本机每个 IPv4 */
  urls: string[]
  /** 本机 IPv4 地址，监听地址下拉框用 */
  addresses: LanAddress[]
  /** 最近一次启动失败的原因码；成功启动 / 停止后清空 */
  error?: McpError
  /** ISO 8601；服务没启动时为空串 */
  startedAt: string
}

export interface McpSnapshot {
  settings: McpSettings
  state: McpState
}

export interface McpConfigureResult {
  ok: boolean
  error?: McpError
  message?: string
  settings: McpSettings
  state: McpState
}

export interface AppSettings {
  openAtLogin: boolean
  closeToTray: boolean
  autoDownload: boolean
  /**
   * 是否显示 18+ 内容：关闭时，标记为 18+ 的站点 / 分类 / 视频在推荐、找片看、
   * 搜索、播放页与局域网共享页里一律不可见；控制台仍然能看到并管理。
   */
  allowAdult: boolean
  /** 全局快捷键，空字符串表示未启用 */
  showShortcut: string
  /** 默认首页：启动映盒影院时打开的页面 */
  startView: AppStartView
  /** 启动时主窗口的大小 */
  windowSize: AppWindowSize
  /** 采集时优先使用哪个站点的 pic 填 videos.pic，空串表示不指定 */
  defaultPicSiteId: string
  /** 同时采集的站点数（1–4）：跨站并行，同一站点始终串行 */
  collectConcurrency: number
  /** 下载文件的保存目录（绝对路径） */
  downloadPath: string
  /** 同时下载的任务数（1–5） */
  downloadConcurrency: number
  /** 单集内部同时下载的分片数（1–6） */
  downloadSegmentConcurrency: number
  /** 下载限速（KB/s，0 = 不限）：所有缓存任务共用一个令牌桶 */
  downloadSpeedLimit: number
  /** 仅在夜间下载（23:00–07:00，默认关）：窗口外只排队，到点自动开始 */
  downloadNightOnly: boolean
  /** 下载自动清理开关（默认关）：打开后按下面两项阈值删最旧的已完成缓存 */
  downloadCleanupEnabled: boolean
  /** 缓存保留天数（0 = 不限） */
  downloadCleanupDays: number
  /** 缓存总容量上限（字节，0 = 不限） */
  downloadCleanupMaxBytes: number
  /** 详情缓存自动清理开关（默认开）：打开后按下面两项阈值删最久没读过的详情 */
  detailCacheEnabled: boolean
  /** 详情缓存总容量上限（字节，0 = 不限） */
  detailCacheMaxBytes: number
  /** 详情缓存保留天数（0 = 不限） */
  detailCacheMaxAgeDays: number
  /** 网络代理配置 */
  network: NetworkSettings
  /** MCP 服务配置 */
  mcp: McpSettings
  /** 打开视频时自动续播（普通卡片入口）；默认关 */
  autoResume: boolean
  /**
   * 下载中心点「播放」时打开带详情的完整播放页（简介 / 剧集面板），
   * 播放页会优先播这一集的本机缓存；默认关，仍是只播本机缓存包的最小播放页。
   */
  downloadPlayWithDetail: boolean
  /** 系统通知总开关；默认开 */
  notifications: boolean
}

/** 代理模式：禁用 / 跟随系统 / 自定义 */
export type NetworkProxyMode = 'off' | 'system' | 'custom'

/** 自定义代理协议：HTTP(S) 代理或 SOCKS5 代理 */
export type NetworkProxyType = 'http' | 'socks5'

export interface NetworkSettings {
  mode: NetworkProxyMode
  type: NetworkProxyType
  /** 代理服务器地址（域名 / IPv4 / IPv6，不带协议） */
  host: string
  /** 代理端口；缺失或 0 时主进程回落成默认 7897 */
  port: number
  /** 代理身份验证，默认关闭 */
  authEnabled: boolean
  username: string
  password: string
  /** 代理验证地址，默认 https://www.google.com */
  testUrl: string
}

export interface SetNetworkResult {
  ok: boolean
  /** INVALID_PROXY：自定义代理没填完整；BRIDGE_FAILED：本机桥接启动失败 */
  error?: 'INVALID_PROXY' | 'BRIDGE_FAILED'
  message?: string
  settings: AppSettings
}

export interface NetworkTestInput {
  /** 表单里的草稿配置，未保存也能验证 */
  settings: NetworkSettings
  /** 为空时用 settings.testUrl */
  url?: string
}

export interface NetworkTestResult {
  ok: boolean
  /** 实际验证的地址 */
  url: string
  /** HTTP 状态码，没拿到响应时为 0 */
  status: number
  elapsedMs: number
  /** 这次验证使用的代理说明 */
  proxy: string
  error?:
    | 'INVALID_URL'
    | 'INVALID_PROXY'
    | 'PROXY_UNREACHABLE'
    | 'PROXY_AUTH'
    | 'PROXY_CONNECT_FAILED'
    | 'PROXY_PROTOCOL'
    | 'TIMEOUT'
    | 'NETWORK'
    | 'BRIDGE_FAILED'
  message: string
}

export interface SetShortcutResult {
  ok: boolean
  /** CONFLICT：被其它程序占用；INVALID：无法识别的组合键 */
  error?: string
  shortcut: string
}

export type SiteFormat = 'xml' | 'json'

export interface Site {
  /** 唯一 ID：UUID 去掉横线（32 位十六进制） */
  id: string
  /** 站点名称 */
  name: string
  /** 显示名称，留空表示沿用名称 */
  display: string
  /** 采集站地址 */
  address: string
  format: SiteFormat
  /** 备注 */
  remark: string
  /**
   * 是否支持在线检索：开启后搜索页可以切到「在线」，
   * 控制台「采集」里也多出「检索」这种采集方式。
   */
  onlineSearch: boolean
  /**
   * 是否禁用：禁用后仍然可以编辑，但不再采集、不参与搜索（本地 / 在线），
   * 推荐页与列表页也不再显示只属于它的视频；缓存数据保留，重新启用即恢复。
   */
  disabled: boolean
  /**
   * 是否 18+ 站点：设置里关闭 18+ 内容时，这个站点的视频在展示端与共享页里不可见，
   * 在线检索也不会再问这个站点；控制台仍能看到并管理。
   */
  adult: boolean
  /** ISO 8601 */
  createdAt: string
  updatedAt: string
}

export interface SiteInput {
  name: string
  display?: string
  address: string
  format?: SiteFormat
  remark?: string
  onlineSearch?: boolean
  disabled?: boolean
  adult?: boolean
}

export interface AddSiteResult {
  ok: boolean
  /**
   * INVALID_NAME：名称为空；INVALID_ADDRESS：地址不是 http(s)；INVALID_FORMAT：格式不合法；
   * NOT_FOUND：与 UpdateSiteResult 共用结果类型（新增不会真的返回）
   */
  error?: 'INVALID_NAME' | 'INVALID_ADDRESS' | 'INVALID_FORMAT' | 'NOT_FOUND'
  site?: Site
}

export interface UpdateSiteResult {
  ok: boolean
  /** 同上，另有 NOT_FOUND：站点已被删除 */
  error?: 'INVALID_NAME' | 'INVALID_ADDRESS' | 'INVALID_FORMAT' | 'NOT_FOUND'
  site?: Site
}

export interface RemoveSiteResult {
  ok: boolean
  /** 删除后剩余的站点列表 */
  sites: Site[]
}

/** 在线检索自检里的一条命中（只给界面看，不写缓存库） */
export interface SiteSearchTestItem {
  sourceVideoId: string
  name: string
  note: string
  sourceTime: string
}

/**
 * 站点「在线检索」自检结果：发一次真实的 wd 请求，只看返回。
 * 老部署会忽略 wd 仍返回整页数据，所以要看结果里有没有片名真的包含关键词。
 */
export interface SiteSearchTestResult {
  /** 请求 + 解析是否成功（verdict 为 empty / ignored 时也是 true） */
  ok: boolean
  /** NOT_FOUND / INVALID_INPUT / NETWORK / HTTP_xxx / PARSE / CLOSED / AUTH */
  error?: string
  siteId: string
  keyword: string
  /** 实际请求地址，可复制出来排查 */
  url: string
  elapsedMs: number
  /** HTTP 状态码，网络失败时为 0 */
  status: number
  recordCount: number
  pageCount: number
  pageSize: number
  /** 本页解析出的条数 */
  count: number
  /** 本页片名包含关键词的条数 */
  matched: number
  /** 前几条命中，最多 10 条 */
  items: SiteSearchTestItem[]
  verdict: 'supported' | 'ignored' | 'empty' | 'failed'
  message: string
}

export interface SiteCategory {
  /** 主进程生成的 32 位十六进制 ID */
  id: string
  /** 所属站点 ID */
  siteId: string
  /** 采集接口返回的分类 ID（苹果 CMS type_id / RSS <ty id>） */
  sourceId: string
  name: string
  /** 创建 / 更新时间，ISO 8601 */
  createdAt: string
  updatedAt: string
}

export interface SiteCategoriesResult {
  ok: boolean
  /** NOT_FOUND：站点已被删除；NETWORK：连接失败 / 超时；HTTP：站点返回非 2xx；PARSE：返回内容无法解析 */
  error?: 'NOT_FOUND' | 'NETWORK' | 'HTTP' | 'PARSE'
  message?: string
  categories?: SiteCategory[]
}

/** 新增 / 消失的分类 */
export interface SiteCategoryChange {
  /** 采集接口返回的分类 ID */
  sourceId: string
  name: string
}

/** 来源 ID 不变、名称变化的分类 */
export interface SiteCategoryRename {
  sourceId: string
  /** 库内原名称 */
  from: string
  /** 本次抓取的新名称 */
  to: string
}

export interface SiteCategoryDiff {
  /** 新增：库中没有、本次抓取到 */
  added: SiteCategoryChange[]
  /** 消失：库中有、本次未返回（增量更新时保留） */
  removed: SiteCategoryChange[]
  /** 改名 */
  renamed: SiteCategoryRename[]
}

export interface SiteCategoriesRefreshResult {
  ok: boolean
  /** NOT_FOUND：站点已被删除；NETWORK / HTTP / PARSE：抓取失败 */
  error?: 'NOT_FOUND' | 'NETWORK' | 'HTTP' | 'PARSE'
  message?: string
  /** 与库内数据相比是否有变化 */
  hasChanges?: boolean
  diff?: SiteCategoryDiff
}

export interface SiteCategoriesApplyResult {
  ok: boolean
  /** EXPIRED：抓取结果已过期，需要重新获取；INVALID_MODE：更新方式不合法；NOT_FOUND：站点已删除 */
  error?: 'EXPIRED' | 'INVALID_MODE' | 'NOT_FOUND'
  categories?: SiteCategory[]
}

/** 本地视频分类：树形结构，parentId 为空表示一级分类 */
export interface VideoCategory {
  /** 主进程生成的 32 位十六进制 ID */
  id: string
  /** 上级分类 ID，一级分类为 null */
  parentId: string | null
  name: string
  /** 同级排序，从 0 开始连续编号 */
  sortOrder: number
  /** 是否在展示端显示：关闭后该分类及其整棵子树都不再展示，管理页仍会列出 */
  visible: boolean
  /** 是否 18+ 分类：设置里关闭 18+ 内容时，这个分类（含整棵子树）的视频在展示端不可见 */
  adult: boolean
  /** 创建 / 更新时间，ISO 8601 */
  createdAt: string
  updatedAt: string
}

export interface VideoCategoryInput {
  name: string
  /** 上级分类：新增时不传即一级分类；编辑时不传表示保持原样，传 null 表示移到一级分类 */
  parentId?: string | null
  /** 18+ 分类：新增时不传按关闭；编辑时不传表示保持原样 */
  adult?: boolean
}

/** 拖拽落点：目标之前 / 成为目标的子分类 / 目标之后 */
export type CategoryPlacement = 'before' | 'inside' | 'after'

export interface VideoCategoryResult {
  ok: boolean
  /** INVALID_NAME：名称为空；INVALID_PARENT：上级不存在；INVALID_PLACEMENT：落点不合法；
   * DUPLICATE_NAME：同级同名；CYCLE：移动到自己的子分类下；NOT_FOUND：分类已被删除 */
  error?:
    | 'INVALID_NAME'
    | 'INVALID_PARENT'
    | 'INVALID_PLACEMENT'
    | 'DUPLICATE_NAME'
    | 'CYCLE'
    | 'NOT_FOUND'
  /** 变更后的完整分类列表，已按同级顺序排好 */
  categories?: VideoCategory[]
}

/** 绑定定位：站点 + 在线分类，唯一键就是这两个字段的组合 */
export interface BindingTarget {
  siteId: string
  siteCategoryId: string
}

/** 站点分类弹窗用：某个在线分类绑到了哪个本地分类 */
export interface SiteCategoryBinding {
  siteCategoryId: string
  /** 绑定的本地分类 */
  categoryId: string
  /** 本地分类完整路径，如「电影 / 动作片」 */
  categoryPath: string
}

/** 分类页只读列表用：某个本地分类收了哪些在线分类 */
export interface CategoryBinding {
  id: string
  siteId: string
  /** 站点显示名（display 为空时取 name） */
  siteName: string
  siteCategoryId: string
  /** 采集接口返回的分类 ID */
  sourceId: string
  /** 在线分类名，读取时 join 取最新值 */
  name: string
  createdAt: string
}

export interface BindingResult {
  ok: boolean
  /** INVALID_INPUT：入参不合法，或 siteId 与在线分类对不上；NOT_FOUND：本地分类 / 在线分类已被删除 */
  error?: 'INVALID_INPUT' | 'NOT_FOUND'
}

/** 一份备份里包含的数据量 */
export interface BackupCounts {
  sites: number
  siteCategories: number
  categories: number
  bindings: number
  schedules: number
  /** 收藏（旧备份没有这一项时为 0） */
  favorites: number
}

/** 备份记录：备份目录里的一个 JSON 文件 */
export interface BackupRecord {
  /** 备份文件名，同时作为记录 ID */
  id: string
  /** 生成备份的时间，ISO 8601 */
  createdAt: string
  /** 生成备份时的应用版本 */
  appVersion: string
  /** 文件大小（字节） */
  size: number
  counts: BackupCounts
  /** 恢复前自动生成的安全备份 */
  auto: boolean
}

export interface BackupListResult {
  /** 备份目录绝对路径 */
  directory: string
  records: BackupRecord[]
}

export interface BackupCreateResult {
  ok: boolean
  /** EMPTY：当前没有可备份的数据；WRITE_FAILED：写入备份文件失败 */
  error?: 'EMPTY' | 'WRITE_FAILED'
  record?: BackupRecord
}

export interface BackupRemoveResult {
  ok: boolean
}

export interface BackupExportResult {
  ok: boolean
  /** 用户取消了保存对话框 */
  canceled?: boolean
  /** NOT_FOUND：记录已不存在；WRITE_FAILED：复制失败 */
  error?: 'NOT_FOUND' | 'WRITE_FAILED'
  /** 用户选择的目标路径 */
  path?: string
}

export interface BackupPickResult {
  ok: boolean
  /** 用户取消了选择对话框 */
  canceled?: boolean
  /** NOT_FOUND：文件不存在；INVALID：不是有效备份；UNSUPPORTED：备份版本更高；READ_FAILED：读取失败 */
  error?: 'NOT_FOUND' | 'INVALID' | 'UNSUPPORTED' | 'READ_FAILED'
  /** 用户选中的文件绝对路径，确认恢复时原样传回 */
  path?: string
  record?: BackupRecord
}

export interface BackupRestoreResult {
  ok: boolean
  /** NOT_FOUND：记录或文件不存在；INVALID：文件内容不合法；UNSUPPORTED：版本更高；
   * READ_FAILED：读取失败；WRITE_FAILED：写入备份或恢复前备份失败；EMPTY 与创建共用错误码 */
  error?: 'EMPTY' | 'NOT_FOUND' | 'INVALID' | 'UNSUPPORTED' | 'READ_FAILED' | 'WRITE_FAILED'
  /** 备份里的数据量，用于恢复成功的提示 */
  counts?: BackupCounts
  /** 恢复前自动备份的当前数据；当前库为空时没有 */
  safety?: BackupRecord
}

/** 恢复来源：库内备份记录，或用户自定义的文件路径 */
export interface RestoreSource {
  id?: string
  path?: string
}

export type CachePhase = 'enumerate' | 'measure' | 'clear'

export interface CacheProgress {
  /** enumerate：统计文件数量；measure：计算体积；clear：正在清理 */
  phase: CachePhase
  /** 0-100，enumerate 阶段没有总量，固定为 0 */
  percent: number
  /** 已统计到的缓存体积（字节） */
  bytes: number
  /** 已处理的文件数（enumerate 阶段为已发现的文件数） */
  files: number
  /** 当前缓存目录的中文名称 */
  current: string
}

export interface CacheSummary {
  /** 缓存总字节数 */
  size: number
  /** 缓存文件总数 */
  files: number
  /** ISO 8601，本次扫描完成时间 */
  scannedAt: string
}

export interface CacheClearResult extends CacheSummary {
  /** 本次清理掉的字节数 */
  freed: number
  /** 清理失败、仍被占用的缓存目录数 */
  locked: number
}

/** 采集模式：增量 / 全量按列表翻页，检索按片名（wd）在线检索 */
export type CollectMode = 'incremental' | 'full' | 'search'

/** 定时计划只支持按列表翻页的两种 */
export type ScheduleMode = 'incremental' | 'full'

export type FetchRange = 'all' | '24h' | '48h'

/** 定时方式：按间隔 / 每天固定时间 / 当天第一次启动应用时 */
export type ScheduleTiming = 'interval' | 'daily' | 'startup'

export type CollectStatus =
  'idle' | 'queued' | 'running' | 'paused' | 'replacing' | 'done' | 'error'

export type CollectOrigin = 'manual' | 'schedule'

export type LogLevel = 'info' | 'warn' | 'error'

export type SearchWordStatus = 'pending' | 'running' | 'done' | 'error'

/** 检索进度里绑定的一个关键词及其采集状态 */
export interface CollectSearchWord {
  word: string
  status: SearchWordStatus
  /** 已经抓到的条数（达到上限时停在上限） */
  fetched: number
  error: string
  updatedAt: string
}

export interface VideoCollectProgress {
  /** `${siteId}:${mode}:${fetchRange}` */
  id: string
  siteId: string
  mode: CollectMode
  fetchRange: FetchRange
  status: CollectStatus
  page: number
  pageCount: number
  recordCount: number
  pageSize: number
  fetched: number
  inserted: number
  updated: number
  failed: number
  deleted: number
  error: string
  startedAt: string
  finishedAt: string
  updatedAt: string
  /** 上次是被应用退出 / 崩溃打断的（不是用户手动暂停）；启用「启动后继续」的计划会接着采 */
  interrupted: boolean
  /** 只有 mode = search 才有：这条进度绑定的关键词与各自的采集状态 */
  words?: CollectSearchWord[]
}

export interface VideoCollectStartInput {
  siteId: string
  mode: CollectMode
  fetchRange: FetchRange
  restart?: boolean
  maxPages?: number
  allowEmpty?: boolean
  /** 采集时顺带把详情文件也抓下来（默认只写列表索引） */
  cacheDetail?: boolean
  /** 探测到的真实每页条数；省略时主进程先探测，失败按默认 100 */
  pageSize?: number
  /** 检索模式要采集的关键词：同一站点一条进度，多次提交累积成去重列表 */
  words?: string[]
}

export interface VideoCollectStartResult {
  ok: boolean
  error?: string
  progress?: VideoCollectProgress
  /** 本次任务实际使用的每页条数 */
  pageSize?: number
}

export interface VideoSchedule {
  siteId: string
  mode: ScheduleMode
  fetchRange: FetchRange
  timing: ScheduleTiming
  intervalMinutes: number
  /** timing = daily 时的时间点（HH:mm） */
  dailyTime: string
  enabled: boolean
  /** 采集时是否顺带生成详情缓存 */
  cacheDetail: boolean
  /** 应用启动时继续上次被退出打断的采集（只对本站点生效） */
  resumeOnStartup: boolean
  /** 保存计划时探测到的真实每页条数；0 = 未知 */
  pageSize: number
  nextRunAt: string
  lastRunAt: string
  createdAt: string
  updatedAt: string
}

export interface VideoScheduleInput {
  siteId: string
  enabled: boolean
  timing: ScheduleTiming
  intervalMinutes: number
  dailyTime: string
  mode: ScheduleMode
  fetchRange: FetchRange
  cacheDetail?: boolean
  /** 启动后继续上次没跑完的采集；省略时保持原设置（新计划默认开） */
  resumeOnStartup?: boolean
  /** 探测结果由主进程写入，渲染层不传 */
  pageSize?: number
}

export interface VideoScheduleListResult {
  ok: boolean
  error?: string
  schedules: VideoSchedule[]
}

export interface VideoScheduleSaveResult {
  ok: boolean
  error?: 'INVALID_INPUT' | 'NOT_FOUND' | 'CACHE_UNAVAILABLE'
  schedule?: VideoSchedule
}

export interface VideoCollectLog {
  id: number
  createdAt: string
  level: LogLevel
  siteId: string
  mode: string
  fetchRange: string
  message: string
  detail: string
}

export interface VideoLogQuery {
  siteId?: string
  level?: LogLevel
  /** 只取该 ISO 时间之后的日志 */
  since?: string
  /** newest：最新一批（倒序返回）；oldest：最早一批（正序返回） */
  order?: 'newest' | 'oldest'
  limit?: number
}

export interface VideoLogListResult {
  ok: boolean
  error?: string
  logs: VideoCollectLog[]
}

export interface VideoCapacitySite {
  siteId: string
  siteName: string
  videoCount: number
  sourceCount: number
  detailCount: number
  detailBytes: number
}

export interface VideoCapacity {
  dbBytes: number
  dbFileBytes: number
  walBytes: number
  shmBytes: number
  videoCount: number
  sourceCount: number
  detailCount: number
  detailBytes: number
  logCount: number
  siteCount: number
  /** 没有任何来源的视频；只有按站点统计那一档才数，概览恒为 0 */
  orphanCount: number
  lastCollectedAt: string
  sites: VideoCapacitySite[]
}

export interface VideoCapacityDrift {
  indexCount: number
  indexBytes: number
  fileCount: number
  fileBytes: number
  missing: number
  orphan: number
  tempFiles: number
  fixed: number
  scannedAt: string
}

export interface VideoCapacityScanResult extends VideoCapacity {
  drift: VideoCapacityDrift | null
}

/** 容量页「整理数据库」的结果（E-09） */
export interface VideoVacuumResult {
  ok: boolean
  /** DISK_FULL：剩余空间不够约 2 倍库大小；BUSY：采集 / 写入正占用；FAILED：其它原因 */
  error?: 'DISK_FULL' | 'BUSY' | 'FAILED'
  /** 整理前后的 db + wal + shm 字节数 */
  beforeBytes: number
  afterBytes: number
  freedBytes: number
  elapsedMs: number
  freeBytes: number
}

/** 容量页「清理无来源视频」的结果 */
export interface VideoOrphanPurgeResult {
  ok: boolean
  error?: string
  videos: number
  edits: number
}

export interface VideoStats {
  videoCount: number
  sourceCount: number
  lastCollectedAt: string
}

export interface VideoListQuery {
  keyword?: string
  categoryId?: string
  /** 多个本地分类的并集（列表页「全部」用）：传了就按这些分类的子树一起过滤 */
  categoryIds?: string[]
  page?: number
  pageSize?: number
  visibility?: 'all' | 'shown' | 'hidden'
  /**
   * 是否需要总数。默认 true；分页取第 2 页及以后时传 false，省掉一次统计，
   * 此时返回的 total 为 0，不要拿它覆盖已经知道的总数。
   */
  withTotal?: boolean
  /**
   * 是否连同禁用站点的视频一起返回。默认 false：禁用站点的来源不算数，
   * 只被禁用站点收录的视频查不到；控制台「视频」页传 true 才能看到全部。
   */
  includeDisabledSites?: boolean
  /**
   * 是否连同 18+ 的视频一起返回。默认 false：设置里关闭 18+ 内容时，标记为 18+
   * 的站点 / 分类 / 视频在展示端一律查不到；控制台传 true 才能看到并管理。
   * 设置里打开 18+ 内容后这个字段不再起作用（全部可见）。
   */
  includeAdult?: boolean
}

export interface VideoListItem {
  id: number
  name: string
  pic: string
  /** 封面加载失败时可依次尝试的其它来源封面 */
  picCandidates: string[]
  note: string
  introExcerpt: string
  introTruncated: boolean
  latestTs: number
  latestTime: string
  sourceCount: number
  vodActor: string
  vodClass: string
  siteId: string
  sourceVideoId: string
  categoryId: string
  categoryName: string
  /** 绑定后的本地分类路径（如「电影 / 动作片」）；展示侧只统计启用站点，控制台 includeDisabledSites 时包含禁用站点，未绑定时为空数组 */
  localCategoryPaths: string[]
  hidden: boolean
  /** 被标记为 18+（人工标记 / 来源站点 / 绑定分类任一命中） */
  adult: boolean
  /** 人工标记了 18+（只看人工编辑） */
  adultManual: boolean
  edited: boolean
  /** 已在首页海报叠层里 */
  inPoster?: boolean
  /** 已在哪些首页分类里推荐 */
  homeSections?: { categoryId: string; title: string }[]
  /** 已加入搜索页底部推荐 */
  inSearch?: boolean
  /** 已收藏（按 name_key 批量判定，卡片右上角心形） */
  favorited?: boolean
  /** 视频所属的本地一级分类 id（按绑定关系推导，推荐只能进这些分类） */
  boundCategoryIds?: string[]
}

export interface VideoListResult {
  ok: boolean
  items: VideoListItem[]
  total: number
  page: number
  pageSize: number
  error?: string
  /**
   * 这次筛选的视频全部是 18+、而设置里隐藏了 18+：主进程没有查库，直接返回空。
   * 展示端据此显示「内容被 18+ 设置隐藏」。
   */
  hiddenByAdult?: boolean
}

/** 只问数量时的结果（不取行） */
export interface VideoCountResult {
  ok: boolean
  total: number
  error?: string
}

/** 在线检索里单个站点的情况 */
export interface VideoOnlineSearchSite {
  siteId: string
  ok: boolean
  /** 该站点本次返回的条数（≤ 20） */
  count: number
  /** 站点报告的总命中数，0 = 未知；大于 count 说明后台还会继续采 */
  recordCount: number
  /** NETWORK / HTTP_xxx / PARSE / CLOSED / AUTH / DB */
  error?: string
}

/** 展示端搜索页「在线」模式的一次检索结果 */
export interface VideoOnlineSearchResult {
  ok: boolean
  /** CACHE_UNAVAILABLE / INVALID_INPUT */
  error?: string
  keyword: string
  /** 参与检索的站点数 */
  siteCount: number
  items: VideoListItem[]
  /** 合并后的命中总数（items 可能被截断） */
  total: number
  truncated: boolean
  sites: VideoOnlineSearchSite[]
  /** 成功入队的检索采集任务数 */
  queued: number
}

export interface VideoUpdateInput {
  note?: string
  intro?: string
  vodActor?: string
  vodClass?: string
  pic?: string
  picSiteId?: string
  hidden?: boolean
  /** 人工标记 18+：设置里关闭 18+ 内容时展示端不再出现 */
  adult?: boolean
}

export interface VideoUpdateResult {
  ok: boolean
  error?: string
}

export interface VideoPlayEpisode {
  name: string
  url: string
}

export interface VideoPlayLine {
  flag: string
  episodes: VideoPlayEpisode[]
}

export interface CachedVideoDetail {
  format: string
  version: number
  siteId: string
  sourceVideoId: string
  fetchedAt: string
  sourceTime: string
  sourceTs: number
  name: string
  pic: string
  note: string
  intro: string
  state: string
  year: string
  area: string
  lang: string
  actor: string
  vodClass: string
  director: string
  category: { id: string; name: string }
  playLines: VideoPlayLine[]
}

export interface VideoDetailSource {
  id: number
  siteId: string
  siteName: string
  sourceVideoId: string
  name: string
  pic: string
  note: string
  sourceTime: string
  sourceTs: number
  categoryId: string
  categoryName: string
  vodActor: string
  vodClass: string
  detailAvailable: boolean
  detailStale: boolean
  detailCachedAt: string
  detailSize: number
  detailAccessedAt: string
  detailError: string
  detail?: CachedVideoDetail
}

export interface VideoDetail {
  id: number
  name: string
  pic: string
  /** 封面加载失败时可依次尝试的其它来源封面 */
  picCandidates: string[]
  note: string
  introExcerpt: string
  introTruncated: boolean
  latestTs: number
  latestTime: string
  vodActor: string
  vodClass: string
  sourceCount: number
  sources: VideoDetailSource[]
  hidden: boolean
  /** 被标记为 18+（人工标记 / 来源站点 / 绑定分类任一命中） */
  adult: boolean
  /** 人工标记了 18+（只看人工编辑，编辑弹窗回显这一份） */
  adultManual: boolean
  edited: boolean
  picSiteId: string
  /** 各来源绑定的本地分类路径（如「电影 / 动作片」）；只统计启用站点，未绑定时为空数组 */
  localCategoryPaths?: string[]
}

export interface VideoDetailResult {
  ok: boolean
  error?: string
  video?: VideoDetail
}

export interface VideoDetailRefreshResult extends VideoDetailResult {
  refreshed: number
  failed: number
}

/** 按来源补详情：只回详情本体，来源元信息由首次详情读取带过来 */
export interface VideoDetailSourceResult {
  ok: boolean
  error?: string
  detail?: CachedVideoDetail
}

export interface DetailClearResult {
  ok: boolean
  freedBytes?: number
  removedFiles?: number
  error?: string
}

/** 容量页「删除站点数据」的结果 */
export interface VideoSitePurgeResult {
  ok: boolean
  error?: string
  /** 删掉的来源行 */
  sources: number
  /** 跟着一起删掉的视频（只在这个站点有来源的那些） */
  videos: number
  /** 与其它站点共有、只重新挑主来源的视频数 */
  shared: number
  detailCount: number
  detailBytes: number
  /** 一起清掉的采集日志条数 */
  logs: number
}

/** 批量重写 videos.pic 的进度 */
export interface PicCleanProgress {
  processed: number
  total: number
  changed: number
  /** 人工封面视频里，基图被顺带更新的条数（显示端不变） */
  skipped: number
  percent: number
}

/** 批量重写 videos.pic 的结果 */
export interface PicCleanResult {
  ok: boolean
  error?: string
  total: number
  changed: number
  skipped: number
  cancelled: boolean
}

/** 最近一次同步的完整记录 */
export interface PicCleanOutcome extends PicCleanResult {
  siteId: string
  startedAt: string
  finishedAt: string
  durationMs: number
}

/** 同步任务状态：重新进入页面时回填进度、取消中状态和上次结果 */
export interface PicCleanStatus {
  ok: boolean
  running: boolean
  cancelling: boolean
  progress: PicCleanProgress | null
  siteId: string
  startedAt: string
  lastResult: PicCleanOutcome | null
}

export interface PicSiteCoverage {
  siteId: string
  covered: number
}

export interface PicSample {
  videoId: number
  name: string
  currentPic: string
  nextPic: string
  changed: boolean
  manual: boolean
}

export interface PicCleanStats {
  ok: boolean
  error?: string
  siteId: string
  total: number
  covered: number
  stale: number
  empty: number
  manual: number
  sites: PicSiteCoverage[]
  samples: PicSample[]
}

export interface VideoCacheClearResult {
  ok: boolean
  freedBytes?: number
  error?: string
}

/** 首页分类推荐规则：manual 用视频列表里「推荐」进来的视频，latest 按更新时间取前 N 部 */
export type HomeRule = 'manual' | 'latest'

/** 图片裁剪：原图中要显示的区域，按原图宽高归一化到 0–1 */
export interface HomeCrop {
  x: number
  y: number
  w: number
  h: number
}

/** 条目的展示覆盖字段：空串表示沿用视频库里的值 */
export interface HomeItemFields {
  title: string
  note: string
  actors: string
  intro: string
  /** 自定义图片：http(s) 或 cine-img://home/<文件名>，空串表示用视频封面 */
  pic: string
  crop: HomeCrop
  hidden: boolean
}

/** 条目可改字段的补丁，未传的字段保持原样 */
export type HomeItemPatch = Partial<HomeItemFields>

export interface HomeSectionPatch {
  visible?: boolean
  title?: string
  rule?: HomeRule
  topN?: number
}

/** 搜索页底部推荐只有规则和条数可改 */
export interface HomeSearchPatch {
  rule?: HomeRule
  topN?: number
}

/** 首页条目 + 视频库解析结果 */
export interface HomeItemView {
  videoId: number
  title: string
  note: string
  actors: string
  intro: string
  pic: string
  /** 当前 pic 加载失败时可依次尝试的其它来源封面 */
  picCandidates: string[]
  crop: HomeCrop
  /** 是否自定义了图片（决定要不要按 crop 裁剪） */
  customPic: boolean
  hidden: boolean
  /** 是否由配置指定；false 表示 latest 自动带出来的 */
  pinned: boolean
  /** 视频在「视频」页被隐藏，展示端不出现 */
  videoHidden: boolean
  /** 视频已不在缓存库里 */
  missing: boolean
  videoName: string
  videoPic: string
  videoNote: string
  videoActors: string
  videoIntro: string
  latestTime: string
  vodClass: string
  /** 已收藏（卡片右上角心形） */
  favorited: boolean
}

export interface HomeSectionView {
  categoryId: string
  /** 分类原名 */
  name: string
  /** 首页显示名 */
  title: string
  visible: boolean
  categoryVisible: boolean
  rule: HomeRule
  topN: number
  /** 「自定义」列表是否被编辑过：编辑过之后切回自定义不再用 TOP 覆盖 */
  customized: boolean
  /** latest：分类里的视频总数；manual：推荐条数；display 口径不统计，恒为 0 */
  total: number
  items: HomeItemView[]
  /** latest 规则下被移除的视频，可以恢复 */
  removedItems: HomeItemView[]
}

/** 搜索页初始状态底部的推荐：结构跟分类推荐一样，只是没有分类字段 */
export interface HomeSearchView {
  rule: HomeRule
  topN: number
  customized: boolean
  /** latest：片库里展示中的视频总数；manual：推荐条数 */
  total: number
  items: HomeItemView[]
  /** latest 规则下被移除的视频，可以恢复 */
  removedItems: HomeItemView[]
}

/**
 * feed 口径：display = 推荐页只要渲染需要的东西（不算每条轨道的总数、不含隐藏轨道、
 * 不带搜索推荐位）；console = 控制台「推荐」页，总数与隐藏轨道都要。
 */
export type HomeFeedView = 'display' | 'console'

export interface HomeFeed {
  posters: HomeItemView[]
  sections: HomeSectionView[]
  /** 搜索页底部推荐位：只有 console 口径会带，推荐页不显示 */
  search?: HomeSearchView
}

export interface HomeFeedResult {
  ok: boolean
  error?: string
  feed?: HomeFeed
}

export interface HomeSearchResult {
  ok: boolean
  error?: string
  search?: HomeSearchView
}

export interface HomeActionResult {
  ok: boolean
  /** NOT_FOUND / DUPLICATE / INVALID_INPUT / FULL / CACHE_UNAVAILABLE */
  error?: string
}

export interface HomeImageResult {
  ok: boolean
  canceled?: boolean
  error?: string
  /** cine-img://home/<文件名> */
  url?: string
}

/** 局域网服务可以绑定的一个网卡地址 */
export interface LanAddress {
  /** 网卡名称，如「WLAN」「以太网」；回环地址叫「本机」 */
  name: string
  address: string
  /** 回环地址只能本机访问，手机扫码扫不到 */
  loopback: boolean
}

/**
 * 局域网影院服务状态：控制台据此渲染开关、二维码与地址列表。
 * 服务没启动时 host / port 是上次保存的配置，urls 是「启动后可用」的预览。
 */
export interface LanServiceState {
  running: boolean
  /** `0.0.0.0` 表示监听全部网卡 */
  host: string
  port: number
  /** 浏览器可访问的地址（第一项用于二维码） */
  urls: string[]
  addresses: LanAddress[]
  /** 最近一次启动失败的原因码，成功启动后清空 */
  error?: string
  /** ISO 8601；服务没启动时为空串 */
  startedAt: string
  /** 是否要求输 PIN 才能访问（D-01） */
  authEnabled: boolean
  /** 已经设过 PIN：关掉开关时 PIN 仍然留着 */
  hasPin: boolean
}

export type LanStartError =
  | 'INVALID_HOST'
  | 'INVALID_PORT'
  | 'PORT_IN_USE'
  | 'ADDRESS_UNAVAILABLE'
  | 'PERMISSION'
  | 'START_FAILED'

export interface LanStartResult {
  ok: boolean
  error?: LanStartError
  state: LanServiceState
}

/** 访问保护：只改开关 / 设新 PIN / 重置 */
export interface LanSetAuthInput {
  enabled?: boolean
  /** 新的 4–6 位数字 PIN；不传就只改开关 */
  pin?: string
  /** 清空 PIN 并关掉鉴权（忘记 PIN 时的重置入口） */
  clearPin?: boolean
}

export interface LanSetAuthResult {
  ok: boolean
  /** INVALID_PIN：不是 4–6 位数字；PIN_REQUIRED：没设过 PIN 就想打开开关 */
  error?: 'INVALID_PIN' | 'PIN_REQUIRED'
  state: LanServiceState
}

/** 局域网里发现的一台可投屏设备 */
export interface CastDevice {
  id: string
  name: string
  /** 副标题：设备描述里的 modelDescription（厂商自报的型号 / 产品名） */
  modelDescription: string
  /** modelDescription 为空时副标题退回 IP:端口，同一台机器开多个渲染器时靠端口区分 */
  host: string
  /** 设备描述的端口；没写端口时为 0 */
  port: number
}

export type CastStatus = 'idle' | 'starting' | 'playing' | 'paused' | 'error'

/** 当前投屏会话：播放页据此画设备名、状态卡和暂停 / 继续 / 停止 */
export interface CastState {
  active: boolean
  status: CastStatus
  deviceId?: string
  deviceName?: string
  /** hls：在线集经本机代理；cache：本机缓存包 */
  mode?: 'hls' | 'cache'
  title?: string
  episodeName?: string
  /** 电视上报的播放位置（秒），未知为 0 */
  position: number
  /** 电视上报的时长（秒），未知为 0 */
  duration: number
  /** 失败原因（中文） */
  error?: string
}

export type CastStartInput =
  | {
      deviceId: string
      kind: 'remote'
      videoId: number
      /** 当前播放的 m3u8 地址，主进程会按 videoId 再校验一次 */
      url: string
      /** 本地当前进度（秒）：投屏开始后电视从相近位置续播 */
      position?: number
      title?: string
      episodeName?: string
    }
  | {
      deviceId: string
      kind: 'cache'
      /** 下载中心里已完成的 hls 记录 id */
      recordId: string
      /** 本地当前进度（秒） */
      position?: number
      title?: string
      episodeName?: string
    }

export interface CastDeviceListResult {
  ok: boolean
  devices: CastDevice[]
  error?: string
}

export interface CastStartResult {
  ok: boolean
  error?: string
  /** 失败时的中文说明 */
  message?: string
  state: CastState
}

export type UpdaterState =
  'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'

export interface UpdaterProgress {
  percent: number
  bytesPerSecond: number
  transferred: number
  total: number
}

export interface UpdaterStatus {
  state: UpdaterState
  version?: string
  releaseNotes?: string
  progress?: UpdaterProgress
  error?: string
}

/** 下载任务状态：等待 / 下载中 / 暂停 / 完成 / 失败 / 取消 */
export type DownloadStatus = 'waiting' | 'downloading' | 'paused' | 'done' | 'failed' | 'canceled'

/** 记录类型：单个文件 / 本地 HLS 缓存包 */
export type DownloadKind = 'file' | 'hls'

/** 缓存包导出 MP4 的状态 */
export type DownloadMp4Status = 'idle' | 'queued' | 'converting' | 'done' | 'failed'

export interface DownloadRecord {
  id: string
  /** 来源视频 id；纯直链下载时没有 */
  videoId?: number
  /** 记录类型；老记录按 file 处理 */
  kind: DownloadKind
  title: string
  /** 集名 / 版本名，单集下载为空串 */
  episodeName: string
  /** 文件名 / 缓存包名 */
  fileName: string
  /** 保存的绝对路径；hls 记录是包里的 index.m3u8 */
  path: string
  /** hls 缓存包目录；file 记录为空串 */
  packageDir: string
  /** 来源视频 id（VideoDetailSource.id），播放页按它定位当前集 */
  sourceId?: number
  /** 来源站显示名 */
  sourceName: string
  /** 来源里的线路下标（playLines 原始下标） */
  lineIndex?: number
  /** 线路里的集数下标（episodes 原始下标） */
  episodeIndex?: number
  /** 入队时解析出的 m3u8 地址，重试用 */
  url: string
  status: DownloadStatus
  /** 0–100 */
  progress: number
  receivedBytes: number
  /** 当前下载速度（字节 / 秒，仅下载中有值） */
  speed: number
  totalBytes: number
  /** 失败原因 */
  error: string
  /** ISO 8601 */
  createdAt: string
  updatedAt: string
  /** 完成时间，未完成时为空串 */
  completedAt: string
  /** 导出 MP4 的绝对路径；没导出过为空串 */
  mp4Path: string
  /** 导出 MP4 的字节数 */
  mp4Size: number
  mp4Status: DownloadMp4Status
  /** MP4 导出进度 0–100 */
  mp4Progress: number
  /** 导出失败原因 */
  mp4Error: string
  /** 导出提示（如 HEVC 兼容性提醒） */
  mp4Note: string
  /** 导出完成时间 */
  mp4UpdatedAt: string
}

/** 列表里的记录：多带磁盘上的真实状态（文件可能被手动删掉 / 挪走） */
export interface DownloadRecordView extends DownloadRecord {
  exists: boolean
  /** 磁盘上的实际大小；文件不在时为 0 */
  size: number
  /** 导出的 MP4 是否还在原路径 */
  mp4Exists: boolean
  /** 边下边看（F-06）：正在下载且已经写出 partial playlist，可以现在就播 */
  live: boolean
}

/** 播放页缓存当前集 / 多选批量：只传下标，地址由主进程解析 */
export interface DownloadCacheInput {
  videoId: number
  sourceId: number
  lineIndex: number
  /** 原始 episodes 下标，可多集；主进程去重后入队 */
  episodeIndexes: number[]
}

export interface DownloadCacheResult {
  ok: boolean
  /** INVALID_INPUT / CACHE_UNAVAILABLE / NOT_FOUND / NO_EPISODE / NOT_M3U8 / NOT_WRITABLE */
  error?: string
  /** 本次新建的记录数 */
  queued?: number
  /** 已缓存 / 缓存中而跳过的集数 */
  existing?: number
  /** 失败 / 缺失后重新入队的集数 */
  restarted?: number
}

/** 播放页的集缓存状态 */
export interface DownloadCachedEpisode {
  recordId: string
  sourceId: number
  lineIndex: number
  episodeIndex: number
  status: DownloadStatus
  progress: number
  /** 当前下载速度（字节 / 秒） */
  speed: number
  /** 边下边看（F-06）：下载中且已经有可播的 partial playlist */
  live: boolean
}

export interface DownloadCachedEpisodesResult {
  ok: boolean
  items: DownloadCachedEpisode[]
}

/** 本机缓存地址的两种形态：正式 playlist（已下完）/ 边下边看（下载中的 partial） */
export type DownloadPlaybackMode = 'done' | 'live'

export interface DownloadPlaybackResult {
  ok: boolean
  /** 本机 http://127.0.0.1 …/index.m3u8 或 …/index.partial.m3u8 */
  url?: string
  /** 这次返回的是正式 playlist 还是边下边看的 partial（调用方据此决定要不要等下载完再切） */
  mode?: DownloadPlaybackMode
  /** NOT_FOUND / NOT_READY / FILE_MISSING / SERVICE_FAILED */
  error?: string
}

export interface DownloadRetryResult {
  ok: boolean
  /** NOT_FOUND / NOT_RETRYABLE / NO_URL */
  error?: string
}

/** 把缓存导出成 MP4 的入队结果 */
export interface DownloadExportResult {
  ok: boolean
  /** 本次新入队的集数 */
  queued: number
  /** 已导出 / 已在队列中的集数 */
  existing: number
  /** 缓存未完成 / 文件缺失而跳过的集数 */
  skipped: number
}

export interface DownloadRemoveResult {
  records: DownloadRecordView[]
  /** 真的从磁盘删掉的文件 / 缓存包数 */
  deletedFiles: number
  /** 想删但没删的文件数（不在下载目录 / 删除失败） */
  keptFiles: number
}

export interface DownloadPathResult {
  ok: boolean
  /** INVALID_PATH：不是绝对路径；NOT_WRITABLE：目录建不出来 */
  error?: 'INVALID_PATH' | 'NOT_WRITABLE'
  settings: AppSettings
}

/** 下载自动清理的设置补丁（F-03）：只覆盖传进来的字段 */
export interface DownloadCleanupPatch {
  enabled?: boolean
  /** 保留天数，0 = 不限 */
  maxAgeDays?: number
  /** 总容量上限（字节），0 = 不限 */
  maxBytes?: number
}

export type DownloadCleanupReason = 'startup' | 'download' | 'settings' | 'manual'

/** 一轮自动清理的结果（`downloads:cleanup:run` / `downloads:cleanup` 事件） */
export interface DownloadCleanupResult {
  ranAt: string
  reason: DownloadCleanupReason
  /** 真的删掉的记录数 */
  removed: number
  /** 释放的字节数 */
  freedBytes: number
  /** 因为正在播放而跳过的记录数 */
  skippedPlaying: number
  /** 开关关闭或上一轮还没跑完，这一轮没做事 */
  skipped?: boolean
}

export interface DownloadCleanupStatus {
  enabled: boolean
  running: boolean
  last: DownloadCleanupResult | null
}

/** 详情缓存自动清理的设置补丁（E-08）：只覆盖传进来的字段 */
export interface DetailCleanupPatch {
  enabled?: boolean
  /** 总容量上限（字节），0 = 不限 */
  maxBytes?: number
  /** 保留天数，0 = 不限 */
  maxAgeDays?: number
}

export type DetailCleanupReason = 'startup' | 'daily' | 'settings' | 'manual'

/** 一轮详情缓存清理的结果（`videos:detail:cleanup:run` / `videos:detail:cleanup` 事件） */
export interface DetailCleanupResult {
  ranAt: string
  reason: DetailCleanupReason
  /** 处理掉的详情文件数 */
  removed: number
  /** 真正释放的字节数 */
  freedBytes: number
  /** 因为正在播放 / 最近播放过而跳过的详情数 */
  skippedProtected: number
  /** 开关关闭或上一轮还没跑完，这一轮没做事 */
  skipped?: boolean
}

export interface DetailCleanupStatus {
  enabled: boolean
  running: boolean
  last: DetailCleanupResult | null
}

/** 下载目录的占用与所在磁盘的容量（`downloads:usage`） */
export interface DownloadUsage {
  /** 实际扫描的目录 */
  path: string
  /** 目录里的文件数（递归） */
  files: number
  /** 目录里所有文件的总字节数 */
  size: number
  /** 所在磁盘总容量；读不到时为 0 */
  total: number
  /** 所在磁盘剩余可用空间；读不到时为 0 */
  free: number
}

/** 播放页进度上报的载荷（A-02） */
export interface WatchProgressInput {
  videoId: number
  sourceId: number
  lineIndex: number
  episodeIndex: number
  episodeName?: string
  position: number
  duration: number
  /** 播放载荷的 token：主进程丢弃过期会话的上报 */
  token?: number
  /** 用户点了「从头播放」：即使位置很小也按重置写入 */
  reset?: boolean
  /** 播放页判定这一集已经播完 */
  finished?: boolean
}

export interface WatchProgressRow {
  videoKey: string
  videoId: number
  sourceId: number
  lineIndex: number
  episodeIndex: number
  episodeName: string
  position: number
  duration: number
  finished: boolean
  updatedAt: string
}

export interface WatchSaveResult {
  ok: boolean
  /** INVALID_INPUT / VIDEO_MISSING / STALE */
  error?: string
  row?: WatchProgressRow
}

export interface WatchClearInput {
  videoKey?: string
  videoId?: number
  all?: boolean
}

/** 首页「继续观看」/ 历史记录页的一条：每个视频只留最近一集 */
export interface WatchRecentEntry {
  videoKey: string
  videoId: number
  name: string
  pic: string
  picCandidates: string[]
  note: string
  /** 一行简介（历史记录页只显示一行） */
  intro: string
  /** 缓存里的在线分类名（如「动漫」） */
  categoryName: string
  /** 采集到的类型（如「国产动漫」） */
  vodClass: string
  /** 最后更新时间（如「2026-11-28」） */
  latestTime: string
  sourceId: number
  lineIndex: number
  episodeIndex: number
  episodeName: string
  position: number
  duration: number
  /** 0–100 */
  percent: number
  /** 这一集有没有播完（历史记录页显示「已看完」） */
  finished: boolean
  updatedAt: string
}

export interface WatchRecentResult {
  ok: boolean
  items: WatchRecentEntry[]
}

export interface WatchHistoryResult {
  ok: boolean
  items: WatchRecentEntry[]
  /** 历史里一共涉及多少部片（按视频去重） */
  total: number
}

export interface WatchForVideoResult {
  ok: boolean
  items: WatchProgressRow[]
}

export interface WatchLatestResult {
  ok: boolean
  error?: string
  item?: WatchProgressRow | null
}

export interface FavoriteRow {
  videoKey: string
  videoId: number
  name: string
  createdAt: string
  seenEpisodeCount: number
  seenSourceCount: number
  hasUpdate: boolean
  lastUpdateAt: string
}

/** 收藏页的一条：视频失效时没有 item，仍用 name 快照显示占位 */
export interface FavoriteEntry extends FavoriteRow {
  /** 当前详情里的集数（「更新至 N 集」角标） */
  episodeCount: number
  /** 有没看完的观看进度（卡片按钮显示「继续观看」） */
  hasProgress: boolean
  item?: VideoListItem
}

export interface FavoriteListResult {
  ok: boolean
  items: FavoriteEntry[]
}

/** 单部片的收藏状态（播放窗标题栏） */
export interface FavoriteGetResult {
  ok: boolean
  favorited: boolean
}

export interface FavoriteToggleResult {
  ok: boolean
  favorited: boolean
  error?: string
  row?: FavoriteRow
}

/** 渲染层报给主进程的一条错误（E-07）：window.onerror / unhandledrejection / ErrorBoundary */
export interface RendererErrorInput {
  message: string
  stack?: string
  /** 来源：`window.onerror` / `unhandledrejection` / `ErrorBoundary`，外加当前页面 */
  source?: string
}

export interface DiagnosticsExportResult {
  ok: boolean
  /** 用户在保存框里点了取消 */
  canceled?: boolean
  /** 落盘的 zip 路径 */
  path?: string
  /** 包大小（字节） */
  bytes?: number
  /** WRITE_FAILED：写文件失败 */
  error?: string
}

/* ── 迁移通道的校验 schema：每个通道固定只收「一个对象」 ── */

/** 站点 / 分类 / 记录 id：主进程生成的是 32 位十六进制，这里留足余量 */
const ipcIdSchema = z.string().trim().min(1).max(64)

const siteInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  display: z.string().trim().max(60).optional(),
  address: z.string().trim().min(1).max(2048),
  format: z.enum(['xml', 'json']).optional(),
  remark: z.string().trim().max(200).optional(),
  onlineSearch: z.boolean().optional(),
  disabled: z.boolean().optional(),
  adult: z.boolean().optional()
})

const categoryInputSchema = z.object({
  name: z.string().trim().min(1).max(40),
  parentId: ipcIdSchema.nullable().optional(),
  adult: z.boolean().optional()
})

const bindingTargetSchema = z.object({
  siteId: ipcIdSchema,
  siteCategoryId: ipcIdSchema
})

const networkSettingsSchema = z.object({
  mode: z.enum(['off', 'system', 'custom']),
  type: z.enum(['http', 'socks5']),
  host: z.string().trim().max(253),
  port: z.number().int().min(0).max(65535),
  authEnabled: z.boolean(),
  username: z.string().trim().max(253),
  password: z.string().max(1024),
  testUrl: z.string().trim().max(2048)
})

const downloadCleanupPatchSchema = z.object({
  enabled: z.boolean().optional(),
  maxAgeDays: z.number().int().min(0).max(3650).optional(),
  maxBytes: z
    .number()
    .int()
    .min(0)
    .max(10 * 1024 ** 4)
    .optional()
})

const detailCleanupPatchSchema = z.object({
  enabled: z.boolean().optional(),
  maxBytes: z
    .number()
    .int()
    .min(0)
    .max(100 * 1024 ** 3)
    .optional(),
  maxAgeDays: z.number().int().min(0).max(3650).optional()
})

const videoUpdateSchema = z.object({
  note: z.string().trim().max(200).optional(),
  intro: z.string().trim().max(4000).optional(),
  vodActor: z.string().trim().max(200).optional(),
  vodClass: z.string().trim().max(500).optional(),
  pic: z.string().trim().max(2000).optional(),
  picSiteId: z.string().trim().max(64).optional(),
  hidden: z.boolean().optional(),
  adult: z.boolean().optional()
})

const watchProgressSchema = z.object({
  videoId: z.number().int().positive(),
  sourceId: z.number().int().min(0),
  lineIndex: z.number().int().min(0),
  episodeIndex: z.number().int().min(0),
  episodeName: z.string().max(200).optional(),
  position: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
  duration: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
  token: z.number().int().positive().optional(),
  reset: z.boolean().optional(),
  finished: z.boolean().optional()
})

/**
 * 迁移通道的入参 schema。键就是真实的 IPC 通道名，值只描述「一个对象参数」：
 * 多参数通道（如 sites:update）在这里包成 `{ id, input }`，主进程 wrapper 负责解出来。
 */
export const ipcSchemas = {
  'sites:add': siteInputSchema,
  'sites:update': z.object({ id: ipcIdSchema, input: siteInputSchema }),
  'sites:remove': z.object({ id: ipcIdSchema }),

  'categories:create': categoryInputSchema,
  'categories:update': z.object({ id: ipcIdSchema, input: categoryInputSchema }),
  'categories:remove': z.object({ id: ipcIdSchema }),
  'categories:move': z.object({
    id: ipcIdSchema,
    targetId: ipcIdSchema.nullable(),
    placement: z.enum(['before', 'inside', 'after'])
  }),
  'categories:setVisible': z.object({ id: ipcIdSchema, visible: z.boolean() }),
  'categories:setAdult': z.object({ id: ipcIdSchema, adult: z.boolean() }),

  'bindings:bind': z.object({
    items: z.array(bindingTargetSchema).min(1).max(2000),
    categoryId: ipcIdSchema
  }),
  'bindings:unbind': z.object({
    items: z.array(bindingTargetSchema).min(1).max(2000)
  }),

  'settings:setAllowAdult': z.object({ value: z.boolean() }),
  'settings:setNetwork': networkSettingsSchema,
  'settings:setDownloadNightOnly': z.object({ value: z.boolean() }),
  'settings:setDownloadCleanup': downloadCleanupPatchSchema,
  'settings:setCacheLimits': detailCleanupPatchSchema,

  'downloads:cache': z.object({
    videoId: z.number().int().positive(),
    sourceId: z.number().int().positive(),
    lineIndex: z.number().int().min(0),
    episodeIndexes: z.array(z.number().int().min(0)).min(1).max(10000)
  }),
  'downloads:remove': z.object({
    ids: z.array(z.string().trim().min(1).max(128)).max(10000),
    deleteFiles: z.boolean().optional()
  }),
  'downloads:setPath': z.object({ path: z.string().trim().min(1).max(4096) }),
  'downloads:pause': z.object({ id: z.string().trim().min(1).max(128) }),
  'downloads:resume': z.object({ id: z.string().trim().min(1).max(128) }),

  'videos:update': z.object({
    videoId: z.number().int().positive(),
    patch: videoUpdateSchema
  }),

  'watch:progress': watchProgressSchema,

  'favorites:toggle': z.object({ videoId: z.number().int().positive() }),

  'backup:restore': z
    .object({
      id: z.string().trim().min(1).max(256).optional(),
      path: z.string().trim().min(1).max(4096).optional()
    })
    .refine((value) => value.id !== undefined || value.path !== undefined, {
      message: 'id 与 path 至少传一个'
    }),

  'player:open': z.object({
    videoId: z.number().int().positive(),
    sourceId: z.number().int().positive().optional(),
    lineIndex: z.number().int().min(0).optional(),
    episodeIndex: z.number().int().min(0).optional(),
    title: z.string().max(500).optional(),
    episodeName: z.string().max(500).optional(),
    startTime: z.number().min(0).max(Number.MAX_SAFE_INTEGER).optional()
  })
} satisfies Record<string, z.ZodType>

/** 通道 → 已校验入参：preload 的 invoke() 与主进程 wrapper 都用这一份 */
export type IpcInputs = {
  [K in keyof typeof ipcSchemas]: z.infer<(typeof ipcSchemas)[K]>
}

/* ── 迁移通道的返回类型：能复用的结果类型就不再另造一份 ── */

export interface DownloadControlResult {
  ok: boolean
  error?: string
}

export type IpcOutputs = {
  'sites:add': AddSiteResult
  'sites:update': UpdateSiteResult
  'sites:remove': RemoveSiteResult

  'categories:create': VideoCategoryResult
  'categories:update': VideoCategoryResult
  'categories:remove': VideoCategoryResult
  'categories:move': VideoCategoryResult
  'categories:setVisible': VideoCategoryResult
  'categories:setAdult': VideoCategoryResult

  'bindings:bind': BindingResult
  'bindings:unbind': BindingResult

  'settings:setAllowAdult': AppSettings
  'settings:setNetwork': SetNetworkResult
  'settings:setDownloadNightOnly': AppSettings
  'settings:setDownloadCleanup': AppSettings
  'settings:setCacheLimits': AppSettings

  'downloads:cache': DownloadCacheResult
  'downloads:remove': DownloadRemoveResult
  'downloads:setPath': DownloadPathResult
  'downloads:pause': DownloadControlResult
  'downloads:resume': DownloadControlResult

  'videos:update': VideoUpdateResult

  'watch:progress': WatchSaveResult

  'favorites:toggle': FavoriteToggleResult

  'backup:restore': BackupRestoreResult

  'player:open': PlayerOpenResult
}

/* ── 每个通道的入参 / 出参别名：给 api.d.ts 与 preload 引用 ── */

export type SiteAddInput = IpcInputs['sites:add']
export type SiteUpdateInput = IpcInputs['sites:update']
export type SiteRemoveInput = IpcInputs['sites:remove']

export type CategoryCreateInput = IpcInputs['categories:create']
export type CategoryUpdateInput = IpcInputs['categories:update']
export type CategoryRemoveInput = IpcInputs['categories:remove']
export type CategoryMoveInput = IpcInputs['categories:move']
export type CategorySetVisibleInput = IpcInputs['categories:setVisible']
export type CategorySetAdultInput = IpcInputs['categories:setAdult']

export type BindingsBindInput = IpcInputs['bindings:bind']
export type BindingsUnbindInput = IpcInputs['bindings:unbind']

export type SettingsSetAllowAdultInput = IpcInputs['settings:setAllowAdult']
export type SettingsSetNetworkInput = IpcInputs['settings:setNetwork']
export type SettingsSetDownloadNightOnlyInput = IpcInputs['settings:setDownloadNightOnly']
export type SettingsSetDownloadCleanupInput = IpcInputs['settings:setDownloadCleanup']
export type SettingsSetCacheLimitsInput = IpcInputs['settings:setCacheLimits']

export type DownloadsCacheInput = IpcInputs['downloads:cache']
export type DownloadsRemoveInput = IpcInputs['downloads:remove']
export type DownloadsSetPathInput = IpcInputs['downloads:setPath']
export type DownloadsPauseInput = IpcInputs['downloads:pause']
export type DownloadsResumeInput = IpcInputs['downloads:resume']

export type VideosUpdateInput = IpcInputs['videos:update']

export type FavoritesToggleInput = IpcInputs['favorites:toggle']

export type BackupRestoreInput = IpcInputs['backup:restore']

export type SiteAddOutput = IpcOutputs['sites:add']
export type SiteUpdateOutput = IpcOutputs['sites:update']
export type SiteRemoveOutput = IpcOutputs['sites:remove']

export type CategoryCreateOutput = IpcOutputs['categories:create']
export type CategoryUpdateOutput = IpcOutputs['categories:update']
export type CategoryRemoveOutput = IpcOutputs['categories:remove']
export type CategoryMoveOutput = IpcOutputs['categories:move']
export type CategorySetVisibleOutput = IpcOutputs['categories:setVisible']
export type CategorySetAdultOutput = IpcOutputs['categories:setAdult']

export type BindingsBindOutput = IpcOutputs['bindings:bind']
export type BindingsUnbindOutput = IpcOutputs['bindings:unbind']

export type SettingsSetAllowAdultOutput = IpcOutputs['settings:setAllowAdult']
export type SettingsSetNetworkOutput = IpcOutputs['settings:setNetwork']
export type SettingsSetDownloadNightOnlyOutput = IpcOutputs['settings:setDownloadNightOnly']
export type SettingsSetDownloadCleanupOutput = IpcOutputs['settings:setDownloadCleanup']
export type SettingsSetCacheLimitsOutput = IpcOutputs['settings:setCacheLimits']

export type DownloadsCacheOutput = IpcOutputs['downloads:cache']
export type DownloadsRemoveOutput = IpcOutputs['downloads:remove']
export type DownloadsSetPathOutput = IpcOutputs['downloads:setPath']
export type DownloadsPauseOutput = IpcOutputs['downloads:pause']
export type DownloadsResumeOutput = IpcOutputs['downloads:resume']

export type VideosUpdateOutput = IpcOutputs['videos:update']

export type WatchProgressOutput = IpcOutputs['watch:progress']

export type FavoritesToggleOutput = IpcOutputs['favorites:toggle']

export type BackupRestoreOutput = IpcOutputs['backup:restore']

export type PlayerOpenOutput = IpcOutputs['player:open']
