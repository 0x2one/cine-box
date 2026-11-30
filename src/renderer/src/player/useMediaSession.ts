import { useEffect } from 'react'

/**
 * 系统媒体控制（C-07）：把独立播放窗接到 `navigator.mediaSession` 上，
 * 键盘媒体键、Windows 系统媒体面板（SMTC）、macOS 控制中心就能控制这一窗的播放。
 *
 * - 曲目信息（片名 / 集名 / 封面）跟着当前集走，切集、换线路、换片都重新写一次。
 * - `play` / `pause` / `previoustrack` / `nexttrack` / `seekbackward` / `seekforward` /
 *   `seekto` / `stop` 八个动作都接到调用方给的播放器方法上，Play / Pause 同时同步
 *   `playbackState`；上一集 / 下一集在本线路里到头时把 handler 置 null，系统面板上的按钮
 *   直接变灰，而不是点了没反应。
 * - 进度用 `setPositionState` 每 5 秒同步一次：duration / position 必须先检查成有限值并夹到
 *   `[0, duration]`，再包一层 try/catch —— 起播阶段时长还没出来，直接写会抛 TypeError。
 * - 关窗 / 卸载时把 handler、metadata、playbackState 全部收干净，否则系统媒体面板会留着一张
 *   已经关掉的播放页卡片。
 *
 * 这里不挂任何 keydown 监听：ArtPlayer 自带的方向键 / 空格热键照旧，媒体键走的是系统这一路。
 */

/** 系统面板上的曲目信息 */
export interface MediaSessionTrack {
  /** 片名 */
  title: string
  /** 集名；单集 / 本机文件时是文件名这类来源名 */
  artist: string
  /** 封面地址：只接受 http(s) 远程地址，拿不到就不传（artwork 传空数组） */
  artwork?: string
}

/** 播放位置快照：进度状态与 seek 都从这里读 */
export interface MediaSessionPosition {
  currentTime: number
  duration: number
  /** 倍速：系统面板按它换算剩余时间 */
  playbackRate: number
}

export interface UseMediaSessionOptions {
  /** 当前曲目：null 表示还没起播 / 播放失败，此时不往系统面板上放任何东西 */
  track: MediaSessionTrack | null
  /** 同一线路里还有没有上一集：没有就把 previoustrack 的 handler 置 null */
  hasPrevious: boolean
  /** 同一线路里还有没有下一集：没有就把 nexttrack 的 handler 置 null */
  hasNext: boolean
  onPrevious: () => void
  onNext: () => void
  /** 播放 / 暂停：就是 ArtPlayer 的 play / pause */
  onPlay: () => void
  onPause: () => void
  /** 跳转到指定秒数（调用方不再二次夹取，这里已经按 duration 夹好了） */
  onSeek: (seconds: number) => void
  /** 当前播放位置；播放器还没建好时返回 null */
  position: () => MediaSessionPosition | null
  /** 现在是不是在播（暂停 / 播完都算不在播） */
  playing: () => boolean
  /** 订阅播放 / 暂停事件：播放器自己的控制条、键盘热键、投屏 / 画中画都会经过它 */
  subscribePlaying: (listener: (playing: boolean) => void) => () => void
}

/** 系统面板上的「专辑」：所有播放页都是这一部应用 */
const ALBUM = '映盒影院'
/** 进度同步间隔：系统面板的进度条不需要逐帧刷新，5 秒一次足够，也避开起播阶段的非法值 */
const POSITION_INTERVAL_MS = 5000
/** 快退 / 快进的默认步长（秒）：媒体键没给 seekOffset 时用它 */
const DEFAULT_SEEK_OFFSET = 10
/** 这一窗要接的八个媒体动作：注册与清理都按这张表来，少写一个就会在关窗后留下野 handler */
const ACTIONS: MediaSessionAction[] = [
  'play',
  'pause',
  'previoustrack',
  'nexttrack',
  'seekbackward',
  'seekforward',
  'seekto',
  'stop'
]

/** 老 Chromium / 非安全上下文里没有这个 API：没有就什么都不做，本地播放不受影响 */
function mediaSession(): MediaSession | null {
  if (typeof navigator === 'undefined') return null
  return navigator.mediaSession ?? null
}

/** 注册 / 摘掉一个动作：个别平台不支持某个动作时会抛 NotSupportedError，跳过它就行 */
function setAction(
  session: MediaSession,
  action: MediaSessionAction,
  handler: MediaSessionActionHandler | null
): void {
  try {
    session.setActionHandler(action, handler)
  } catch {
    // 这个动作在当前系统上不可用（例如部分 Linux 桌面），别的动作照常注册
  }
}

/** 把八个动作全部摘掉：加载中、切集换片与关窗都靠它收尾 */
function clearActions(session: MediaSession): void {
  for (const action of ACTIONS) setAction(session, action, null)
}

/**
 * 把当前进度写给系统面板。
 * duration 必须是有限正数、position 必须落在 `[0, duration]`，否则浏览器直接抛 TypeError；
 * 时长还没出来（刚起播 / 播放失败 / 直播流）时清掉进度，别让面板上留着上一集的进度条。
 */
function syncPosition(at: MediaSessionPosition | null): void {
  const session = mediaSession()
  if (!session) return
  try {
    const duration = at && Number.isFinite(at.duration) && at.duration > 0 ? at.duration : 0
    if (duration <= 0) {
      // 不传参数等于清空：系统面板上的进度条跟着收起来
      session.setPositionState()
      return
    }
    const current = at && Number.isFinite(at.currentTime) ? at.currentTime : 0
    const rate = at && Number.isFinite(at.playbackRate) && at.playbackRate > 0 ? at.playbackRate : 1
    session.setPositionState({
      duration,
      position: Math.min(Math.max(0, current), duration),
      playbackRate: rate
    })
  } catch {
    // 进度写不进去不影响播放，面板上的进度条停在上一次的位置就行
  }
}

/** 快退 / 快进的步长：媒体键给了正的 seekOffset 就用它，否则退回 10 秒 */
function seekOffsetOf(details: MediaSessionActionDetails): number {
  const value = details.seekOffset
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_SEEK_OFFSET
}

/** 构造 MediaMetadata：封面不合法时退回只有文字的一份，环境不支持就返回 null */
function buildMetadata(track: MediaSessionTrack, artwork: MediaImage[]): MediaMetadata | null {
  try {
    return new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: ALBUM,
      artwork
    })
  } catch {
    // 封面地址不合法（协议不认识 / 中间带空格）时 MediaMetadata 会抛错：退回只有文字的一份
    if (artwork.length === 0) return null
    try {
      return new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: ALBUM,
        artwork: []
      })
    } catch {
      // 连 MediaMetadata 都没有（很老的 Chromium）：系统媒体控制整块跳过，播放不受影响
      return null
    }
  }
}

/** 当前集 / 片名 / 封面变化时重写 metadata；切集、换线路、打开新视频都会走到这里 */
function applyMetadata(track: MediaSessionTrack): void {
  const session = mediaSession()
  if (!session) return
  // 封面只认 http(s) 远程地址（详情里可能是空串 / 相对路径），拿不到就传空数组
  const metadata = buildMetadata(track, track.artwork ? [{ src: track.artwork }] : [])
  if (metadata) session.metadata = metadata
}

export function useMediaSession(options: UseMediaSessionOptions): void {
  const {
    track,
    hasPrevious,
    hasNext,
    onPrevious,
    onNext,
    onPlay,
    onPause,
    onSeek,
    position,
    playing,
    subscribePlaying
  } = options

  // 曲目信息：album 固定「映盒影院」，title / artist / artwork 跟着当前集走
  useEffect(() => {
    const session = mediaSession()
    if (!session) return
    if (!track) {
      // 没东西可播（还在加载 / 播放失败）：卡片、进度、播放状态一起收掉，
      // 只剩关窗时那一轮彻底清理见最后一个 effect
      session.metadata = null
      session.playbackState = 'none'
      syncPosition(null)
      return
    }
    applyMetadata(track)
  }, [track])

  // 八个动作：媒体键（键盘 / 系统面板 / 蓝牙耳机）都从这里进播放器
  useEffect(() => {
    const session = mediaSession()
    if (!session) return
    if (!track) {
      // 还没起播：把上一集的 handler 摘掉，媒体键不该控制一个没有画面的窗口
      clearActions(session)
      return
    }

    /** 相对当前位置跳一段（快退 / 快进） */
    const seekBy = (delta: number): void => {
      const at = position()
      if (!at) return
      const duration = Number.isFinite(at.duration) && at.duration > 0 ? at.duration : 0
      const base = Number.isFinite(at.currentTime) ? at.currentTime : 0
      const target = Math.max(0, duration > 0 ? Math.min(base + delta, duration) : base + delta)
      onSeek(target)
      // 系统面板的进度条立刻跟到新位置，不用等下一次 5 秒同步
      syncPosition({ ...at, currentTime: target })
    }

    setAction(session, 'play', (): void => {
      onPlay()
      session.playbackState = 'playing'
    })
    setAction(session, 'pause', (): void => {
      onPause()
      session.playbackState = 'paused'
    })
    // 本线路的第一集 / 最后一集：把 handler 置 null，系统面板上的上一集 / 下一集直接变灰
    setAction(session, 'previoustrack', hasPrevious ? onPrevious : null)
    setAction(session, 'nexttrack', hasNext ? onNext : null)
    setAction(session, 'seekbackward', (details): void => {
      seekBy(-seekOffsetOf(details))
    })
    setAction(session, 'seekforward', (details): void => {
      seekBy(seekOffsetOf(details))
    })
    setAction(session, 'seekto', (details): void => {
      const target = details.seekTime
      if (typeof target !== 'number' || !Number.isFinite(target)) return
      const at = position()
      const duration = at && Number.isFinite(at.duration) && at.duration > 0 ? at.duration : 0
      const clamped = Math.max(0, duration > 0 ? Math.min(target, duration) : target)
      onSeek(clamped)
      if (at) syncPosition({ ...at, currentTime: clamped })
    })
    setAction(session, 'stop', (): void => {
      // 系统面板上的「停止」：暂停并回到开头，再按播放就是从第 1 秒开始
      onPause()
      onSeek(0)
      syncPosition(null)
      session.playbackState = 'paused'
    })

    return () => clearActions(session)
  }, [track, hasPrevious, hasNext, onPrevious, onNext, onPlay, onPause, onSeek, position])

  // 播放 / 暂停状态：播放器自己的控制条、键盘热键、投屏 / 画中画都会改变它，统一从播放器事件同步
  useEffect(() => {
    if (!track) return
    const session = mediaSession()
    if (!session) return
    const apply = (value: boolean): void => {
      session.playbackState = value ? 'playing' : 'paused'
    }
    // 先按当前状态写一次：切集后新播放器还没起播时是 paused，面板上的暂停按钮才是对的
    apply(playing())
    return subscribePlaying(apply)
  }, [track, playing, subscribePlaying])

  // 进度：切集 / 起播立刻同步一次，之后每 5 秒一次
  useEffect(() => {
    if (!track) return
    syncPosition(position())
    const timer = window.setInterval(() => syncPosition(position()), POSITION_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [track, position])

  // 关窗 / 换片卸载：handler、metadata、playbackState 全部收干净。
  // 直接关播放窗时渲染进程会被销毁，React 不保证走卸载流程，所以再挂一次 pagehide 兜底。
  useEffect(() => {
    const reset = (): void => {
      const session = mediaSession()
      if (!session) return
      clearActions(session)
      session.metadata = null
      session.playbackState = 'none'
    }
    window.addEventListener('pagehide', reset)
    return () => {
      window.removeEventListener('pagehide', reset)
      reset()
    }
  }, [])
}
