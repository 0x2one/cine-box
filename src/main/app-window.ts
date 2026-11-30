import {
  app,
  BrowserWindow,
  globalShortcut,
  Menu,
  nativeImage,
  screen,
  shell,
  Tray
} from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import type { AppSettingsStore } from './app-settings'
import { resolveWindowSize, WINDOW_MIN_HEIGHT, WINDOW_MIN_WIDTH } from './window-size'

/** 窗口 / 托盘 / 快捷键用到的外部依赖：都通过 getter 延迟取，避免构造顺序上的循环依赖 */
export interface AppWindowDeps {
  getSettings: () => AppSettingsStore
  getDownloadTaskbar: () => { refresh: () => void }
  getUpdater: () => { checkForUpdates: () => void }
}

/**
 * 主窗口、托盘、全局快捷键与窗口级事件。
 *
 * 拆出 index.ts 之前这些函数与状态都在入口文件里；对外统一成 manager，
 * 其余模块只拿 showMainWindow / sendToRenderer / syncTrayWithSettings 这些能力。
 */
export interface AppWindowManager {
  getMainWindow(): BrowserWindow | null
  createWindow(): void
  showMainWindow(): void
  hideMainWindow(): void
  toggleMainWindow(): void
  sendToRenderer(channel: string, ...args: unknown[]): void
  tryRegisterAccel(accel: string): 'ok' | 'conflict' | 'invalid'
  applyShowShortcut(accel: string | null): {
    ok: boolean
    error?: string
    shortcut: string
  }
  destroyTray(): void
  createTray(): void
  syncTrayWithSettings(): void
  setupApplicationMenu(): void
  /** 真正退出（而不是收进托盘）时置位，close 事件据此放行 */
  markQuitting(): void
}

export function createAppWindowManager(deps: AppWindowDeps): AppWindowManager {
  let mainWindow: BrowserWindow | null = null
  let tray: Tray | null = null
  /** 真正退出（而不是收进托盘）时的标记 */
  let isQuitting = false
  /** 当前已注册的全局快捷键 */
  let registeredShortcut: string | null = null

  /** 每次都读最新的设置：改「关闭到托盘」/ 启动尺寸后立刻生效 */
  const settings = (): ReturnType<AppSettingsStore['get']> => deps.getSettings().get()

  function sendToRenderer(channel: string, ...args: unknown[]): void {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send(channel, ...args)
  }

  /* ── 主窗口显示 / 隐藏 ── */

  function showMainWindow(): void {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.setSkipTaskbar(false)
    mainWindow.show()
    mainWindow.focus()
  }

  function hideMainWindow(): void {
    if (!mainWindow || mainWindow.isDestroyed()) return
    // 只有存在托盘图标时才从任务栏移除，否则用户没法再找回来
    if (settings().closeToTray) {
      mainWindow.setSkipTaskbar(true)
    }
    mainWindow.hide()
  }

  function toggleMainWindow(): void {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
      return
    }
    // 快捷键再次按下时：窗口在前台 → 收起
    if (
      mainWindow.isVisible() &&
      (mainWindow.isFocused() || BrowserWindow.getFocusedWindow() === mainWindow)
    ) {
      hideMainWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.setSkipTaskbar(false)
    mainWindow.show()
    mainWindow.focus()
  }

  /* ── 全局快捷键 ── */

  function tryRegisterAccel(accel: string): 'ok' | 'conflict' | 'invalid' {
    try {
      if (globalShortcut.register(accel, () => toggleMainWindow())) {
        registeredShortcut = accel
        return 'ok'
      }
      // 已被其它程序 / 系统占用，注册请求会被静默丢弃
      return 'conflict'
    } catch {
      return 'invalid'
    }
  }

  function applyShowShortcut(accel: string | null): {
    ok: boolean
    error?: string
    shortcut: string
  } {
    const prev = registeredShortcut
    const trimmed = accel?.trim() ?? ''
    if (prev) {
      globalShortcut.unregister(prev)
      registeredShortcut = null
    }
    if (!trimmed) return { ok: true, shortcut: '' }
    const result = tryRegisterAccel(trimmed)
    if (result === 'ok') return { ok: true, shortcut: trimmed }
    // 注册失败（多为冲突）时回滚到上一个快捷键，并说明原因
    if (prev) tryRegisterAccel(prev)
    return {
      ok: false,
      error: result === 'conflict' ? 'CONFLICT' : 'INVALID',
      shortcut: prev ?? ''
    }
  }

  /* ── 托盘 ── */

  function destroyTray(): void {
    if (!tray) return
    tray.destroy()
    tray = null
  }

  function createTray(): void {
    if (tray) return
    const trayIcon = nativeImage.createFromPath(icon)
    tray = new Tray(
      trayIcon.isEmpty() ? nativeImage.createEmpty() : trayIcon.resize({ width: 16, height: 16 })
    )
    tray.setToolTip('映盒影院')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主窗口', click: () => showMainWindow() },
        { label: '检查更新', click: () => deps.getUpdater().checkForUpdates() },
        { type: 'separator' },
        {
          label: '退出',
          click: () => {
            isQuitting = true
            app.quit()
          }
        }
      ])
    )
    tray.on('click', () => showMainWindow())
    tray.on('double-click', () => showMainWindow())
  }

  function syncTrayWithSettings(): void {
    if (settings().closeToTray) {
      createTray()
    } else {
      destroyTray()
    }
  }

  /**
   * 无边框窗口没有系统菜单，仍需保留最小菜单以提供编辑（复制 / 粘贴 / 全选）能力。
   */
  function setupApplicationMenu(): void {
    const isMac = process.platform === 'darwin'
    const template: Electron.MenuItemConstructorOptions[] = [
      ...(isMac ? ([{ role: 'appMenu' }, { role: 'windowMenu' }] as const) : []),
      {
        label: '编辑',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' }
        ]
      }
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  }

  /* ── 主窗口 ── */

  function createWindow(): void {
    // 启动尺寸取偏好设置里的三档之一；屏幕放不下时按主显示器工作区收缩，不顶满屏幕
    const { width, height } = resolveWindowSize(
      settings().windowSize,
      screen.getPrimaryDisplay().workAreaSize
    )
    const winOptions: Electron.BrowserWindowConstructorOptions = {
      width,
      height,
      minWidth: WINDOW_MIN_WIDTH,
      minHeight: WINDOW_MIN_HEIGHT,
      show: false,
      autoHideMenuBar: true,
      // 任务栏 / 窗口图标：Windows、Linux 生效，macOS 走 Dock 图标（见下）
      icon,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: false,
        // 首屏打开哪一页由主进程在启动时决定，preload 同步读取，避免先渲染推荐页再跳搜索
        additionalArguments: [`--cinebox-start-view=${settings().startView}`]
      }
    }
    if (process.platform === 'darwin') {
      // macOS 保留左上角原生红绿灯，其余内容由自定义标题栏绘制
      winOptions.titleBarStyle = 'hiddenInset'
      winOptions.trafficLightPosition = { x: 15, y: 15 }
    } else {
      // Windows / Linux：隐藏系统标题栏，改用自绘操作栏
      winOptions.frame = false
    }
    mainWindow = new BrowserWindow(winOptions)

    // 新窗口不继承上一条任务栏进度：窗口重建（macOS 激活 / 托盘恢复）时把在跑的下载补回去
    deps.getDownloadTaskbar().refresh()

    mainWindow.on('ready-to-show', () => {
      mainWindow?.show()
    })

    mainWindow.on('close', (event) => {
      if (!isQuitting && settings().closeToTray) {
        event.preventDefault()
        mainWindow?.setSkipTaskbar(true)
        mainWindow?.hide()
      }
    })

    mainWindow.on('closed', () => {
      mainWindow = null
    })

    mainWindow.on('maximize', () => {
      sendToRenderer('window:maximize-change', true)
    })

    mainWindow.on('unmaximize', () => {
      sendToRenderer('window:maximize-change', false)
    })

    if (process.platform === 'win32') {
      // 无边框窗口丢掉了系统自带的「双击标题栏最大化」，用窗口消息补回来。
      // 只在标题栏拖拽区生效，避免双击右侧按钮时误触；中间的展示端导航是 no-drag 区，也排除掉。
      const WM_LBUTTONDBLCLK = 0x0203
      const TITLE_BAR_HEIGHT = 44
      const BRAND_ZONE_WIDTH = 150
      // 右侧操作区：一颗三点「更多」图标按钮（收藏 / 历史 / 下载 / 控制台 / 设置 都在下拉里）
      // + 分隔线 + 三个窗口按钮，加间距约 189px（改动 TitleBar 的操作区布局时这里要跟着改）
      const ACTIONS_ZONE_WIDTH = 200
      // 与 TitleBar 中间「推荐 / 搜索 / 找片看」胶囊的实际宽度对齐（main.css 的 .titlebar-nav）：
      // 内边距 3+3、边框 1+1、两侧等宽按钮 82×2、搜索框 200、三处间距 6×2
      const CENTER_NAV_WIDTH = 384
      mainWindow.hookWindowMessage(WM_LBUTTONDBLCLK, () => {
        if (!mainWindow || mainWindow.isDestroyed()) return
        const cursor = screen.getCursorScreenPoint()
        const bounds = mainWindow.getBounds()
        const centerLeft = bounds.x + (bounds.width - CENTER_NAV_WIDTH) / 2
        const inTitleBar = cursor.y >= bounds.y && cursor.y <= bounds.y + TITLE_BAR_HEIGHT
        const inDragZone =
          cursor.x >= bounds.x + BRAND_ZONE_WIDTH &&
          cursor.x <= bounds.x + bounds.width - ACTIONS_ZONE_WIDTH &&
          (cursor.x < centerLeft || cursor.x > centerLeft + CENTER_NAV_WIDTH)
        if (!inTitleBar || !inDragZone) return
        if (mainWindow.isMaximized()) {
          mainWindow.unmaximize()
        } else {
          mainWindow.maximize()
        }
      })
    }

    mainWindow.webContents.setWindowOpenHandler((details) => {
      shell.openExternal(details.url)
      return { action: 'deny' }
    })

    // HMR for renderer base on electron-vite cli.
    // Load the remote URL for development or the local html file for production.
    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
    }
  }

  return {
    getMainWindow: () => mainWindow,
    createWindow,
    showMainWindow,
    hideMainWindow,
    toggleMainWindow,
    sendToRenderer,
    tryRegisterAccel,
    applyShowShortcut,
    destroyTray,
    createTray,
    syncTrayWithSettings,
    setupApplicationMenu,
    markQuitting: () => {
      isQuitting = true
    }
  }
}
