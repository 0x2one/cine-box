import { app, net } from 'electron'
import { join } from 'path'
import icon from '../../resources/icon.png?asset'
import { createAppSettingsStore } from './app-settings'
import { createCacheManager } from './app-cache'
import { createBackupStore } from './backup-store'
import { createBindingStore } from './binding-store'
import { createCategoryStore } from './category-store'
import { createCollectLogStore } from './collect-log-store'
import { createCollectScheduleStore } from './collect-schedule-store'
import { createCollectScheduler } from './collect-scheduler'
import { createDetailCleanup } from './detail-cleanup'
import { createDownloadCleanup, type DownloadCleanupResult } from './download-cleanup'
import { createDownloadEngine } from './download-engine'
import { createDownloadHlsServer } from './download-hls-server'
import { createDownloadStore } from './download-store'
import type { DownloadStatus } from './download-store'
import { createDownloadTaskbar } from './download-taskbar'
import { createFavoriteStore } from './favorite-store'
import { createHomeStore } from './home-store'
import { createPipWindowManager } from './pip-window'
import { createPlayerWindowManager } from './player-window'
import { createLanCache } from './lan/lan-cache'
import { createMcpServer } from './mcp/mcp-server'
import { createMp4Export } from './mp4-export'
import { createNetworkManager } from './network/network-manager'
import { createNotificationService } from './notifications'
import { createSiteStore } from './site-store'
import { createStreamProxy } from './stream-proxy'
import { createUpdater } from './updater'
import { createVideoCacheStore } from './video-cache-store'
import { createVideoCollector } from './video-collector'
import { createVideoDetailCache } from './video-detail-cache'
import { createWatchStore } from './watch-store'
import { createAppWindowManager } from './app-window'
import type { AppLogger } from './app-logger'
import type { IpcContext, IpcState } from './ipc/context'
import { createLanDomain } from './ipc/lan'
import { createIpcRegistry } from './ipc/registry'
import {
  invalidateHomeFeed,
  hasDownloadPlayed,
  PLAYBACK_GUARD_TTL,
  waitSiteCachePurge
} from './ipc/shared'
import { scheduleFavoriteReconcile } from './ipc/watch'

/**
 * 创建主进程的全部 store / 服务 / 窗口管理器，并按原来的顺序接线。
 *
 * 这里只做「建对象 + 注入依赖」，所有业务 handler 在 index.ts 里按域依次注册；
 * 需要跨域共享的可变状态放在 ctx.state，模块之间不 import 本文件。
 */
export function createIpcServices(options: { logger: AppLogger; startedAt: string }): IpcContext {
  const { logger, startedAt } = options
  const dataDir = join(app.getPath('userData'), 'Data')
  const databaseFile = join(dataDir, 'cine-box.db')
  const videoCacheFile = join(dataDir, 'video-cache.db')
  const videoRoot = join(dataDir, 'videos')

  const state: IpcState = {
    videoCacheReady: false,
    adultHidden: false,
    pendingCategoryRefresh: new Map(),
    displayFeed: null,
    picStatsCache: null
  }

  const ctx = { state, logger, startedAt } as IpcContext
  ctx.paths = {
    dataDir,
    databaseFile,
    videoCacheFile,
    videoRoot,
    logDirectory: join(app.getPath('userData'), 'Data', 'Logs')
  }

  ctx.appWindow = createAppWindowManager({
    getSettings: () => ctx.appSettingsStore,
    getDownloadTaskbar: () => ctx.downloadTaskbar,
    getUpdater: () => ctx.updater
  })
  ctx.registry = createIpcRegistry((channel, ...args) =>
    ctx.appWindow.sendToRenderer(channel, ...args)
  )

  ctx.appSettingsStore = createAppSettingsStore()
  // 网络代理：把「设置 › 网络」的配置套到默认会话上，启动时也要先套用再建窗口
  ctx.networkManager = createNetworkManager()
  // 应用数据存 SQLite：userData/Data/cine-box.db，站点与视频分类共用这一个库
  ctx.siteStore = createSiteStore(databaseFile)
  ctx.categoryStore = createCategoryStore(databaseFile)
  ctx.bindingStore = createBindingStore(databaseFile)
  // 备份文件与数据库同目录：userData/Data/Backups
  ctx.backupStore = createBackupStore(databaseFile, app.getVersion())
  // 系统通知（A-08）：下载完成 / 追剧更新 / 采集失败；只在主窗口没有焦点时弹
  ctx.notifications = createNotificationService({
    enabled: () => ctx.appSettingsStore.get().notifications,
    isWindowFocused: () => {
      const mainWindow = ctx.appWindow.getMainWindow()
      return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused())
    },
    showWindow: () => ctx.appWindow.showMainWindow(),
    sendRoute: (route) => ctx.appWindow.sendToRenderer('app:navigate', route)
  })
  // 视频缓存库与详情文件单独存放，可整体清理，不影响站点/分类/计划
  ctx.videoStore = createVideoCacheStore(videoCacheFile, {
    // 采集重算 pic 时读当前配置，改配置立即生效、不用重启
    defaultPicSiteId: () => ctx.appSettingsStore.get().defaultPicSiteId
  })
  // 观看进度与收藏：和站点 / 分类同一个业务库，用 name_key 做稳定键（A-01 / A-06）
  ctx.watchStore = createWatchStore(databaseFile, (videoId) =>
    ctx.videoStore.getVideoIdentity(videoId)
  )
  ctx.favoriteStore = createFavoriteStore(databaseFile, (videoId) => {
    const identity = ctx.videoStore.getVideoIdentity(videoId)
    if (!identity) return null
    const counts = ctx.videoStore.listVideoCounts([videoId])[0]
    return {
      ...identity,
      episodeCount: counts?.episodeCount ?? 0,
      sourceCount: counts?.sourceCount ?? 0
    }
  })
  ctx.scheduleStore = createCollectScheduleStore(databaseFile)
  ctx.collectLogs = createCollectLogStore(
    () => ctx.videoStore.connection(),
    (log) => ctx.appWindow.sendToRenderer('videos:logs:onAppend', log)
  )
  let cacheEpoch = 0
  ctx.detailCache = createVideoDetailCache({
    rootDir: videoRoot,
    store: ctx.videoStore,
    listSites: () => ctx.siteStore.list(),
    epoch: () => cacheEpoch,
    bumpEpoch: () => {
      cacheEpoch += 1
    },
    // 详情写完后回填集数（A-07），并静默对一次收藏的更新角标
    onDetailWritten: () => scheduleFavoriteReconcile(ctx, false)
  })
  ctx.collector = createVideoCollector({
    store: ctx.videoStore,
    details: ctx.detailCache,
    logs: ctx.collectLogs,
    listSites: () => ctx.siteStore.list(),
    // 站点缓存正在后台清理时，采集要等它删完再入队
    waitForSite: (siteId) => waitSiteCachePurge(ctx, siteId),
    // 每次填槽都读一次设置：进度页调完并发立刻生效，不用重启
    getConcurrency: () => ctx.appSettingsStore.get().collectConcurrency,
    emitProgress: (progress) => {
      // 采集每落一页都会推一次进度：新片进来推荐页的轨道就该变，缓存作废
      invalidateHomeFeed(ctx)
      ctx.appWindow.sendToRenderer('videos:collect:progress', progress)
      // 采集失败在别的窗口也能知道；同一任务只报一次（status 从别处变成 error）
      if (progress.status === 'error') {
        const site = ctx.siteStore.list().find((item) => item.id === progress.siteId)
        ctx.notifications.notify({
          title: '采集失败',
          body: `${site?.display || site?.name || '站点'}：${progress.error || '采集任务出错'}`,
          route: 'console'
        })
      }
      // 一次采集跑完：对一遍收藏的更新角标，只发一条聚合通知（A-07）
      if (progress.status === 'done') scheduleFavoriteReconcile(ctx, true)
    }
  })
  ctx.scheduler = createCollectScheduler({
    schedules: ctx.scheduleStore,
    collector: ctx.collector,
    logs: ctx.collectLogs,
    // 禁用的站点不跑定时采集：照常推进 next_run_at，只补一条日志
    isSiteDisabled: (siteId) =>
      ctx.siteStore.list().some((site) => site.id === siteId && site.disabled),
    // 启动时继续上次被退出打断的采集（只对开了「启动后继续」的计划生效）
    interruptedTasks: (siteId) =>
      state.videoCacheReady ? ctx.videoStore.listInterruptedProgress(siteId) : []
  })
  // 首页配置（海报叠层 + 分类推荐）与自定义图片：userData/Data/Home
  ctx.homeStore = createHomeStore(join(dataDir, 'Home'))
  // 下载中心的记录固定存 userData/Data/Downloads，媒体文件放在设置里的下载目录
  /** 下载记录上一次的状态：判断「刚变成 done」用 */
  const downloadStatuses = new Map<string, DownloadStatus>()
  ctx.downloadStore = createDownloadStore({
    directory: () => ctx.appSettingsStore.get().downloadPath,
    // 结构变化（增 / 删）才重拉列表；进度走轻量的 downloads:progress，避免整页重排
    onChange: () => {
      ctx.registry.broadcastRenderer('downloads:changed')
      ctx.downloadTaskbar.refresh()
    },
    onProgress: (record) => {
      ctx.registry.broadcastRenderer('downloads:progress', record)
      // 同一条记录在下载阶段会推很多次，只在「变成 done」那一刻通知一次
      const previous = downloadStatuses.get(record.id)
      downloadStatuses.set(record.id, record.status)
      if (record.status === 'done' && previous !== 'done') {
        ctx.notifications.notify({
          title: '缓存完成',
          body: `${record.title}${record.episodeName ? ` · ${record.episodeName}` : ''} 已下载完成`,
          route: 'downloads'
        })
        // 每次缓存完成后安排一次自动清理（防抖 60 秒，连续缓存多集只跑一轮）
        ctx.downloadCleanup.schedule('download')
      }
      // 主窗口最小化后只剩任务栏：把总体进度写进窗口进度条（F-02）
      ctx.downloadTaskbar.refresh()
    }
  })
  /** 任务栏进度：主窗口最小化后也能看到缓存总进度（F-02） */
  ctx.downloadTaskbar = createDownloadTaskbar({
    window: () => ctx.appWindow.getMainWindow(),
    // 只读聚合，不 stat 文件：进度事件一秒好几次
    records: () => ctx.downloadStore.listRaw()
  })
  // 离线缓存队列：并发读「设置 › 下载」，进度事件也广播给已打开的播放窗
  ctx.downloadEngine = createDownloadEngine({
    store: ctx.downloadStore,
    getConcurrency: () => ctx.appSettingsStore.get().downloadConcurrency,
    getSegmentConcurrency: () => ctx.appSettingsStore.get().downloadSegmentConcurrency,
    // 夜间下载（F-04）：窗口外只排队，到点由引擎自己的定时器唤醒
    getNightOnly: () => ctx.appSettingsStore.get().downloadNightOnly,
    // 设置里存的是 KB/s，令牌桶按字节算
    getSpeedLimit: () => ctx.appSettingsStore.get().downloadSpeedLimit * 1024
  })
  // 缓存包导出 MP4：手动触发、串行执行，产物放在下载目录下的「导出」
  ctx.mp4Export = createMp4Export({ store: ctx.downloadStore })
  // 缓存包的本机播放服务：hls.js 走普通 http，避免自定义协议在 CORS 上的版本差异
  ctx.downloadHlsServer = createDownloadHlsServer({
    findRecord: (id) => ctx.downloadStore.find(id)
  })
  // 播放窗 / 画中画的流代理（E-06）：播放时才监听 127.0.0.1 的随机端口。
  // 走 net.fetch 才能沿用「设置 › 网络」里的代理；allowLoopback 只给 tmp/ 的冒烟打开。
  ctx.streamProxy = createStreamProxy({
    fetch: (input, init) => net.fetch(input, init),
    allowLoopback: process.env['CINEBOX_STREAM_PROXY_ALLOW_LOOPBACK'] === '1'
  })
  // 局域网影院「下载中心」：把已完成的缓存包暴露给网页端，只读
  ctx.lanCache = createLanCache(ctx.downloadStore)
  ctx.updater = createUpdater(
    ctx.appWindow.sendToRenderer,
    () => ctx.appSettingsStore.get().autoDownload
  )
  ctx.cacheManager = createCacheManager()
  /** 投屏服务在 lanCache 之后创建；播放窗关闭时要能停掉它，所以先留一个引用 */
  ctx.castService = null
  /** 画中画小窗在播放窗之后创建；播放窗关掉时要跟着收掉，所以也先留一个引用 */
  let pipWindows: ReturnType<typeof createPipWindowManager> | null = null
  // 播放页跑在独立的无边框暗色窗口里，不复用主窗口（IPC 由它自己注册）
  ctx.playerWindows = createPlayerWindowManager({
    preload: join(__dirname, '../preload/index.js'),
    icon,
    // 播放窗关掉就停投、收画中画，不然电视 / 小窗会一直播下去
    onClosed: () => {
      pipWindows?.close({ notify: false })
      void ctx.castService?.stop()
    },
    /** 打开 / 切换播放载荷：记住最近播放的视频，详情缓存自动清理不删它 */
    onOpen: (payload) => markDetailPlayed(payload.videoId),
    /**
     * 「打开视频时自动续播」（设置 › 播放，默认关）：
     * 普通卡片不带 startTime，开启后由这里补上最近一条没看完的进度。
     * 「继续观看」入口自己带 startTime，不经过这里。
     */
    resumeFor: (videoId) => {
      if (!ctx.appSettingsStore.get().autoResume || !state.videoCacheReady) return null
      const identity = ctx.videoStore.getVideoIdentity(videoId)
      if (!identity) return null
      const row = ctx.watchStore.latestFor(identity.nameKey)
      if (!row) return null
      return {
        startTime: row.position,
        sourceId: row.sourceId,
        lineIndex: row.lineIndex,
        episodeIndex: row.episodeIndex,
        episodeName: row.episodeName
      }
    }
  })
  pipWindows = createPipWindowManager({
    preload: join(__dirname, '../preload/index.js'),
    icon,
    // 小窗关掉（点了关闭 / 直接关窗）就把位置交回播放页续播
    onClosed: ({ position }) => ctx.playerWindows.notifyPipClosed(position),
    // 「回到播放器」：把小窗收起后把播放窗拉到前面
    onReturn: () => ctx.playerWindows.focus()
  })
  ctx.pipWindows = pipWindows

  /* ── 下载自动清理（F-03） ── */

  /** 最近播放过的视频 id → 最后播放时间：30 分钟内不删它们的详情缓存 */
  const recentlyPlayedVideos = new Map<number, number>()

  function markDetailPlayed(videoId: number | undefined): void {
    const id = Number(videoId)
    if (!Number.isInteger(id) || id <= 0) return
    const now = Date.now()
    for (const [key, at] of recentlyPlayedVideos) {
      if (now - at > PLAYBACK_GUARD_TTL) recentlyPlayedVideos.delete(key)
    }
    recentlyPlayedVideos.set(id, now)
  }

  /** 通知正文里的体积：GB / MB 两个量级够用，不引第三方格式化 */
  function formatCacheSize(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`
    return `${Math.max(0, Math.round(bytes / 1024))} KB`
  }

  // 启动 5 分钟后与每次缓存完成后按设置删除最旧的已完成缓存；正在播放的记录跳过
  ctx.downloadCleanup = createDownloadCleanup({
    store: ctx.downloadStore,
    cancelMany: (ids) => ctx.downloadEngine.cancelMany(ids),
    getSettings: () => {
      const settings = ctx.appSettingsStore.get()
      return {
        enabled: settings.downloadCleanupEnabled,
        maxAgeDays: settings.downloadCleanupDays,
        maxBytes: settings.downloadCleanupMaxBytes
      }
    },
    isProtected: (id) => {
      if (hasDownloadPlayed(id) || ctx.playerWindows.currentDownloadId() === id) {
        return true
      }
      // 正在导出 MP4 的缓存包也不能删：ffmpeg 还在读它
      const record = ctx.downloadStore.find(id)
      return record?.mp4Status === 'queued' || record?.mp4Status === 'converting'
    },
    onResult: (result: DownloadCleanupResult) => {
      ctx.registry.broadcastRenderer('downloads:cleanup', result)
      // 自动删缓存时告知一声；手动清理由设置页自己提示，不重复弹
      if (result.removed > 0 && result.reason !== 'manual') {
        ctx.notifications.notify({
          title: '缓存已自动清理',
          body: `已清理 ${result.removed} 个旧缓存，释放 ${formatCacheSize(result.freedBytes)}`,
          route: 'downloads'
        })
      }
    }
  })

  // 启动 5 分钟后与每天一次按设置清理详情；正在播放 / 最近播放过的视频跳过
  ctx.detailCleanup = createDetailCleanup({
    list: () =>
      state.videoCacheReady ? ctx.detailCache.listCleanupEntries() : Promise.resolve([]),
    remove: (entries) => ctx.detailCache.removeSourcesForCleanup(entries),
    // 只重置 hash / 访问时间与缓存标记，detail_path 保留（它是确定性路径，下次写入照用）
    reset: (entries) => {
      for (const entry of entries) {
        const sourceId = Number(entry.key)
        if (!Number.isInteger(sourceId) || sourceId <= 0) continue
        try {
          ctx.videoStore.setDetailIndex(sourceId, {
            detailHash: '',
            detailAccessedAt: '',
            detailCachedAt: '',
            detailSize: 0,
            detailStale: false,
            detailError: ''
          })
        } catch {
          // 缓存库正在重建 / 已关闭：索引下次由扫描或详情读取修正，不中断整轮清理
        }
      }
    },
    getSettings: () => {
      const settings = ctx.appSettingsStore.get()
      return {
        enabled: settings.detailCacheEnabled,
        maxAgeDays: settings.detailCacheMaxAgeDays,
        maxBytes: settings.detailCacheMaxBytes
      }
    },
    isProtected: (videoId) => {
      if (ctx.playerWindows.currentVideoId() === videoId) return true
      const at = recentlyPlayedVideos.get(videoId)
      if (at === undefined) return false
      if (Date.now() - at <= PLAYBACK_GUARD_TTL) return true
      recentlyPlayedVideos.delete(videoId)
      return false
    },
    onResult: (result) => ctx.registry.broadcastRenderer('videos:detail:cleanup', result)
  })

  ctx.mcpServer = createMcpServer({
    settings: {
      get: () => ctx.appSettingsStore.get().mcp,
      save: (next) => ctx.appSettingsStore.setMcp(next).mcp
    },
    version: app.getVersion(),
    invoke: ctx.registry.invokeInternal,
    onChange: (snapshot) => ctx.appWindow.sendToRenderer('mcp:changed', snapshot)
  })

  // 局域网影院与投屏：发现 / 控制 / HTTP 服务都在各自模块里，这里只注入数据读取器
  const lanDomain = createLanDomain(ctx)
  ctx.lanService = lanDomain.service
  ctx.castService = lanDomain.castService

  return ctx
}
