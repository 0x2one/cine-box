import { app, BrowserWindow, globalShortcut, net, protocol } from 'electron'
import { mkdirSync } from 'fs'
import { isAbsolute, join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { createAppLogger } from './app-logger'
import { openDatabase } from './database'
import { checkpointDatabase, optimizeDatabase } from './db-maintenance'
import { DOWNLOAD_MEDIA_SCHEME, serveDownloadFile } from './download-media'
import { migrateBusinessDatabase } from './migrations/business'
import { MCP_REQUIRED_CHANNELS } from './mcp/channels'
import { registerApp } from './ipc/app'
import { registerCategories } from './ipc/categories'
import { registerDownloads } from './ipc/downloads'
import { registerHome, syncHomeRecommendations } from './ipc/home'
import { registerLan } from './ipc/lan'
import { registerSites } from './ipc/sites'
import { registerStream } from './ipc/stream'
import { registerSystem } from './ipc/system'
import { registerVideos } from './ipc/videos'
import { registerWatch, disposeFavoriteReconcile, reconcileFavoriteUpdates } from './ipc/watch'
import { reconcileVideoCache, refreshAdultVisibility, refreshDisabledSites } from './ipc/shared'
import { createIpcServices } from './services'

/*
 * CINEBOX_USER_DATA：把 userData 指到指定目录，只给 e2e / 排障用。
 *
 * 必须在 app.requestSingleInstanceLock() 之前设置：单实例锁按 userData 计算，
 * 换一个目录就是另一把锁，e2e 才能和本机正在运行的真实实例并存、反复启动多个实例。
 * 目录先建出来，避免 Electron 在首次写库 / 写日志时因为父目录不存在而失败。
 *
 * 打包运行时也允许生效（不做 app.isPackaged 判断）：
 * - 不设置就还是 Electron 默认目录，正常用户完全无感；
 * - 真出问题时可以让打包版直接跑用户的数据副本复现，不用先改代码；
 * - 这个开关只影响数据位置，不写注册表、不改变权限，最坏结果也只是数据写进指定目录。
 */
const userDataOverride = process.env.CINEBOX_USER_DATA?.trim()
if (userDataOverride) {
  const userDataDir = resolve(userDataOverride)
  mkdirSync(userDataDir, { recursive: true })
  app.setPath('userData', userDataDir)
}

const gotTheLock = app.requestSingleInstanceLock()

// 首页自定义图片走自己的协议，避免把图片整段塞进配置 JSON 或放开 file://
// 下载到本机的视频也用独立协议：播放窗按 Range 取字节，只放行下载记录里登记过的文件
protocol.registerSchemesAsPrivileged([
  { scheme: 'cine-img', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  {
    scheme: DOWNLOAD_MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      // 播放窗 webSecurity 恢复后，本机文件截图要用 crossorigin 请求；协议本身只放行
      // 下载记录里登记过的路径，不因此扩大可读文件范围
      corsEnabled: true
    }
  }
])

/* ── 应用日志（E-07）：先建 logger，再挂进程级兜底，越早越好 ── */

const logger = createAppLogger(join(app.getPath('userData'), 'Data', 'Logs'))
const startedAt = new Date().toISOString()

// 未捕获异常 / 未处理的 Promise 拒绝：先落盘，再让应用按原来的方式继续跑。
// 不在这里 app.exit()：用户只是看到某个功能坏了，直接把窗口关掉更让人抓狂；日志里会留完整堆栈。
process.on('uncaughtException', (error) => {
  logger.error('process', '未捕获异常', error)
  logger.flush()
})
process.on('unhandledRejection', (reason) => {
  logger.error('process', '未处理的 Promise 拒绝', reason)
  logger.flush()
})
// 渲染进程 / GPU 之类的子进程被系统杀掉时，主进程这边只会收到事件，记下来才能对上「卡死」的时间点
app.on('render-process-gone', (_event, contents, details) => {
  logger.error('renderer', '渲染进程退出', {
    reason: details.reason,
    exitCode: details.exitCode,
    url: (() => {
      try {
        return contents.getURL()
      } catch {
        return ''
      }
    })()
  })
})
app.on('child-process-gone', (_event, details) => {
  logger.error('process', '子进程退出', {
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode
  })
})
app.on('web-contents-created', (_event, contents) => {
  contents.on('preload-error', (_event, path, error) => {
    logger.error('renderer', 'preload 脚本出错', { path, message: error.message })
  })
  contents.on('unresponsive', () => {
    logger.warn('renderer', '页面无响应', { url: contents.getURL() })
  })
})

/* ── 装配：建 store / 服务，再按域注册 IPC（MCP 依赖它们全部注册完成） ── */

const ctx = createIpcServices({ logger, startedAt })

// 按域注册 IPC：全部在 app.whenReady() 之前同步完成，MCP 的启动自检随后才能看到完整通道表。
// 每个通道只注册一次；域内顺序与原 index.ts 一致，跨域按域聚合。
registerApp(ctx)
registerWatch(ctx)
registerDownloads(ctx)
registerStream(ctx)
registerSystem(ctx)
registerVideos(ctx)
registerSites(ctx)
registerCategories(ctx)
registerHome(ctx)
registerLan(ctx)

if (!gotTheLock) {
  // 已经有一个实例在运行，直接退出，由它负责把窗口拉到前台
  app.quit()
} else {
  app.on('second-instance', () => {
    ctx.appWindow.showMainWindow()
  })

  app.whenReady().then(async () => {
    electronApp.setAppUserModelId('com.0x2one.cinebox')

    // 启动就写一行：版本 / 平台 / 是否打包，出问题时能对上时间和版本（E-07）
    logger.info('app', '启动', {
      version: app.getVersion(),
      packaged: app.isPackaged,
      platform: `${process.platform}/${process.arch}`,
      electron: process.versions.electron
    })
    logger.flush()

    if (process.platform === 'darwin' && app.dock) {
      app.dock.setIcon(icon)
    }

    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    await ctx.appSettingsStore.init().catch(() => {})
    // 先套用代理再初始化其它模块 / 建窗口：首屏封面和站点请求就该走代理
    const networkApplied = await ctx.networkManager.apply(ctx.appSettingsStore.get().network)
    if (!networkApplied.ok) console.error('网络代理初始化失败：', networkApplied.message)
    // 业务库表结构迁移（E-05）：必须排在第一个业务 store 初始化之前，且和 store 共用同一个连接
    try {
      migrateBusinessDatabase(openDatabase(ctx.paths.databaseFile))
    } catch (error) {
      console.error('业务库迁移失败', error)
    }
    await ctx.siteStore.init().catch(() => {})
    await ctx.categoryStore.init().catch(() => {})
    await ctx.bindingStore.init().catch(() => {})
    await ctx.scheduleStore.init().catch((error) => console.error('采集计划初始化失败', error))
    // 观看进度与收藏：业务库里的两张表，和站点 / 分类共用连接
    await ctx.watchStore.init().catch((error) => console.error('观看进度初始化失败', error))
    await ctx.favoriteStore.init().catch((error) => console.error('收藏初始化失败', error))
    await ctx.backupStore.init().catch(() => {})
    await ctx.homeStore.init().catch((error) => console.error('首页配置初始化失败', error))
    await ctx.downloadStore.init().catch((error) => console.error('下载记录初始化失败', error))
    // 上次退出时没跑完的缓存任务：转失败并清掉半成品包
    await ctx.downloadEngine.init().catch((error) => console.error('缓存任务初始化失败', error))
    // 自动清理（F-03）：启动 5 分钟后再跑，别和首屏抢磁盘
    ctx.downloadCleanup.schedule('startup')
    // 详情缓存自动清理（E-08）：同样启动 5 分钟后一次，之后每天一次
    ctx.detailCleanup.scheduleStartup()
    ctx.detailCleanup.scheduleDaily()
    await ctx.mp4Export.init().catch((error) => console.error('MP4 导出初始化失败', error))
    // 自定义图片：cine-img://home/<文件名> → userData/Data/Home/images/<文件名>
    protocol.handle('cine-img', (request) => {
      try {
        const url = new URL(request.url)
        if (url.hostname !== 'home') return new Response('Not found', { status: 404 })
        const file = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
        const path = ctx.homeStore.imageFile(file)
        if (!path) return new Response('Not found', { status: 404 })
        return net.fetch(pathToFileURL(path).toString())
      } catch {
        return new Response('Bad request', { status: 400 })
      }
    })
    // 本机下载视频：cine-file://downloads/<encodeURIComponent(绝对路径)>
    // 只放行下载记录里登记过的文件（按记录路径精确匹配），不做任意文件读取器；
    // 不要求文件仍在当前下载目录：用户改过保存位置后，旧目录里的视频照样要能播
    protocol.handle(DOWNLOAD_MEDIA_SCHEME, (request) => {
      try {
        const url = new URL(request.url)
        if (url.hostname !== 'downloads') return new Response('Not found', { status: 404 })
        const file = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
        if (!isAbsolute(file) || !ctx.downloadStore.findByPath(file)) {
          return new Response('Not found', { status: 404 })
        }
        return serveDownloadFile(file, request)
      } catch {
        return new Response('Bad request', { status: 400 })
      }
    })
    try {
      await ctx.videoStore.init()
      ctx.state.videoCacheReady = true
      ctx.videoStore.resetInterrupted()
      // 禁用站点的视频默认不进列表 / 搜索 / 首页，启动时先把状态灌进缓存库
      refreshDisabledSites(ctx)
      ctx.collectLogs.trim()
      await reconcileVideoCache(ctx)
    } catch (error) {
      ctx.state.videoCacheReady = false
      console.error('视频缓存初始化失败', error)
    }

    // 18+ 开关先算一次（缓存库不可用时也要让 adultHidden 正确），随后同步 18+ 站点 / 分类
    refreshAdultVisibility(ctx)

    // 启动时校正一次：老配置里可能有推荐到了非绑定分类的条目，按当前绑定拉回或清掉
    syncHomeRecommendations(ctx)

    const savedShortcut = ctx.appSettingsStore.get().showShortcut
    if (savedShortcut) ctx.appWindow.tryRegisterAccel(savedShortcut)

    ctx.appWindow.setupApplicationMenu()
    ctx.appWindow.createWindow()
    ctx.appWindow.syncTrayWithSettings()
    ctx.updater.init()
    if (ctx.state.videoCacheReady) ctx.scheduler.start()
    // 启动对账：收藏的剧在离线期间可能有新集（角标置位，一次聚合通知交给 A-07 / A-08）。
    // 放在建窗之后：用户正看着应用时不打扰，窗口没有焦点才弹。
    if (ctx.state.videoCacheReady) reconcileFavoriteUpdates(ctx, true)

    // MCP 工具复用 IPC handler：启动前确认通道都注册了，缺失只报警不阻塞应用
    const missingMcpChannels = ctx.registry.missing(MCP_REQUIRED_CHANNELS)
    if (missingMcpChannels.length > 0) {
      console.error('[mcp] 以下 IPC 通道未注册：', missingMcpChannels.join(', '))
    }
    await ctx.mcpServer.init().catch((error) => console.error('[mcp] 初始化失败', error))

    app.on('activate', function () {
      if (BrowserWindow.getAllWindows().length === 0) {
        ctx.appWindow.createWindow()
      } else {
        ctx.appWindow.showMainWindow()
      }
    })
  })

  app.on('before-quit', () => {
    ctx.appWindow.markQuitting()
    // 退出也留一行：日志里能看出「上次是正常退出还是直接没了」
    logger.info('app', '退出', { uptimeSeconds: Math.round(process.uptime()) })
    logger.flush()
    ctx.appWindow.destroyTray()
    ctx.scheduler.stop()
    ctx.collector.shutdown()
    // 缓存任务直接中止；中断的记录由下次启动的 downloadEngine.init() 统一收尾
    ctx.downloadEngine.shutdown()
    // 自动清理的定时器还没跑就退出：直接取消，下次启动再跑
    ctx.downloadCleanup.dispose()
    ctx.detailCleanup.dispose()
    // 任务栏上的进度条跟着清掉，别在退出过程中还挂着一条绿色进度
    ctx.downloadTaskbar.dispose()
    // MP4 导出也直接中止，.part 由下次启动的 init() 清掉
    ctx.mp4Export.shutdown()
    ctx.downloadStore.flush()
    // 本机播放服务只在缓存播放时用，退出时关掉监听
    ctx.downloadHlsServer.dispose()
    // 关掉本机代理桥接：它只是转发的中间层，不需要等退出流程
    void ctx.networkManager.dispose()
    // 先关掉局域网监听，别让网页端在数据库关闭后还发请求进来
    ctx.lanService.dispose()
    // 投屏服务 / ffmpeg 也要在关库前停掉
    ctx.castService?.dispose()
    // MCP 服务也必须在数据库关闭前停止
    ctx.mcpServer.dispose()
    // 系统通知：应用退出后不留在通知中心
    ctx.notifications.dispose()
    // 追剧更新的防抖对账可能还排着：退出前取消，别在关库之后再查一次
    disposeFavoriteReconcile()
    // 应用未就绪时调用 globalShortcut 会抛错，这里加一层保护
    if (app.isReady()) globalShortcut.unregisterAll()
    // 日志是异步批量落库的：关库前把队列里剩下的同步写完
    ctx.collectLogs.flush()
    // 关库前让 SQLite 自己整理一次查询计划缓存（E-09）；代价很小，换来下次启动的查询不走老计划
    if (ctx.state.videoCacheReady) optimizeDatabase(ctx.videoStore.connection())
    optimizeDatabase(openDatabase(ctx.paths.databaseFile))
    checkpointDatabase(ctx.videoStore.connection())
    checkpointDatabase(openDatabase(ctx.paths.databaseFile))
    // 关闭数据库连接，触发 WAL checkpoint 并清掉 -wal / -shm 附属文件
    ctx.videoStore.close()
    ctx.watchStore.close()
    ctx.favoriteStore.close()
    ctx.siteStore.close()
    ctx.categoryStore.close()
    ctx.bindingStore.close()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !ctx.appSettingsStore.get().closeToTray) {
      app.quit()
    }
  })
}
