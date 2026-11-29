import { BrowserWindow, ipcMain, screen, shell } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'

/** 连播队列里的一项：一次播多个视频（收藏页 / 搜索结果「连播」） */
export interface PlayerQueueItem {
  videoId: number
  title: string
}

/** 渲染层点某一集时传给播放窗的信息：详情由播放页自己按 videoId 取 */
export interface PlayerOpenInput {
  /** 库里的视频 id；本机下载文件播放时留空，改传 fileUrl */
  videoId?: number
  /** 优先起播的来源（VideoDetailSource.id），不传就用第一个能播的来源 */
  sourceId?: number
  /** 来源里的线路下标（playLines 原始下标） */
  lineIndex?: number
  /** 线路里的集数下标（episodes 原始下标） */
  episodeIndex?: number
  /** 详情加载前先显示的片名 / 集数，避免窗口白一下 */
  title?: string
  episodeName?: string
  /**
   * 起播位置（秒）：续播用。播放页在 loadedmetadata 后 seek，
   * 小于 5 秒或离结尾不足 10 秒时不跳（当作从头播）。
   */
  startTime?: number
  /** 连播队列（A-09）：从收藏 / 搜索结果一次播多个视频 */
  queue?: PlayerQueueItem[]
  /** 当前播的是队列里的第几项 */
  queueIndex?: number
  /**
   * 本机文件（下载中心）：cine-file:// 地址，由主进程解析记录后填入。
   * 渲染层的 player:open 不接受这两个字段，只有 downloads:play 会传。
   */
  fileUrl?: string
  /** 本机文件名，详情加载前先当标题用 */
  fileName?: string
  /**
   * fileUrl 是离线缓存包里的 m3u8（下载中心 / 播放页优先缓存）：
   * 播放页按 HLS 处理，而不是当普通视频文件原生播放。
   */
  hls?: boolean
  /**
   * 缓存记录 id（只有 downloads:play 会传）：本机播放页据此投屏。
   * player:open 的白名单不接受这个字段，渲染层不能借它投任意记录。
   */
  downloadId?: string
}

export interface PlayerPayload extends PlayerOpenInput {
  /** 每次打开都递增：播放页靠它重新取详情、重新起播 */
  token: number
}

/** 队列状态：玩家面板的「队列」tab 与播完自动下一项都用它 */
export interface PlayerQueueState {
  items: PlayerQueueItem[]
  index: number
}

export interface PlayerOpenResult {
  ok: boolean
  /** INVALID_INPUT：videoId 不合法；QUEUE_END：队列已经播完 */
  error?: string
}

/**
 * 播放窗的固定底色：播放页固定深色（不跟主窗口明暗模式），
 * 取默认配色的深色 bg。渲染层换配色时只改播放页里的 CSS 变量，
 * 窗口底色保持这个值，避免刚打开时闪一下别的颜色。
 */
const PLAYER_BG = '#0c0f13'

/**
 * 独立播放窗口。
 *
 * 只保留一个窗口：再点别的集数时把新载荷推给已经打开的窗口，不堆一屏播放器。
 * 窗口是无边框 + 固定暗色底，标题栏由播放页自己画；配色只跟主窗口的深色那一份走。
 */
export function createPlayerWindowManager(options: {
  preload: string
  icon: string
  /** 播放窗关闭：投屏会话要跟着结束，不然电视会一直播下去 */
  onClosed?: () => void
  /**
   * 「打开视频时自动续播」（设置 › 播放）开启时由主进程补上起播位置。
   * 普通卡片入口（推荐 / 找片看 / 搜索 / 收藏）不带 startTime，就靠它决定要不要续播。
   */
  resumeFor?: (videoId: number) => {
    startTime: number
    sourceId?: number
    lineIndex?: number
    episodeIndex?: number
    episodeName?: string
  } | null
}): {
  open: (input: PlayerOpenInput) => PlayerOpenResult
  /** 播完自动下一项：队列里还有就推下一部 */
  next: () => PlayerOpenResult
  /** 队列面板：播放指定项 */
  playQueueItem: (index: number) => PlayerOpenResult
  /** 队列面板：移除一项 */
  removeQueueItem: (index: number) => PlayerQueueState
  /** 队列面板：清空 */
  clearQueue: () => PlayerQueueState
  /** 当前载荷的 token：观看进度上报靠它丢弃过期会话 */
  token: () => number
  /** 画中画关闭：把位置交回播放页，由它 seek 后继续播 */
  notifyPipClosed: (position: number) => void
  /** 「回到播放器」：把播放窗拉到前面 */
  focus: () => void
} {
  let playerWindow: BrowserWindow | null = null
  let payload: PlayerPayload | null = null
  let token = 0
  /** 连播队列：只留在主进程，播放页重挂载（token 变化）也不会丢 */
  let queue: PlayerQueueItem[] = []
  let queueIndex = 0
  /** 主窗口当前的强调色与配色：播放窗创建后取一次，之后主窗口每次切换都转发过去 */
  let appearance: PlayerAppearance | null = null

  function rendererUrl(): string | null {
    const url = process.env['ELECTRON_RENDERER_URL']
    return is.dev && url ? url.replace(/\/$/, '') : null
  }

  function loadPage(window: BrowserWindow): void {
    const url = rendererUrl()
    if (url) {
      void window.loadURL(`${url}/player.html`)
    } else {
      void window.loadFile(join(__dirname, '../renderer/player.html'))
    }
  }

  function create(): BrowserWindow {
    const winOptions: Electron.BrowserWindowConstructorOptions = {
      width: 1200,
      height: 800,
      minWidth: 900,
      minHeight: 560,
      show: false,
      autoHideMenuBar: true,
      // 任务栏 / 窗口图标：Windows、Linux 生效
      icon: options.icon,
      title: '映盒影院 · 播放',
      // 首帧之前就是播放页的深色底，不会先闪一下主窗口的配色
      backgroundColor: PLAYER_BG,
      webPreferences: {
        preload: options.preload,
        sandbox: false,
        // 播放源都在第三方 CDN 上，m3u8 / 分片未必带 CORS 头。播放窗只加载本地页面，
        // 脚本仍受 CSP 的 script-src 'self' 限制（拿不到远程 HTML / JS），
        // 这里放开同源策略只是为了 hls.js 能拉到流。
        webSecurity: false,
        // 点开播放窗就是一次明确的播放动作，不用再让用户点一下播放按钮
        autoplayPolicy: 'no-user-gesture-required'
      }
    }
    if (process.platform === 'darwin') {
      // macOS 保留原生红绿灯，其余内容由播放页自绘
      winOptions.titleBarStyle = 'hiddenInset'
      winOptions.trafficLightPosition = { x: 15, y: 15 }
    } else {
      winOptions.frame = false
    }

    const window = new BrowserWindow(winOptions)

    window.on('ready-to-show', () => {
      window.show()
    })

    window.on('closed', () => {
      if (playerWindow === window) playerWindow = null
      try {
        options.onClosed?.()
      } catch {
        // 投屏服务已经销毁时忽略
      }
    })

    window.on('maximize', () => {
      window.webContents.send('window:maximize-change', true)
    })

    window.on('unmaximize', () => {
      window.webContents.send('window:maximize-change', false)
    })

    if (process.platform === 'win32') {
      // 无边框窗口补回「双击标题栏最大化」：只认标题栏那一条，并避开右侧操作区
      const WM_LBUTTONDBLCLK = 0x0203
      const TITLE_BAR_HEIGHT = 46
      // 右侧操作区（强制刷新 30 + 分隔线 13 + 三个窗口按钮 138 + 间距，实测约 185）再留一点余量：
      // 双击它们不应改变窗口状态
      const ACTIONS_ZONE_WIDTH = 200
      window.hookWindowMessage(WM_LBUTTONDBLCLK, () => {
        if (window.isDestroyed()) return
        const cursor = screen.getCursorScreenPoint()
        const bounds = window.getBounds()
        const inTitleBar = cursor.y >= bounds.y && cursor.y <= bounds.y + TITLE_BAR_HEIGHT
        const inDragZone =
          cursor.x >= bounds.x && cursor.x <= bounds.x + bounds.width - ACTIONS_ZONE_WIDTH
        if (!inTitleBar || !inDragZone) return
        if (window.isMaximized()) {
          window.unmaximize()
        } else {
          window.maximize()
        }
      })
    }

    window.webContents.setWindowOpenHandler((details) => {
      void shell.openExternal(details.url)
      return { action: 'deny' }
    })

    loadPage(window)
    return window
  }

  /** 队列不超过 200 项，防止渲染层一次推一个巨大的数组 */
  function normalizeQueue(value: unknown): PlayerQueueItem[] | null {
    if (value === undefined) return null
    if (!Array.isArray(value)) return []
    const items: PlayerQueueItem[] = []
    for (const entry of value) {
      if (!entry || typeof entry !== 'object') continue
      const videoId = Number((entry as PlayerQueueItem).videoId)
      if (!Number.isInteger(videoId) || videoId <= 0) continue
      const title = (entry as PlayerQueueItem).title
      items.push({ videoId, title: typeof title === 'string' ? title.slice(0, 200) : '' })
      if (items.length >= 200) break
    }
    return items
  }

  function queueState(): PlayerQueueState {
    return { items: [...queue], index: queueIndex }
  }

  function sendQueue(): void {
    if (!playerWindow || playerWindow.isDestroyed()) return
    playerWindow.webContents.send('player:queue', queueState())
  }

  /**
   * 打开（或复用）播放窗。
   * keepQueue 是给队列自己的「下一项」用的：不放新队列也不清空。
   */
  function open(input: PlayerOpenInput, keepQueue = false): PlayerOpenResult {
    const fileUrl = typeof input?.fileUrl === 'string' ? input.fileUrl.trim() : ''
    const isLocal = fileUrl.length > 0
    const videoId = Number(input?.videoId)
    // 二选一：要么是库里的视频，要么是下载到本机的文件
    if (!isLocal && (!Number.isInteger(videoId) || videoId <= 0)) {
      return { ok: false, error: 'INVALID_INPUT' }
    }

    const toIndex = (value: unknown): number | undefined => {
      const index = Number(value)
      return Number.isInteger(index) && index >= 0 ? index : undefined
    }

    const toSeconds = (value: unknown): number | undefined => {
      const seconds = Number(value)
      return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
    }

    // 队列：带了就整份替换，没带且不是队列内部的推进就清空（普通点播不该继承上一条队列）
    const nextQueue = normalizeQueue(input?.queue)
    if (nextQueue) {
      queue = nextQueue
      const wanted = Number(input?.queueIndex)
      queueIndex =
        queue.length === 0
          ? 0
          : Math.min(
              Math.max(Number.isInteger(wanted) ? wanted : 0, 0),
              Math.max(0, queue.length - 1)
            )
    } else if (!keepQueue) {
      queue = []
      queueIndex = 0
    }

    // 续播：普通入口不带 startTime，由「打开视频时自动续播」开关决定（resumeFor 内部判设置）
    let resume: ReturnType<NonNullable<typeof options.resumeFor>> = null
    if (!isLocal && toSeconds(input?.startTime) === undefined) {
      try {
        resume = options.resumeFor?.(videoId) ?? null
      } catch {
        resume = null
      }
    }

    const startTime = toSeconds(input?.startTime) ?? resume?.startTime
    payload = isLocal
      ? {
          fileUrl,
          hls: input?.hls === true,
          downloadId: typeof input?.downloadId === 'string' ? input.downloadId : undefined,
          fileName: typeof input?.fileName === 'string' ? input.fileName : undefined,
          title: typeof input?.title === 'string' ? input.title : undefined,
          episodeName: typeof input?.episodeName === 'string' ? input.episodeName : undefined,
          token: ++token
        }
      : {
          videoId,
          sourceId: toIndex(input?.sourceId) ?? resume?.sourceId,
          lineIndex: toIndex(input?.lineIndex) ?? resume?.lineIndex,
          episodeIndex: toIndex(input?.episodeIndex) ?? resume?.episodeIndex,
          title: typeof input?.title === 'string' ? input.title : undefined,
          episodeName:
            typeof input?.episodeName === 'string' ? input.episodeName : resume?.episodeName,
          startTime,
          queue: queue.length > 0 ? [...queue] : undefined,
          queueIndex: queue.length > 0 ? queueIndex : undefined,
          token: ++token
        }

    if (!playerWindow || playerWindow.isDestroyed()) {
      // 窗口创建后由播放页主动取 payload，这里不用等 load 完再发
      playerWindow = create()
      return { ok: true }
    }

    if (playerWindow.isMinimized()) playerWindow.restore()
    playerWindow.show()
    playerWindow.focus()
    playerWindow.webContents.send('player:load', payload)
    return { ok: true }
  }

  /** 播完自动下一项：队列里还有就切过去；没有就返回 QUEUE_END，由播放页停在最后一集 */
  function next(): PlayerOpenResult {
    if (queueIndex + 1 >= queue.length) return { ok: false, error: 'QUEUE_END' }
    queueIndex += 1
    const item = queue[queueIndex]
    return open({ videoId: item.videoId, title: item.title, queue, queueIndex }, true)
  }

  /** 队列面板点某一项：直接播它（队列位置跟着同步） */
  function playQueueItem(index: number): PlayerOpenResult {
    const position = Number(index)
    if (!Number.isInteger(position) || position < 0 || position >= queue.length) {
      return { ok: false, error: 'INVALID_INPUT' }
    }
    queueIndex = position
    const item = queue[position]
    return open({ videoId: item.videoId, title: item.title, queue, queueIndex }, true)
  }

  function removeQueueItem(index: number): PlayerQueueState {
    const position = Number(index)
    if (Number.isInteger(position) && position >= 0 && position < queue.length) {
      queue.splice(position, 1)
      if (position < queueIndex) queueIndex -= 1
      queueIndex = Math.min(queueIndex, Math.max(0, queue.length - 1))
    }
    sendQueue()
    return queueState()
  }

  function clearQueue(): PlayerQueueState {
    queue = []
    queueIndex = 0
    sendQueue()
    return queueState()
  }

  ipcMain.handle('player:open', (_event, input: PlayerOpenInput) => {
    if (!input || typeof input !== 'object') return { ok: false, error: 'INVALID_INPUT' }
    // 白名单式转交：渲染层不能借 player:open 播任意本地文件（本机文件只走 downloads:play）
    return open({
      videoId: input.videoId,
      sourceId: input.sourceId,
      lineIndex: input.lineIndex,
      episodeIndex: input.episodeIndex,
      title: input.title,
      episodeName: input.episodeName,
      startTime: input.startTime,
      queue: input.queue,
      queueIndex: input.queueIndex
    })
  })
  // 队列操作：播放页的「队列」面板与播完自动下一项
  ipcMain.handle('player:next', () => next())
  ipcMain.handle('player:queue:play', (_event, index: number) => playQueueItem(index))
  ipcMain.handle('player:queue:remove', (_event, index: number) => removeQueueItem(index))
  ipcMain.handle('player:queue:clear', () => clearQueue())
  // 播放页挂载时取当前载荷：窗口是复用的，可能已经被推到第 N 集
  ipcMain.handle('player:payload', () => payload)

  // 外观中转：主窗口应用主题后推过来，播放窗挂载时再取一次
  ipcMain.handle('appearance:get', () => appearance)
  ipcMain.handle('appearance:set', (_event, value: PlayerAppearance) => {
    if (!value) return
    appearance = {
      accent: typeof value.accent === 'string' && value.accent ? value.accent : 'cine',
      // 配色 key 由渲染层定义，主进程只做透传；播放页查不到会回落到默认色板
      theme: typeof value.theme === 'string' && value.theme ? value.theme : 'mist'
    }
    if (playerWindow && !playerWindow.isDestroyed()) {
      // 播放页固定深色底，只把强调色与配色转给已打开的播放窗，不需要重新打开
      playerWindow.setBackgroundColor(PLAYER_BG)
      playerWindow.webContents.send('appearance:change', appearance)
    }
  })

  return {
    open,
    next,
    playQueueItem,
    removeQueueItem,
    clearQueue,
    token: () => token,
    /** 画中画关闭：把位置交回播放页，由它 seek 后继续播 */
    notifyPipClosed: (position: number) => {
      if (!playerWindow || playerWindow.isDestroyed()) return
      playerWindow.webContents.send('pip:closed', { position })
    },
    /** 「回到播放器」：把播放窗拉到前面 */
    focus: () => {
      if (!playerWindow || playerWindow.isDestroyed()) return
      if (playerWindow.isMinimized()) playerWindow.restore()
      playerWindow.show()
      playerWindow.focus()
    }
  }
}
