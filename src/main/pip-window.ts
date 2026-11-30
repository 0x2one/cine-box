import { BrowserWindow, ipcMain, screen } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import { playerWebSecurity } from './player-web-security'

/**
 * 画中画小窗的载荷：只带一条可以直接播的地址，不去查详情。
 * 之所以自己做窗口而不用浏览器原生画中画：原生那颗「来源」标签是 Chromium 画的
 * （开发时是 localhost:5173、打包后是 file://），页面改不了；自己开窗才能写片名 + 集数。
 */
export interface PipOpenInput {
  /** 可播地址：在线 m3u8 / 本机缓存包（127.0.0.1）/ cine-file:// 本机文件 */
  url: string
  /** 'm3u8' 走 hls.js，'auto' 交给 <video> 原生解码 */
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

/** 画中画小窗的固定底色：跟播放页一样是深色，首帧之前不会闪白 */
const PIP_BG = '#0c0f13'
/** 默认尺寸：16:9 的视频区再加 30px 标题条（C-08 的迷你播放器目标尺寸约 420×260） */
const DEFAULT_SIZE = { width: 420, height: 266 }
/** 距离屏幕右下角的边距 */
const SCREEN_MARGIN = 24

export type PipWindowManager = ReturnType<typeof createPipWindowManager>

/**
 * 画中画小窗：一个无边框、置顶、可缩放的小窗口，只播一条流。
 *
 * 和播放窗一样只保留一个实例；换载荷时把新的推给已打开的窗口。
 * 关闭时把小窗里的播放位置带回去（播放页据此 seek + 续播），
 * 播放窗自己关掉时则不通知（那边已经没人听了）。
 */
export function createPipWindowManager(options: {
  preload: string
  icon: string
  /** 小窗关闭（不是被静默关掉的那些）：把播放位置交回播放页 */
  onClosed?: (info: { position: number }) => void
  /** 「回到播放器」：把播放窗拉到前面 */
  onReturn?: () => void
}): {
  open: (input: PipOpenInput) => { ok: boolean; error?: string }
  close: (input?: PipCloseInput) => void
  isOpen: () => boolean
  /** 画中画窗的 webContents id（窗口没开时为 null）：`player:streamUrl` 按 sender 鉴权 */
  webContentsId: () => number | null
} {
  let pipWindow: BrowserWindow | null = null
  let payload: PipPayload | null = null
  let token = 0
  /** 小窗里最后上报的播放位置：窗口被系统关掉时也要能交回去 */
  let lastPosition = 0
  /** 这次关闭要不要通知播放页 */
  let notifyOnClose = true

  function rendererUrl(): string | null {
    const url = process.env['ELECTRON_RENDERER_URL']
    return is.dev && url ? url.replace(/\/$/, '') : null
  }

  function loadPage(window: BrowserWindow): void {
    const url = rendererUrl()
    if (url) {
      void window.loadURL(`${url}/pip.html`)
    } else {
      void window.loadFile(join(__dirname, '../renderer/pip.html'))
    }
  }

  /** 贴到主显示器右下角：和浏览器画中画的位置习惯一致 */
  function defaultBounds(): Electron.Rectangle {
    const area = screen.getPrimaryDisplay().workArea
    return {
      x: area.x + area.width - DEFAULT_SIZE.width - SCREEN_MARGIN,
      y: area.y + area.height - DEFAULT_SIZE.height - SCREEN_MARGIN,
      ...DEFAULT_SIZE
    }
  }

  function create(): BrowserWindow {
    const window = new BrowserWindow({
      ...defaultBounds(),
      minWidth: 300,
      minHeight: 190,
      show: false,
      frame: false,
      // 小窗浮在所有窗口上面（包括全屏的应用），但保留输入焦点，可拖可点
      alwaysOnTop: true,
      resizable: true,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: true,
      autoHideMenuBar: true,
      icon: options.icon,
      title: '映盒影院 · 画中画',
      backgroundColor: PIP_BG,
      webPreferences: {
        preload: options.preload,
        // 与播放窗同因：共享 preload 的 @electron-toolkit/preload 无法在沙箱里 require，保持 false
        sandbox: false,
        // 恢复同源策略（E-06）：远程流由主进程 stream-proxy 改写成本机地址，不再关闭 CORS
        webSecurity: playerWebSecurity(),
        autoplayPolicy: 'no-user-gesture-required'
      }
    })
    // macOS 的 floating 就够压在普通窗口之上；Windows / Linux 用 screen-saver 才不会被别的应用盖住
    window.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')

    window.on('ready-to-show', () => {
      // 置顶小窗不抢焦点：用户可能正在主窗口浏览，小窗自己浮出来播就行
      window.showInactive()
    })

    window.on('closed', () => {
      if (pipWindow === window) pipWindow = null
      const position = lastPosition
      const notify = notifyOnClose
      lastPosition = 0
      notifyOnClose = true
      if (notify) options.onClosed?.({ position })
    })

    if (process.platform === 'win32') {
      /*
       * 双击画面还原（C-08）：整个画面都是拖拽区，`-webkit-app-region: drag` 会吞掉
       * 所有 DOM 鼠标事件（渲染层收不到 dblclick），所以只能像播放窗那样在系统消息层拦。
       * 双击 = 「回到播放器」：把当前位置交回播放页后关窗，进度不丢。
       * 右上角两颗按钮（宽 60、高 30）上的双击不算，避免误触。
       */
      const WM_LBUTTONDBLCLK = 0x0203
      const ACTIONS_ZONE = { width: 60, height: 30 }
      window.hookWindowMessage(WM_LBUTTONDBLCLK, () => {
        if (window.isDestroyed()) return
        const cursor = screen.getCursorScreenPoint()
        const bounds = window.getBounds()
        const x = cursor.x - bounds.x
        const y = cursor.y - bounds.y
        if (y <= ACTIONS_ZONE.height && x >= bounds.width - ACTIONS_ZONE.width) return
        close({ focusPlayer: true })
      })
    }

    loadPage(window)
    return window
  }

  function open(input: PipOpenInput): { ok: boolean; error?: string } {
    const url = typeof input?.url === 'string' ? input.url.trim() : ''
    // 只放行能播的协议：远程 http(s) 与本机的 cine-file（本机缓存包走 127.0.0.1 的 http）
    if (!url || !/^(https?:|cine-file:)/i.test(url)) {
      return { ok: false, error: 'INVALID_INPUT' }
    }
    const position = Number(input?.position)
    lastPosition = Number.isFinite(position) && position > 0 ? position : 0
    notifyOnClose = true
    payload = {
      url,
      type: input?.type === 'auto' ? 'auto' : 'm3u8',
      title:
        typeof input?.title === 'string' && input.title.trim() ? input.title.trim() : '正在播放',
      episode: typeof input?.episode === 'string' ? input.episode.trim() : undefined,
      position: lastPosition,
      token: ++token
    }

    if (!pipWindow || pipWindow.isDestroyed()) {
      pipWindow = create()
      return { ok: true }
    }
    pipWindow.showInactive()
    pipWindow.webContents.send('pip:load', payload)
    return { ok: true }
  }

  function close(input: PipCloseInput = {}): void {
    const position = Number(input.position)
    if (Number.isFinite(position) && position > 0) lastPosition = position
    notifyOnClose = input.notify !== false
    if (pipWindow && !pipWindow.isDestroyed()) {
      pipWindow.close()
    } else {
      // 已经没有窗口了：别把这次的静默标记留给下一次
      notifyOnClose = true
    }
    if (input.focusPlayer) options.onReturn?.()
  }

  ipcMain.handle('pip:open', (_event, input: PipOpenInput) => {
    if (!input || typeof input !== 'object') return { ok: false, error: 'INVALID_INPUT' }
    return open(input)
  })
  ipcMain.handle('pip:close', (_event, input: PipCloseInput) => {
    close(input && typeof input === 'object' ? input : {})
  })
  // 画中画页挂载时取当前载荷：窗口是复用的，可能已经被推到第 N 条
  ipcMain.handle('pip:payload', () => payload)
  // 小窗里的播放位置：窗口被 Alt+F4 之类关掉时只能靠它把进度带回去
  ipcMain.on('pip:position', (_event, value: unknown) => {
    const position = Number(value)
    if (Number.isFinite(position) && position >= 0) lastPosition = position
  })

  return {
    open,
    close,
    isOpen: () => Boolean(pipWindow && !pipWindow.isDestroyed()),
    webContentsId: () => (pipWindow && !pipWindow.isDestroyed() ? pipWindow.webContents.id : null)
  }
}
