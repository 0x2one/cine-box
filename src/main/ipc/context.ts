import type { createCacheManager } from '../app-cache'
import type { AppLogger } from '../app-logger'
import type { AppSettingsStore } from '../app-settings'
import type { AppWindowManager } from '../app-window'
import type { createBackupStore } from '../backup-store'
import type { createBindingStore } from '../binding-store'
import type { createCastService } from '../cast/cast-service'
import type { createCategoryStore } from '../category-store'
import type { createCollectLogStore } from '../collect-log-store'
import type { createCollectScheduleStore } from '../collect-schedule-store'
import type { createCollectScheduler } from '../collect-scheduler'
import type { createDetailCleanup } from '../detail-cleanup'
import type { createDownloadCleanup } from '../download-cleanup'
import type { createDownloadEngine } from '../download-engine'
import type { createDownloadHlsServer } from '../download-hls-server'
import type { createDownloadStore } from '../download-store'
import type { createDownloadTaskbar } from '../download-taskbar'
import type { createFavoriteStore } from '../favorite-store'
import type { HomeFeed } from '../home-types'
import type { createHomeStore } from '../home-store'
import type { createLanCache } from '../lan/lan-cache'
import type { createLanService } from '../lan/lan-service'
import type { createMcpServer } from '../mcp/mcp-server'
import type { createMp4Export } from '../mp4-export'
import type { createNetworkManager } from '../network/network-manager'
import type { createNotificationService } from '../notifications'
import type { createPipWindowManager } from '../pip-window'
import type { createPlayerWindowManager } from '../player-window'
import type { createSiteStore, SiteCategoryInput } from '../site-store'
import type { createStreamProxy } from '../stream-proxy'
import type { createUpdater } from '../updater'
import type { PicStatsScan, createVideoCacheStore } from '../video-cache-store'
import type { createVideoCollector } from '../video-collector'
import type { createVideoDetailCache } from '../video-detail-cache'
import type { createWatchStore } from '../watch-store'
import type { IpcRegistry } from './registry'

/** 主进程常用的数据目录：都在 userData/Data 下面，统一从这里取 */
export interface IpcPaths {
  dataDir: string
  databaseFile: string
  videoCacheFile: string
  videoRoot: string
  logDirectory: string
}

/**
 * 需要在多个域之间共享的可变状态。
 *
 * 这些值原来都是 index.ts 的模块级 let，被各个 handler / 回调直接读写；
 * 拆模块后统一挂在 context 上，读写的时机与原来完全一致。
 */
export interface IpcState {
  /** 缓存库初始化失败时不影响应用启动，视频相关 IPC 返回 CACHE_UNAVAILABLE */
  videoCacheReady: boolean
  /** 「关闭 18+」是否生效：为 true 时标记过的站点 / 分类 / 视频在展示端一律不可见 */
  adultHidden: boolean
  /** 「重新获取」的抓取结果，等用户选择增量 / 全量后再写库，保证确认内容与实际写入一致 */
  pendingCategoryRefresh: Map<string, { categories: SiteCategoryInput[]; at: number }>
  /** 推荐页 feed 的缓存（只缓存展示端口径那一份） */
  displayFeed: { at: number; feed: HomeFeed } | null
  /** 封面统计的缓存：按来源缓存 30s，样张池跟着缓存一起留着 */
  picStatsCache: { key: string; at: number; scan: PicStatsScan } | null
}

/**
 * 各 IPC 域共享的运行时上下文：store、服务、窗口、设置与共享状态。
 * 全部通过构造时注入，模块之间不直接 import index.ts / services.ts，避免循环依赖。
 */
export interface IpcContext {
  logger: AppLogger
  /** 进程启动时间（诊断包用） */
  startedAt: string
  paths: IpcPaths
  state: IpcState
  appWindow: AppWindowManager
  registry: IpcRegistry
  appSettingsStore: AppSettingsStore
  networkManager: ReturnType<typeof createNetworkManager>
  siteStore: ReturnType<typeof createSiteStore>
  categoryStore: ReturnType<typeof createCategoryStore>
  bindingStore: ReturnType<typeof createBindingStore>
  backupStore: ReturnType<typeof createBackupStore>
  notifications: ReturnType<typeof createNotificationService>
  videoStore: ReturnType<typeof createVideoCacheStore>
  watchStore: ReturnType<typeof createWatchStore>
  favoriteStore: ReturnType<typeof createFavoriteStore>
  scheduleStore: ReturnType<typeof createCollectScheduleStore>
  collectLogs: ReturnType<typeof createCollectLogStore>
  detailCache: ReturnType<typeof createVideoDetailCache>
  collector: ReturnType<typeof createVideoCollector>
  scheduler: ReturnType<typeof createCollectScheduler>
  homeStore: ReturnType<typeof createHomeStore>
  downloadStore: ReturnType<typeof createDownloadStore>
  downloadTaskbar: ReturnType<typeof createDownloadTaskbar>
  downloadEngine: ReturnType<typeof createDownloadEngine>
  mp4Export: ReturnType<typeof createMp4Export>
  downloadHlsServer: ReturnType<typeof createDownloadHlsServer>
  /** 播放窗 / 画中画的本机流代理（E-06）：把远程 m3u8 改写成本机地址，恢复 webSecurity */
  streamProxy: ReturnType<typeof createStreamProxy>
  lanCache: ReturnType<typeof createLanCache>
  downloadCleanup: ReturnType<typeof createDownloadCleanup>
  detailCleanup: ReturnType<typeof createDetailCleanup>
  updater: ReturnType<typeof createUpdater>
  cacheManager: ReturnType<typeof createCacheManager>
  playerWindows: ReturnType<typeof createPlayerWindowManager>
  /** 画中画小窗：`player:streamUrl` 要按 sender 判断是不是播放窗 / 画中画窗 */
  pipWindows: ReturnType<typeof createPipWindowManager>
  mcpServer: ReturnType<typeof createMcpServer>
  lanService: ReturnType<typeof createLanService>
  castService: ReturnType<typeof createCastService> | null
}
