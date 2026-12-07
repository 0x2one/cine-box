import { app, BrowserWindow } from 'electron'
import { DEFAULT_SHOW_SHORTCUT } from '../app-settings'
import { isValidProxyEndpoint, normalizeNetworkSettings } from '../network/network-types'
import type { IpcContext } from './context'
import { refreshAdultVisibility } from './shared'

/**
 * 应用级 IPC：窗口控制、设置、MCP 服务、应用信息与自动更新。
 * 窗口 / 托盘 / 快捷键的主体在 app-window.ts，这里只注册通道。
 */
export function registerApp(ctx: IpcContext): void {
  const { handleIpc, handleIpcValidated } = ctx.registry

  /* ── IPC：窗口控制 ── */

  /** 窗口控制按调用方定位：主窗口和播放窗口共用同一套通道 */
  function senderWindow(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
    return BrowserWindow.fromWebContents(event.sender)
  }

  handleIpc('window:minimize', (event) => {
    senderWindow(event)?.minimize()
  })

  handleIpc('window:maximize', (event) => {
    const window = senderWindow(event)
    if (!window) return
    if (window.isMaximized()) {
      window.unmaximize()
    } else {
      window.maximize()
    }
  })

  handleIpc('window:close', (event) => {
    senderWindow(event)?.close()
  })

  handleIpc('window:isMaximized', (event) => senderWindow(event)?.isMaximized() ?? false)

  /* ── IPC：应用设置 ── */

  handleIpc('settings:get', () => ctx.appSettingsStore.get())

  handleIpc('settings:setOpenAtLogin', (_event, value: boolean) =>
    ctx.appSettingsStore.setOpenAtLogin(Boolean(value))
  )

  handleIpc('settings:setCloseToTray', (_event, value: boolean) => {
    const settings = ctx.appSettingsStore.setCloseToTray(Boolean(value))
    ctx.appWindow.syncTrayWithSettings()
    // 关掉「最小化到托盘」时，如果窗口正藏在托盘里就把它拉回来
    const mainWindow = ctx.appWindow.getMainWindow()
    if (
      !settings.closeToTray &&
      mainWindow &&
      !mainWindow.isDestroyed() &&
      !mainWindow.isVisible()
    ) {
      ctx.appWindow.showMainWindow()
    }
    return settings
  })

  handleIpc('settings:setAutoDownload', (_event, value: boolean) =>
    ctx.appSettingsStore.setAutoDownload(Boolean(value))
  )

  // 18+ 内容开关：改完立刻重建 18+ 过滤（推荐 / 找片看 / 搜索 / 播放页 / 局域网随之生效）
  handleIpcValidated('settings:setAllowAdult', (input) => {
    const settings = ctx.appSettingsStore.setAllowAdult(input.value)
    refreshAdultVisibility(ctx)
    return settings
  })

  handleIpc('settings:setShowShortcut', (_event, value: string | null) => {
    const result = ctx.appWindow.applyShowShortcut(value)
    if (result.ok) ctx.appSettingsStore.setShowShortcut(result.shortcut)
    return result
  })

  handleIpc('settings:resetShowShortcut', () => {
    const result = ctx.appWindow.applyShowShortcut(DEFAULT_SHOW_SHORTCUT)
    if (result.ok) ctx.appSettingsStore.setShowShortcut(result.shortcut)
    return result
  })

  handleIpc('settings:setStartView', (_event, value: string) =>
    ctx.appSettingsStore.setStartView(value)
  )

  handleIpc('settings:setWindowSize', (_event, value: string) =>
    ctx.appSettingsStore.setWindowSize(value)
  )

  handleIpc('settings:setDefaultPicSite', (_event, value: string) => {
    // 站点可能刚被删掉：失效的 id 直接回落成「不指定」，不让配置指向悬空站点
    const siteId = typeof value === 'string' ? value.trim() : ''
    const valid = siteId && ctx.siteStore.list().some((site) => site.id === siteId) ? siteId : ''
    return ctx.appSettingsStore.setDefaultPicSite(valid)
  })

  handleIpc('settings:setCollectConcurrency', (_event, value: number) => {
    const settings = ctx.appSettingsStore.setCollectConcurrency(value)
    // 调大后立刻把排队任务填进新槽位；调小不打断正在采集的任务
    ctx.collector.wake()
    ctx.collectLogs.append({
      level: 'info',
      message: `采集并发已调整为 ${settings.collectConcurrency} 路`
    })
    return settings
  })

  // 打开视频时自动续播：只改设置，下一次打开视频时生效（不用重启）
  handleIpc('settings:setAutoResume', (_event, value: boolean) =>
    ctx.appSettingsStore.setAutoResume(Boolean(value))
  )

  // 下载中心播放时打开带详情的播放页：只改设置，下一次点「播放」生效
  handleIpc('settings:setDownloadPlayWithDetail', (_event, value: boolean) =>
    ctx.appSettingsStore.setDownloadPlayWithDetail(Boolean(value))
  )

  // 系统通知总开关：关掉后下载完成 / 追剧更新 / 采集失败都不再弹
  handleIpc('settings:setNotifications', (_event, value: boolean) =>
    ctx.appSettingsStore.setNotifications(Boolean(value))
  )

  // 下载自动清理（F-03）：保存开关 / 保留天数 / 总量上限；打开或调小阈值后立刻跑一轮
  handleIpcValidated('settings:setDownloadCleanup', (input) => {
    const settings = ctx.appSettingsStore.setDownloadCleanup(input)
    if (settings.downloadCleanupEnabled) ctx.downloadCleanup.schedule('settings')
    return settings
  })

  // 详情缓存自动清理（E-08）：保存开关 / 上限 / 保留天数；启用时立刻按新阈值重算一次
  handleIpcValidated('settings:setCacheLimits', (input) => {
    const settings = ctx.appSettingsStore.setCacheLimits(input)
    // 不必等下一个周期：改完马上重算一次
    if (settings.detailCacheEnabled) void ctx.detailCleanup.run('settings')
    return settings
  })

  handleIpcValidated('settings:setNetwork', async (input) => {
    const next = normalizeNetworkSettings(input)
    // 自定义模式必须填完整才落盘：不完整的配置会把整台应用的网络切到直连
    if (next.mode === 'custom' && !isValidProxyEndpoint(next)) {
      return {
        ok: false,
        error: 'INVALID_PROXY',
        message: '代理服务器地址或端口不完整，设置未保存',
        settings: ctx.appSettingsStore.get()
      }
    }
    const settings = ctx.appSettingsStore.setNetwork(next)
    const applied = await ctx.networkManager.apply(settings.network)
    return {
      ok: applied.ok,
      error: applied.error,
      message: applied.message,
      settings
    }
  })

  handleIpc('settings:testNetwork', (_event, input?: { settings?: unknown; url?: unknown }) =>
    ctx.networkManager.test(input?.settings, input?.url)
  )

  // 夜间下载（F-04）：保存后重排引擎的唤醒定时器；关掉开关会立刻填槽开始排队任务
  handleIpcValidated('settings:setDownloadNightOnly', (input) => {
    const settings = ctx.appSettingsStore.setDownloadNightOnly(input.value)
    ctx.downloadEngine.refreshSchedule()
    return settings
  })

  /* ── IPC：MCP 服务 ── */

  handleIpc('mcp:get', () => ctx.mcpServer.snapshot())

  handleIpc('mcp:set', (_event, patch: unknown) => ctx.mcpServer.configure(patch))

  /* ── IPC：应用信息 ── */

  handleIpc('app:info', () => ({
    name: '映盒影院',
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    v8: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    /** 是否支持检查更新（开发模式可用 CINEBOX_DEV_UPDATE=1 打开联调） */
    canUpdate: ctx.updater.canUpdate()
  }))

  /* ── IPC：自动更新 ── */

  handleIpc('updater:check', () => {
    ctx.updater.checkForUpdates()
    return ctx.updater.getStatus()
  })

  handleIpc('updater:download', () => {
    ctx.updater.downloadUpdate()
    return ctx.updater.getStatus()
  })

  handleIpc('updater:install', () => {
    ctx.updater.quitAndInstall()
    return true
  })

  handleIpc('updater:getStatus', () => ctx.updater.getStatus())
}
