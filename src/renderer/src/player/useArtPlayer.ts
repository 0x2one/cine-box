import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import Artplayer from 'artplayer'
import Hls from 'hls.js'

const VOLUME_KEY = 'player-volume'
const MUTED_KEY = 'player-muted'

/**
 * 倍速 / 画面比例（C-03）只记在「这一次播放会话」里：播放窗不关，换集、换线路（含在线 ↔
 * 本机缓存）都沿用上次的值；从主界面打开另一部片时播放页按 `payload.token` 整块重挂载，
 * 这里的 ref 跟着回到默认值，所以故意不写 localStorage ——「换片恢复默认」本身就是需求。
 */
const DEFAULT_RATE = 1
const DEFAULT_ASPECT: Artplayer['aspectRatio'] = 'default'

/**
 * 控制条「选集」的图标：列表造型的 22×22 SVG。
 * 22×22 跟 ArtPlayer 自带图标一致，外层会套 `.art-icon`，尺寸 / 悬停 / 按压缩放都走它自己的样式。
 */
const EPISODES_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24">' +
  '<circle cx="4" cy="6.5" r="1.6"/>' +
  '<rect x="8" y="5.3" width="13" height="2.4" rx="0.4"/>' +
  '<circle cx="4" cy="12" r="1.6"/>' +
  '<rect x="8" y="10.8" width="13" height="2.4" rx="0.4"/>' +
  '<circle cx="4" cy="17.5" r="1.6"/>' +
  '<rect x="8" y="16.3" width="13" height="2.4" rx="0.4"/>' +
  '</svg>'

/**
 * 控制条「缓存本集」的图标：一根下箭头落进托盘，和标题栏的下载图标同一造型。
 * 画布 22×22，墨迹横向 3.05–18.95、纵向 2.6–18.55，和 ArtPlayer 自带图标（齿轮 / 画中画 /
 * 全屏）一样宽，外层还会套 `.art-icon` 统一缩放。
 * 箭头（杆 3.8、头 14.4）比旧版粗一圈，托盘收成一道浅 U（14 宽、1.9 描边），墨迹重心落在
 * y≈11.4，和齿轮 / 画中画（10.9–11.4）齐平：旧版细箭头 + 又宽又深的托盘把重心压到 12.6，
 * 24px 下整颗图标看着比同行往下沉半格，上沿和下沿都跟旁边对不齐。
 * 托盘那条必须自己写 fill="none"：ArtPlayer 注入的 `.art-video-player svg{fill:…}`
 * 会盖掉 `<svg fill="none">` 上的表现属性，path 一被填实，箭头就成了实心三角、
 * 托盘成了实心横条，比旁边的图标高出一截，看着不在同一条线上。
 */
const CACHE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22">' +
  '<path d="M9.1 2.6h3.8v6.2H18.2L11 14.5 3.8 8.8H9.1z" fill="currentColor"/>' +
  '<path d="M4 15.9v.3a1.4 1.4 0 0 0 1.4 1.4h11.2a1.4 1.4 0 0 0 1.4-1.4v-.3" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>' +
  '</svg>'

/**
 * 控制条「投屏」的图标：一块屏幕 + 左下角一个点和两道信号弧，和缓存 / 选集同一尺寸。
 * 画布 22×22，墨迹横向 1.6–20.4、纵向 3.2–18.8，和 ArtPlayer 自带图标（齿轮 / 画中画 /
 * 全屏）一样宽、一样上下居中，外层还会套 `.art-icon` 统一缩放。
 * 扇形圆心就落在屏幕外框的左下角，屏幕的左 / 下两条边在那里断开：弧线只朝屏幕内侧长，
 * 不会压在边框上（旧版两道弧画在完整屏幕上，24px 下左下角糊成一团，还比旁边高出一截）。
 * 屏幕那条描边必须自己写 fill="none"：ArtPlayer 注入的 `.art-video-player svg{fill:…}`
 * 会盖掉 `<svg fill="none">` 上的表现属性，一旦被填实，整块屏幕就成了白板。
 */
const CAST_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22">' +
  '<path d="M13.8 17.8H17.2A2.2 2.2 0 0 0 19.4 15.6V6.4A2.2 2.2 0 0 0 17.2 4.2H4.8A2.2 2.2 0 0 0 2.6 6.4V8.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M1.6 15.7A3.1 3.1 0 0 1 4.7 18.8Z" fill="currentColor"/>' +
  '<path d="M1.6 12.2A6.6 6.6 0 0 1 8.2 18.8L6.4 18.8A4.8 4.8 0 0 0 1.6 14Z" fill="currentColor"/>' +
  '<path d="M1.6 8.9A9.9 9.9 0 0 1 11.5 18.8L9.7 18.8A8.1 8.1 0 0 0 1.6 10.7Z" fill="currentColor"/>' +
  '</svg>'

/**
 * 控制条「快退 / 快进」的图标：一个粗箭头 + 秒数（`‹15` / `15›`），方向和秒数一眼都能读出来。
 * 画中画小窗的控制条只有 20px 图标，试过「圆环 + 15」「双箭头 + 15」，20px 下圆环会糊成一团、
 * 双箭头又挤，最后选了单箭头配数字。
 * 箭头那条 path 必须自己写 fill="none"：ArtPlayer 注入的 `.art-video-player svg{fill:…}`
 * 会盖掉 `<svg fill="none">` 上的表现属性，一被填实箭头就成了一块实心饼。
 */
const SEEK_BACK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24">' +
  '<path d="M7.8 5.6 2.8 12l5 6.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<text x="15.8" y="15.5" text-anchor="middle" font-size="10.4" font-weight="600" fill="currentColor">15</text>' +
  '</svg>'

const SEEK_FORWARD_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24">' +
  '<path d="M16.2 5.6 21.2 12l-5 6.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<text x="8.2" y="15.5" text-anchor="middle" font-size="10.4" font-weight="600" fill="currentColor">15</text>' +
  '</svg>'

function readVolume(): number {
  const stored = Number(localStorage.getItem(VOLUME_KEY))
  return Number.isFinite(stored) && stored >= 0 && stored <= 1 ? stored : 0.8
}

function readMuted(): boolean {
  return localStorage.getItem(MUTED_KEY) === '1'
}

export interface UseArtPlayerOptions {
  /** ArtPlayer 挂载的容器：由页面给尺寸，播放器自己铺满 */
  containerRef: RefObject<HTMLDivElement | null>
  /** 当前集的 m3u8 地址；切换时复用同一个播放器实例 */
  url?: string
  /**
   * 流类型：默认 m3u8（走 hls.js）；本机的 mp4 等直接文件传 'auto'，
   * 交给 <video> 原生解码，不走 HLS。
   */
  type?: 'm3u8' | 'auto'
  poster?: string
  /** 当前主题的强调色：进度条 / 控件 / 选中态跟主窗口一致 */
  accent: string
  onEnded?: () => void
  onError?: (message: string) => void
  /**
   * 控制条里的「选集」：开 / 关右侧剧集面板。
   * 参数是全屏状态：全屏时面板在播放器元素外面、根本看不见，所以那一下只能是「打开」，
   * 不能当成「再点一次收起」，否则退出全屏后会看不到侧栏。
   */
  onEpisodes?: (fromFullscreen: boolean) => void
  /** 有没有剧集面板：本机单文件播放没有，不挂「选集」按钮 */
  showEpisodes?: boolean
  /** 控制条「缓存本集」：不传就不挂这颗按钮（本机文件播放） */
  onCache?: () => void
  /** 控制条「投屏」：不传就不挂这颗按钮 */
  onCast?: () => void
  /** 控制条「截图」：不传就不挂这颗按钮（画中画小窗里没有这颗） */
  onScreenshot?: () => void
  /** 控制条「画中画」：不传就不挂这颗按钮（画中画小窗自己就不挂） */
  onPip?: () => void
  /**
   * 画中画小窗用：控制条只留播放 / 时间 / 音量 / 进度，
   * 不要全屏、画中画、设置、倍速、画面比例这些（480px 宽塞不下，也没意义）。
   */
  compact?: boolean
  /** 起播位置（秒）：画中画从主播放器切过去时接着播，而不是从 0 开始 */
  startAt?: number
  /**
   * 续播（A-03）用：起播位置小于 5 秒、或离结尾不足 10 秒时不跳，
   * 当作从头播（画中画不传这个，它总是要接着刚才的位置）。
   */
  startAtSkipNearEnd?: boolean
  /** 真正执行了起播 seek 后回调：播放页据此弹出「已从 12:34 继续播放」 */
  onStartAt?: (seconds: number) => void
  /**
   * 控制条右下的「快退 / 快进」步长（秒）：传 15 就挂这两颗按钮。
   * 主播放器靠键盘左右键，不用挂；画中画小窗没有键盘热键，才需要点得动。
   */
  seekStep?: number
}

/**
 * 控制条显隐（ArtPlayer 的 control 事件 / `art-control-show` 类）。
 * 播放页右缘那颗面板开合按钮要跟着控制条一起隐身，但它不在 React 的播放器状态里，
 * 所以这里只提供一次订阅，让按钮自己重渲染，不牵动整个播放会话。
 */
export interface PlayerControlsState {
  /** 控制条当前是否可见 */
  visible: () => boolean
  /** 现在是不是在播（只看暂停 / 播完；缓冲卡顿时仍算在播，那会儿控制条反而该照常收起） */
  playing: () => boolean
  /**
   * 直接收 / 放控制条。画中画小窗自己算空闲时间：ArtPlayer 只在指针不在控制条上时才自动收，
   * 小窗里指针常常正好停在控制条上，得由页面主动收起来。
   */
  show: (visible: boolean) => void
  /** 订阅显隐变化；播放器重建（重试 / 换集重建）后订阅仍然有效，不用重新挂 */
  subscribe: (listener: () => void) => () => void
}

export interface ArtPlayerHandle {
  /** 当前这集彻底放不出来时重建播放器 */
  retry: () => void
  /** 播放器右下角的轻提示（缓存入队 / 已缓存等） */
  notice: (text: string) => void
  /**
   * 同一集内部换源（在线流 → 本机缓存）：按当前进度原地切过去，不重建实例。
   * 播放中 / 倍速 / 画面比例由 ArtPlayer 的 switchQuality 自己接上；
   * 切不过去就回落到 fallbackUrl（一样保住进度），返回 false。
   * timeoutMs 默认 6s；在线流换源（强制刷新）可能更慢，调用方可以放宽。
   */
  switchSource: (nextUrl: string, fallbackUrl?: string, timeoutMs?: number) => Promise<boolean>
  /** 当前播放位置：切源前用来判断「是不是已经快播完了」；媒体会话还要读倍速 */
  position: () => { currentTime: number; duration: number; playbackRate: number } | null
  /**
   * 订阅播放 / 暂停状态变化（播放器控制条、键盘热键、投屏 / 画中画都会经过它）：
   * 系统媒体控制（C-07）用它同步 `navigator.mediaSession.playbackState`。
   * 监听表放在实例外面，播放器重建（重试 / 换集重建）后订阅仍然有效。
   */
  subscribePlaying: (listener: (playing: boolean) => void) => () => void
  /** 暂停本地播放（投屏开始时用，避免电视和电脑同时出声） */
  pause: () => void
  /** 恢复本地播放（停投后回到电脑继续看） */
  resume: () => void
  /** 跳转到指定秒数（停投时按电视位置续上） */
  seekTo: (seconds: number) => void
  /**
   * 画中画开始：本地暂停并把 HLS 的分片加载停掉。
   * 小窗播的就是同一路流，这边继续下分片只是白占带宽（画面由页面盖黑）。
   */
  suspend: () => void
  /** 画中画结束：恢复分片加载，按小窗带回来的位置继续 */
  restore: (seconds: number) => void
  /** 控制条显隐：面板收起时那颗开合按钮跟着它一起隐身 */
  controls: PlayerControlsState
  /** 全屏 HUD 的挂载点（播放器元素内部的一个 div，创建实例时挂上去） */
  hudHost: HTMLElement | null
  /**
   * 截图（C-04）：把当前画面按原始分辨率画进 canvas，返回 PNG data URL。
   * 还没起播（`videoWidth` 为 0）或 canvas 被跨域内容污染时返回 null，交给调用方提示。
   */
  capture: () => string | null
  /**
   * 播放器元素本身（`.art-video-player`）：截图提示要浮在它里面 ——
   * 全屏时只有它可见，`.player-stage` 里的兄弟节点（缓存 / 续播 chip）都会被挡掉。
   */
  playerHost: HTMLElement | null
}

/**
 * ArtPlayer + hls.js 的薄封装：
 * 拿到地址就建播放器，之后换集走 `switchUrl`（同一个实例，进度条 / 全屏这些状态都留着）；
 * 但「优先缓存」决策、线路切换会先取地址，`playUrl` 中间会空一帧，实例被销毁再重建一次，
 * 倍速 / 画面比例就是靠下面的 `rateRef` / `aspectRef` 在重建后补回去的（见 C-03）。
 */
export function useArtPlayer({
  containerRef,
  url,
  type = 'm3u8',
  poster,
  accent,
  onEnded,
  onError,
  onEpisodes,
  showEpisodes = true,
  onCache,
  onCast,
  onScreenshot,
  onPip,
  compact = false,
  startAt,
  startAtSkipNearEnd = false,
  onStartAt,
  seekStep
}: UseArtPlayerOptions): ArtPlayerHandle {
  const artRef = useRef<Artplayer | null>(null)
  const urlRef = useRef(url)
  const posterRef = useRef(poster)
  const accentRef = useRef(accent)
  const endedRef = useRef(onEnded)
  const errorRef = useRef(onError)
  const episodesRef = useRef(onEpisodes)
  const cacheRef = useRef(onCache)
  const castRef = useRef(onCast)
  const screenshotRef = useRef(onScreenshot)
  const pipRef = useRef(onPip)
  const typeRef = useRef(type)
  const showEpisodesRef = useRef(showEpisodes)
  /** 起播位置只在创建实例时用一次，之后换集 / 重试都不再套用 */
  const startAtRef = useRef(startAt)
  /** 这次会话是否已经尝试过起播 seek（重试重建时不再跳回老位置） */
  const startAppliedRef = useRef(false)
  /** 续播模式：太靠前 / 太靠后都不跳（见 startAtSkipNearEnd） */
  const startAtSkipRef = useRef(startAtSkipNearEnd)
  const onStartAtRef = useRef(onStartAt)
  /** 快退 / 快进的步长：创建实例时随按钮注册，之后不变 */
  const seekStepRef = useRef(seekStep)
  /**
   * 画中画期间本地这一路是「挂起」的：分片加载停了，任何把它播起来的尝试（点控制条、
   * 键盘热键、代码里调 play）都直接按回去——缓冲区还有几十秒，不拦的话能硬播一段再卡住。
   */
  const suspendedRef = useRef(false)
  /**
   * 已经交给播放器的地址。不能拿 art.url 比：hls.js 会把 video.src 换成 blob:，
   * 创建完那一刻 art.url 永远不等于 m3u8，直接比会把同一集再切一次。
   */
  const appliedRef = useRef<string | null>(null)
  /**
   * 本场会话记住的倍速 / 画面比例（C-03）：用户从设置面板、右键菜单调的都写回这里。
   * 只活在这一次挂载里 —— 换片（`payload.token` 变）时播放页整块重挂载，ref 自动回到默认值。
   */
  const rateRef = useRef(DEFAULT_RATE)
  const aspectRef = useRef<Artplayer['aspectRatio']>(DEFAULT_ASPECT)
  /** 控制条显隐的订阅者：监听表放在实例外面，播放器重建期间订阅不会丢 */
  const controlListenersRef = useRef<Set<() => void>>(new Set())
  /** 播放 / 暂停的订阅者（媒体会话用）：同样放在实例外面，重建后接着生效 */
  const playingListenersRef = useRef<Set<(playing: boolean) => void>>(new Set())
  const controls = useMemo<PlayerControlsState>(
    () => ({
      visible: () => artRef.current?.controls.show ?? false,
      // 只在「真的停下了」（暂停 / 播完）时算不播：卡顿缓冲时 art.playing 会变成 false，
      // 那时候控制条反而应该照常收起，不该一直挂在画面上
      playing: () => {
        const video = artRef.current?.video
        return Boolean(video && !video.paused && !video.ended)
      },
      show: (visible) => {
        const instance = artRef.current
        if (instance) instance.controls.show = visible
      },
      subscribe: (listener) => {
        const listeners = controlListenersRef.current
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    }),
    []
  )
  /**
   * 播放 / 暂停变化的订阅口：媒体会话据此同步系统面板上的播放状态。
   * 只转发事件，当前状态仍以 `controls.playing()` 为准，两边不会各存一份。
   */
  const subscribePlaying = useCallback((listener: (playing: boolean) => void) => {
    const listeners = playingListenersRef.current
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])
  /** 全屏 HUD 的挂载点：播放器建好之后才有 */
  const [hudHost, setHudHost] = useState<HTMLElement | null>(null)
  /** 播放器元素本身：截图提示要 portal 进它里面，全屏时才看得见（见 C-04） */
  const [playerHost, setPlayerHost] = useState<HTMLElement | null>(null)
  /** 重建计数：重试时 +1，让创建 effect 重跑 */
  const [generation, setGeneration] = useState(0)
  const hasUrl = Boolean(url)

  // 最新地址与回调同步进 ref：创建 effect 只跑一次，切集 / 换片时读到的必须是最新值
  useEffect(() => {
    urlRef.current = url
    posterRef.current = poster
    accentRef.current = accent
    endedRef.current = onEnded
    errorRef.current = onError
    episodesRef.current = onEpisodes
    cacheRef.current = onCache
    castRef.current = onCast
    screenshotRef.current = onScreenshot
    pipRef.current = onPip
    typeRef.current = type
    showEpisodesRef.current = showEpisodes
    startAtSkipRef.current = startAtSkipNearEnd
    onStartAtRef.current = onStartAt
    // 起播位置可能比播放器实例晚到（详情 / 选集先就绪才有地址），创建之前一直跟着 props 走；
    // 已经 seek 过（或判定不该跳）之后就不再套用，重试重建也不会跳回老位置
    if (startAt !== undefined && !startAppliedRef.current) startAtRef.current = startAt
  })

  useEffect(() => {
    const container = containerRef.current
    const firstUrl = urlRef.current
    if (!container || !firstUrl) return

    const instance = new Artplayer({
      container,
      url: firstUrl,
      // ArtPlayer 5 的 option 校验要求 poster 必须是 string：没有封面时传空串，
      // 不能留 undefined（下载中心播本机文件就是这种情况）
      poster: posterRef.current ?? '',
      // 本机文件（mp4 等）按扩展名交给原生 <video>，不走 hls.js
      type: typeRef.current === 'auto' ? 'auto' : 'm3u8',
      lang: 'zh-cn',
      theme: accentRef.current,
      autoplay: true,
      muted: readMuted(),
      volume: readVolume(),
      autoSize: false,
      autoMini: false,
      // 播放窗本身就是一个独立窗口，网页全屏会跟自绘标题栏打架，只保留原生全屏。
      // compact（画中画小窗）里全屏 / 设置 / 倍速 / 画面比例都没意义，只留最基础的控件。
      fullscreen: !compact,
      fullscreenWeb: false,
      // 画中画也换成自己的：浏览器的原生画中画顶部只会显示页面来源，改不了文案
      pip: false,
      setting: !compact,
      playbackRate: !compact,
      aspectRatio: !compact,
      screenshot: false,
      hotkey: !compact,
      // 控制条自动收起时不再在底部留一条细进度线
      miniProgressBar: false,
      backdrop: true,
      playsInline: true,
      airplay: false,
      // 关掉 ArtPlayer 自带的「上次看到 … 跳转播放」浮层（进度条上方那条提示）：
      // 续播位置已经由主进程的观看进度决定，startAt 会自己 seek 并在左上角提示
      //「已从 mm:ss 继续播放」，再叠一条按 localStorage 记忆的提示只会重复 / 打架
      autoPlayback: false,
      // 本机文件（mp4）用 crossorigin 取字节：webSecurity 恢复后 canvas 截图才不会被污染。
      // HLS 走 MSE，不需要这个属性。
      moreVideoAttr:
        typeRef.current === 'auto'
          ? { preload: 'auto', crossOrigin: 'anonymous' }
          : { preload: 'auto' },
      // 自定义图标挂在 ArtPlayer 的 icons 上，取出来是带 .art-icon 的元素
      icons: {
        episodes: EPISODES_ICON,
        cache: CACHE_ICON,
        cast: CAST_ICON
      },
      // 小窗只有 480px 宽，控制条整体收一档，不然进度条和按钮挤成一团
      cssVar: compact
        ? {
            '--art-control-height': '34px',
            '--art-control-icon-size': '20px',
            '--art-progress-height': '3px',
            '--art-border-radius': '6px'
          }
        : {
            '--art-control-height': '42px',
            '--art-control-icon-size': '24px',
            '--art-progress-height': '4px',
            '--art-border-radius': '6px'
          },
      customType: {
        m3u8(video, sourceUrl, art) {
          const previous = art.hls as Hls | undefined
          if (previous) previous.destroy()

          // 全屏时错误状态层会被全屏视频挡住，先退全屏再交给页面提示
          const fail = (message: string): void => {
            if (art.fullscreen) art.fullscreen = false
            errorRef.current?.(message)
          }

          if (Hls.isSupported()) {
            const hls = new Hls({
              enableWorker: true,
              backBufferLength: 60,
              maxBufferLength: 40,
              manifestLoadingMaxRetry: 2,
              levelLoadingMaxRetry: 3,
              fragLoadingMaxRetry: 4
            })
            let recovered = 0
            hls.loadSource(sourceUrl)
            hls.attachMedia(video)
            hls.on(Hls.Events.ERROR, (_event, data) => {
              if (!data.fatal) return
              // 网络 / 解码类的致命错误先就地恢复一次，真的救不回来再交给页面提示换线路
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR && recovered < 2) {
                recovered += 1
                hls.startLoad()
                return
              }
              if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recovered < 2) {
                recovered += 1
                hls.recoverMediaError()
                return
              }
              hls.destroy()
              fail('这条线路播放失败，换一条试试')
            })
            art.hls = hls
          } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            video.src = sourceUrl
          } else {
            fail('当前环境不支持 m3u8 播放')
          }
        }
      }
    })

    artRef.current = instance
    appliedRef.current = firstUrl

    /**
     * 换集 / 切源时这一路播放器经常会被整块重建（缓存决策、线路切换要先取地址，`playUrl`
     * 中间会空一帧：旧的 `.art-video-player` 整个摘掉再建一个新的），重建后按本场记住的
     * 倍速 / 画面比例恢复。
     *
     * 倍速不能只写 `video.playbackRate`：换源会触发媒体加载算法，规范里那一步会把
     * `playbackRate` 重置成 `defaultPlaybackRate`（默认 1），所以两个都要写——写
     * `defaultPlaybackRate` 之后加载完自己就是记住的值。走 video 元素而不是
     * `art.playbackRate` 也是因为后者每次都会弹「倍速: 1.5x」，换一集闪一下太吵。
     * 画面比例只能走 `art.aspectRatio`（它按容器尺寸算裁切），同样带一条提示，设完清掉。
     */
    if (rateRef.current !== DEFAULT_RATE) {
      instance.video.defaultPlaybackRate = rateRef.current
      instance.video.playbackRate = rateRef.current
      // 兜底：媒体加载结束再补一次（个别流在 canplay 前还会被重置）
      instance.once('video:canplay', () => {
        if (artRef.current !== instance) return
        instance.video.playbackRate = rateRef.current
      })
    }
    if (aspectRef.current !== DEFAULT_ASPECT) {
      instance.aspectRatio = aspectRef.current
      instance.notice.show = ''
    }

    // 设置面板 / 右键菜单改倍速、画面比例都经过这两个 setter，回写本场记忆
    instance.on('video:ratechange', () => {
      rateRef.current = instance.video.playbackRate
    })
    instance.on('aspectRatio', (ratio) => {
      aspectRef.current = ratio
    })

    // 控制条显隐：ArtPlayer 用 `art-control-show` 类表示，这里只把变化转发给订阅者
    const notifyControls = (): void => {
      for (const listener of controlListenersRef.current) listener()
    }
    instance.on('control', notifyControls)

    // 播放 / 暂停：媒体会话要据此同步系统面板上的状态（播放器重建后重新挂一遍）。
    // 播完也按「不在播」转发：系统面板会从播放切回暂停，按播放就是从结尾重来。
    const notifyPlaying = (): void => {
      const video = instance.video
      const playing = Boolean(video && !video.paused && !video.ended)
      for (const listener of playingListenersRef.current) listener(playing)
    }
    instance.on('video:play', notifyPlaying)
    instance.on('video:pause', notifyPlaying)
    instance.on('video:ended', notifyPlaying)

    // 全屏 HUD 的挂载点：全屏元素是播放器本身（ArtPlayer 直接 requestFullscreen `.art-video-player`），
    // 只能挂在它里面；`.player-stage` 里的兄弟节点全屏时一律看不见
    const hud = document.createElement('div')
    hud.className = 'player-hud'
    instance.template.$player.appendChild(hud)
    setHudHost(hud)
    setPlayerHost(instance.template.$player)

    // 右键菜单：ArtPlayer 会无条件加一条指向官网的版本项，这里摘掉，
    // 只保留倍速 / 画面比例 / 统计信息 / 关闭
    instance.contextmenu.remove('version')

    // 统计信息面板固定渲染六行，前两行是播放器版本和视频地址（blob: 串），
    // 播放页不需要；面板是 flex 纵向排列，删掉节点不会留下空位
    const infoItems = instance.template.$infoPanel.querySelectorAll('.art-info-item')
    for (let index = 0; index < 2; index += 1) infoItems[index]?.remove()

    // 控制条右侧的「选集」：只放图标（走 ArtPlayer 的 .art-icon，和自带控件同一套
    // 尺寸 / 悬停提亮 / 按压缩小）；全屏时先退全屏再打开面板（全屏下面板看不见，只开不关）
    if (showEpisodesRef.current) {
      instance.controls.add((art) => ({
        name: 'cinebox-episodes',
        html: art.icons.episodes,
        position: 'right',
        index: 25,
        tooltip: '选集',
        click: () => {
          // 直接调 document.exitFullscreen()：ArtPlayer 的 fullscreen setter 要等
          // video:loadedmetadata 才装上，内部也只是转调这个方法，直接用标准 API 更稳
          const fromFullscreen = Boolean(document.fullscreenElement)
          if (fromFullscreen) {
            void document.exitFullscreen().catch(() => {})
          } else if (instance.fullscreen) {
            instance.fullscreen = false
          }
          episodesRef.current?.(fromFullscreen)
        }
      }))
    }

    // 控制条「缓存本集」：只放图标，和「选集」同一套 .art-icon 样式
    if (cacheRef.current) {
      instance.controls.add((art) => ({
        name: 'cinebox-cache',
        html: art.icons.cache,
        position: 'right',
        index: 24,
        tooltip: '缓存本集',
        click: () => cacheRef.current?.()
      }))
    }

    // 控制条「截图」（C-04）：排在缓存左边，用 ArtPlayer 自带的相机图标（和其他控件同一套墨迹）
    if (screenshotRef.current) {
      instance.controls.add((art) => ({
        name: 'cinebox-shot',
        html: art.icons.screenshot,
        position: 'right',
        index: 23,
        tooltip: '截图',
        click: () => screenshotRef.current?.()
      }))
    }

    // 控制条「投屏」：打开设备列表 / 当前投屏状态
    if (castRef.current) {
      instance.controls.add((art) => ({
        name: 'cinebox-cast',
        html: art.icons.cast,
        position: 'right',
        index: 26,
        tooltip: '投屏',
        click: () => castRef.current?.()
      }))
    }

    // 控制条「画中画」：开应用自己的置顶小窗（不用浏览器的原生画中画，那颗来源标签改不了）
    if (pipRef.current && !compact) {
      instance.controls.add((art) => ({
        name: 'cinebox-pip',
        html: art.icons.pip,
        position: 'right',
        index: 27,
        tooltip: '画中画',
        click: () => pipRef.current?.()
      }))
    }

    // 从主播放器切进画中画时接着播：等元数据到了再 seek，早了会被 clamp 回 0。
    // 续播（A-03）还要看时长：太靠前 / 离结尾不足 10 秒就不跳，当作从头播。
    const startFrom = startAtRef.current ?? 0
    if (startFrom > 1) {
      instance.once('video:loadedmetadata', () => {
        if (artRef.current !== instance) return
        startAppliedRef.current = true
        startAtRef.current = undefined
        const duration = Number(instance.duration)
        if (startAtSkipRef.current) {
          if (startFrom < 5) return
          if (Number.isFinite(duration) && duration > 0 && startFrom > duration - 10) return
        }
        instance.currentTime = startFrom
        onStartAtRef.current?.(startFrom)
      })
    }

    // 控制条右下的「快退 / 快进」：画中画小窗没有键盘热键，只能靠这两颗按钮退 15 秒
    const step = seekStepRef.current ?? 0
    if (step > 0) {
      const seekBy = (delta: number): void => {
        const duration = instance.duration
        const target = instance.currentTime + delta
        instance.currentTime = Math.max(0, duration > 0 ? Math.min(target, duration) : target)
      }
      instance.controls.add({
        name: 'cinebox-seek-back',
        html: SEEK_BACK_ICON,
        position: 'right',
        index: 10,
        tooltip: `快退 ${step} 秒`,
        click: () => seekBy(-step)
      })
      instance.controls.add({
        name: 'cinebox-seek-forward',
        html: SEEK_FORWARD_ICON,
        position: 'right',
        index: 11,
        tooltip: `快进 ${step} 秒`,
        click: () => seekBy(step)
      })
    }

    instance.on('video:ended', () => endedRef.current?.())
    // 挂起期间（画中画在播）不允许本地这一路再播起来
    instance.on('video:play', () => {
      if (suspendedRef.current) instance.pause()
    })
    instance.on('video:volumechange', () => {
      localStorage.setItem(VOLUME_KEY, String(instance.volume))
      localStorage.setItem(MUTED_KEY, instance.muted ? '1' : '0')
    })
    // 切集时旧实例会被 switchUrl 内部销毁，这里统一兜底
    instance.on('destroy', () => {
      const hls = instance.hls as Hls | undefined
      hls?.destroy()
      instance.hls = undefined
    })

    return () => {
      instance.off('control', notifyControls)
      instance.off('video:play', notifyPlaying)
      instance.off('video:pause', notifyPlaying)
      instance.off('video:ended', notifyPlaying)
      hud.remove()
      setHudHost(null)
      setPlayerHost(null)
      artRef.current = null
      appliedRef.current = null
      instance.destroy(true)
    }
  }, [containerRef, hasUrl, generation, compact])

  // 换集：地址变了就切流，并且按「点了就播」处理（自动连播也走这里）
  useEffect(() => {
    const instance = artRef.current
    if (!instance || !url || appliedRef.current === url) return
    appliedRef.current = url
    let alive = true
    instance
      .switchUrl(url)
      .then(() => {
        if (alive) void instance.play().catch(() => {})
      })
      .catch(() => {
        if (!alive) return
        if (instance.fullscreen) instance.fullscreen = false
        errorRef.current?.('这条线路播放失败，换一条试试')
      })
    return () => {
      alive = false
    }
  }, [url])

  // 主窗口切换强调色：播放器已经创建时直接换主题色，不重建实例
  useEffect(() => {
    const instance = artRef.current
    if (instance) instance.theme = accent
  }, [accent])

  const retry = useCallback(() => {
    setGeneration((value) => value + 1)
  }, [])

  const notice = useCallback((text: string) => {
    const instance = artRef.current
    if (!instance) return
    instance.notice.show = text
  }, [])

  /**
   * 同一集内部换源：走 ArtPlayer 的 switchQuality —— 它把当前 currentTime 带过去，
   * 在 loadedmetadata 时 seek，canplay 时恢复倍速 / 画面比例并按原来的播放状态续播，
   * 所以在线播到一半切本机缓存不会回到 0、也不会因为「切源」把用户按下的暂停顶掉。
   *
   * 先把地址记进 appliedRef：调用方随即会把状态里的 url 换成同一个地址，
   * 那个 effect 看到「已经应用过」就不会再走一遍从头开始的 switchUrl。
   */
  const switchSource = useCallback(
    async (nextUrl: string, fallbackUrl?: string, timeoutMs = 6000): Promise<boolean> => {
      if (!nextUrl) return false
      const instance = artRef.current
      // 播放器还没建起来（或者已经销毁）：改状态就够了，创建时会直接用新地址
      if (!instance) return true
      const before = Math.max(0, instance.currentTime)
      const wasPlaying = instance.playing
      /**
       * 带超时的切换：坏掉的地址不一定让 switchQuality reject（hls.js 的致命错误往往只走
       * 自己的 error 回调），不加这道兜底，「切本机」会一直挂在这里
       */
      const apply = (target: string): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          let settled = false
          const finish = (ok: boolean): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(ok)
          }
          const timer = setTimeout(() => finish(false), timeoutMs)
          instance.switchQuality(target).then(
            () => finish(true),
            () => finish(false)
          )
        })

      appliedRef.current = nextUrl
      if (await apply(nextUrl)) {
        // 个别流在 loadedmetadata 时还拿不到时长，switchQuality 的 seek 会被夹回 0，这里补一次
        if (before > 1 && Math.abs(instance.currentTime - before) > 1.5) {
          instance.currentTime = before
        }
        return true
      }
      if (fallbackUrl && fallbackUrl !== nextUrl) {
        // 回退也走 switchQuality：尽量保住原来的进度；它在切换时会先暂停，播回去要自己补
        appliedRef.current = fallbackUrl
        await apply(fallbackUrl)
        if (wasPlaying) await instance.play().catch(() => {})
      } else {
        appliedRef.current = null
      }
      return false
    },
    []
  )

  const position = useCallback(() => {
    const instance = artRef.current
    if (!instance) return null
    return {
      currentTime: instance.currentTime,
      duration: instance.duration,
      // 媒体会话的进度状态要按倍速换算：读完 `video.playbackRate` 才拿得到当前倍速
      playbackRate: instance.video.playbackRate
    }
  }, [])

  /**
   * 截图（C-04）：按视频的原始分辨率画到 canvas 再导出 PNG，不缩放、不带黑边 ——
   * 画面在播放器里是按 `object-fit: contain` 居中缩放的，直接截窗口会带上上下黑边。
   * `videoWidth` 为 0 说明还没起播（或流已经断了），这时给不出画面，返回 null。
   */
  const capture = useCallback((): string | null => {
    const video = artRef.current?.video
    if (!video) return null
    const width = video.videoWidth
    const height = video.videoHeight
    if (!width || !height) return null
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(video, 0, 0, width, height)
    try {
      return canvas.toDataURL('image/png')
    } catch {
      // 跨域直链（以后支持远程 mp4 时）会把 canvas 污染成 SecurityError，按失败处理
      return null
    }
  }, [])

  const pause = useCallback(() => {
    artRef.current?.pause()
  }, [])

  const resume = useCallback(() => {
    const instance = artRef.current
    if (!instance) return
    void instance.play().catch(() => {})
  }, [])

  const seekTo = useCallback((seconds: number) => {
    const instance = artRef.current
    if (!instance || !Number.isFinite(seconds)) return
    instance.currentTime = Math.max(0, seconds)
  }, [])

  /**
   * 画中画开始：暂停本地播放器，并让 hls.js 停止拉分片。
   * stopLoad 只是停掉加载器，缓冲区还在，恢复时 startLoad 能接着下，不用重新起播。
   */
  const suspend = useCallback(() => {
    const instance = artRef.current
    if (!instance) return
    suspendedRef.current = true
    instance.pause()
    const hls = instance.hls as Hls | undefined
    hls?.stopLoad()
  }, [])

  /** 画中画结束：接着下分片、按小窗里的位置续播 */
  const restore = useCallback((seconds: number) => {
    const instance = artRef.current
    if (!instance) return
    suspendedRef.current = false
    if (Number.isFinite(seconds) && seconds > 0) instance.currentTime = seconds
    const hls = instance.hls as Hls | undefined
    hls?.startLoad()
    void instance.play().catch(() => {})
  }, [])

  return {
    retry,
    notice,
    switchSource,
    position,
    subscribePlaying,
    pause,
    resume,
    seekTo,
    suspend,
    restore,
    controls,
    hudHost,
    capture,
    playerHost
  }
}
