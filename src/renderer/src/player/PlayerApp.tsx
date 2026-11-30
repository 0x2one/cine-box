import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CloseOutlined, ReloadOutlined, SyncOutlined, VideoCameraOutlined } from '@ant-design/icons'
import { applyPlayerAppearance, findAccent, findTheme } from '../theme/appearance'
import { formatBytes } from '../utils/format'
import { CastPanel, CastStage } from './CastPanel'
import PanelToggle from './PanelToggle'
import PlayerPanel, { type PlayerPanelTab } from './PlayerPanel'
import PlayerHud from './PlayerHud'
import { useCastSession } from './useCastSession'
import PlayerTitleBar from './PlayerTitleBar'
import {
  analyzeNaming,
  buildLines,
  buildSourceSlots,
  episodeCountLabel,
  episodeTitle,
  firstEpisodeIndex,
  groupBySource,
  lineName,
  readEpisodeOrder,
  type PendingSource,
  type PlayerEpisode,
  type PlayerLine
} from './player-data'
import { useArtPlayer } from './useArtPlayer'
import { useMediaSession, type MediaSessionTrack } from './useMediaSession'
import { useScreenshot, type ScreenshotNotice } from './useScreenshot'
import { resolveStreamUrl, useStreamUrl } from './stream-url'
import { useWatchProgress, watchKey } from './useWatchProgress'

const AUTO_NEXT_KEY = 'player-auto-next'
const PANEL_OPEN_KEY = 'player-panel-open'
const PANEL_TAB_KEY = 'player-panel-tab'
/** 三档布局时代的旧键，已经不用了，启动时顺手清掉 */
const LEGACY_LAYOUT_KEY = 'player-layout'

type Phase = 'loading' | 'ready' | 'error'

/**
 * 播放器方法的子集：投屏 / 画中画 / 截图要用的那几个。
 * hook 先建立、播放器实例建好之后才填进来，所以单独抽一个类型，两个会话共用。
 */
interface PlaybackOps {
  pause: () => void
  resume: () => void
  /** 画中画开始：暂停本地播放并停掉分片加载 */
  suspend: () => void
  /** 画中画结束：恢复加载并按位置续播 */
  restore: (seconds: number) => void
  seekTo: (seconds: number) => void
  /** 当前播放位置（秒）；播放器还没建好时是 0 */
  position: () => number
  /** 截图（C-04）：当前帧的 PNG data URL，拿不到画面返回 null */
  capture: () => string | null
}

/**
 * 截图提示（C-04）：portal 进播放器元素里面 —— 全屏时只有播放器本身可见，
 * `.player-stage` 里的其它 chip（缓存 / 续播）都会被挡掉，而截图恰恰常在全屏时用。
 * 8 秒后自己消失，也可以手动关掉；「打开文件夹」直接开下载目录下的「截图」。
 */
function ScreenshotChip({
  notice,
  host,
  onOpenFolder,
  onDismiss
}: {
  notice: ScreenshotNotice
  host: HTMLElement
  onOpenFolder: () => void
  onDismiss: () => void
}): React.JSX.Element {
  return createPortal(
    <div className="player-shot-chip" role="status">
      <span className="player-shot-text">截图已保存 · {notice.name}</span>
      <button type="button" onClick={onOpenFolder}>
        打开文件夹
      </button>
      <button
        type="button"
        className="player-shot-close"
        onClick={onDismiss}
        aria-label="关闭截图提示"
      >
        <CloseOutlined />
      </button>
    </div>,
    host
  )
}

/** 播放页上一条缓存记录（由 downloads:cachedEpisodes 拿到的精简形状） */
interface CachedEpisodeEntry {
  recordId: string
  status: DownloadStatus
  progress: number
  /** 当前下载速度（字节 / 秒） */
  speed: number
  /** 边下边看（F-06）：下载中且已经有可播的 partial playlist */
  live: boolean
}

type CacheTone = 'done' | 'active' | 'paused' | 'failed'

/** 缓存 chip：text 之外可以带一个动作（边下边看） */
interface CacheChipView {
  tone: CacheTone
  text: string
  action?: { label: string; busy: boolean; onClick: () => void }
}

/**
 * 当前这一集的播放源：选集 / 切线路时先落一次；之后只有「本集缓存刚下完」
 * 会把它从在线改成本机（见下面的提升逻辑），别的集下完不动。
 */
interface PlaybackDecision {
  /** `${sourceId}:${lineIndex}:${episodeIndex}` */
  key: string
  mode: 'cache' | 'remote'
  recordId?: string
}

function cacheKey(sourceId: number, lineIndex: number, episodeIndex: number): string {
  return `${sourceId}:${lineIndex}:${episodeIndex}`
}

function cacheTone(status: DownloadStatus): CacheTone {
  if (status === 'done') return 'done'
  if (status === 'paused') return 'paused'
  if (status === 'failed' || status === 'canceled') return 'failed'
  return 'active'
}

function isCacheActive(status: DownloadStatus): boolean {
  return status === 'waiting' || status === 'downloading' || status === 'paused'
}

function cacheErrorText(error?: string): string {
  if (error === 'CACHE_UNAVAILABLE') return '视频缓存库不可用'
  if (error === 'NOT_FOUND') return '视频信息已失效，请重新打开'
  if (error === 'NO_EPISODE') return '找不到这一集，换条线路试试'
  if (error === 'NOT_M3U8') return '这条线路不是 m3u8，暂不支持缓存'
  if (error === 'NOT_WRITABLE') return '写入下载目录失败，检查设置里的保存位置'
  return '加入缓存队列失败'
}

function readAutoNext(): boolean {
  return localStorage.getItem(AUTO_NEXT_KEY) !== '0'
}

function readPanelOpen(): boolean {
  return localStorage.getItem(PANEL_OPEN_KEY) !== '0'
}

function readPanelTab(): PlayerPanelTab {
  const stored = localStorage.getItem(PANEL_TAB_KEY)
  return stored === 'info' ? 'info' : 'episodes'
}

/** 秒 → 12:34 / 1:02:03：续播提示与「从头播放」用 */
function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`
}

/**
 * 强制刷新后尽量停在原来的位置：线路先按 key（来源 + 线路下标）找，
 * 找不到就退回同一来源的第一条，最后才用第一条线路。
 */
function matchRefreshedLine(lines: PlayerLine[], previous: PlayerLine | null): PlayerLine {
  if (!previous) return lines[0]
  return (
    lines.find((item) => item.key === previous.key) ??
    lines.find((item) => item.sourceId === previous.sourceId) ??
    lines[0]
  )
}

/**
 * 刷新后仍停在同一集：集名比下标稳（站点可能在前面插集），
 * 集名对不上再按线路里的原始下标找，最后按旧位置夹到新列表里。
 */
function matchRefreshedEpisode(
  line: PlayerLine,
  previous: PlayerEpisode | null,
  previousIndex: number
): number {
  if (line.episodes.length === 0) return 0
  if (previous) {
    if (previous.name) {
      const byName = line.episodes.findIndex((item) => item.name === previous.name)
      if (byName >= 0) return byName
    }
    const byIndex = line.episodes.findIndex((item) => item.index === previous.index)
    if (byIndex >= 0) return byIndex
  }
  return Math.max(0, Math.min(previousIndex, line.episodes.length - 1))
}

/**
 * 页面第一次拿到详情时的起播位置：优先播放载荷指定的来源 / 线路 / 集数，
 * 没指定就按集数排序播第一格（倒序 = 最新一集，正序 = 第 1 集）。
 * 强制刷新时如果之前没有可播数据（整页错误态），也走这一套，别从第 0 格乱起播。
 */
function initialSelection(
  built: PlayerLine[],
  video: VideoDetail,
  payload: PlayerPayload
): { line: PlayerLine; episodeIndex: number } {
  const preferred =
    built.find((item) => item.sourceId === payload.sourceId && item.index === payload.lineIndex) ??
    built.find((item) => item.sourceId === payload.sourceId) ??
    built[0]
  // 集名风格跟着当前线路所属来源的分类走：综艺按「期」、电影是「国语 / 正片」这类版本名
  const category = video.sources.find((item) => item.id === preferred.sourceId)?.categoryName ?? ''
  const naming = analyzeNaming(
    preferred.episodes.map((item) => item.name),
    category
  )
  const fallbackIndex = firstEpisodeIndex(preferred.episodes, readEpisodeOrder(), naming)
  const specified =
    typeof payload.episodeIndex === 'number'
      ? preferred.episodes.find((item) => item.index === payload.episodeIndex)
      : undefined
  return {
    line: preferred,
    episodeIndex: specified ? preferred.episodes.indexOf(specified) : fallbackIndex
  }
}

/**
 * 缺详情的来源：先记成「加载中」，整份抓取跑完还缺的标成「加载失败」。
 * 来源名用站点显示名，和播放源 chip 上的文字是同一套口径。
 */
function missingSources(
  sources: VideoDetailSource[],
  state: PendingSource['state']
): PendingSource[] {
  return (
    sources
      .filter((source) => !source.detailAvailable)
      // 站点已被删掉时 siteName 为空，别拿片名顶上（会和 chip 上的站名混在一起）
      .map((source) => ({ id: source.id, name: source.siteName || '未知站点', state }))
  )
}

interface PlayerSessionProps {
  payload: PlayerPayload
  /** 库里的视频 id（本机文件不走这里） */
  videoId: number
  /** 当前主题的强调色，ArtPlayer 的进度条 / 控件跟着它走 */
  accent: string
  panelOpen: boolean
  panelTab: PlayerPanelTab
  /**
   * 播放器控制条里的「选集」：开 / 关面板（收起或在「简介」时打开并切到剧集）。
   * 参数是从全屏退出来的：全屏时面板看不见，那一下只开不关。
   */
  onEpisodes: (fromFullscreen: boolean) => void
  /** 右缘中部按钮与面板头部关闭：只做开合，保留当前 tab */
  onTogglePanel: () => void
  onPanelTab: (tab: PlayerPanelTab) => void
}

/**
 * 一部视频的播放会话：按 videoId 取详情、摊平线路、维护当前集数。
 * 外层按 payload.token 给它换 key，换片时整块重挂载，播放器不会残留上一部的状态。
 * 面板的开合状态放在外层，换片不会把用户收起的面板重新弹出来。
 *
 * 离线缓存：
 * - 详情加载的同时取该视频的缓存集；两者都就绪后才决定每一集播本机还是在线。
 * - 选集 / 切线路时按「优先缓存」落一次决策；本集还在缓存时，等它下完再按当前进度
 *   原地切到本机播放（别的集下完不动），切不过去就继续在线播。
 * - 当前集的缓存状态走右上角 chip；剧集面板按状态标记并支持多选批量入队。
 */
function PlayerSession({
  payload,
  videoId,
  accent,
  panelOpen,
  panelTab,
  onEpisodes,
  onTogglePanel,
  onPanelTab
}: PlayerSessionProps): React.JSX.Element {
  const [detail, setDetail] = useState<VideoDetail | null>(null)
  /** 详情里缺详情的来源：播放源条上按「加载中 / 加载失败」显示，补上后变成可点的线路 */
  const [pendingSources, setPendingSources] = useState<PendingSource[]>([])
  const [lineKey, setLineKey] = useState('')
  const [episodeIndex, setEpisodeIndex] = useState(0)
  const [phase, setPhase] = useState<Phase>('loading')
  const [errorText, setErrorText] = useState('')
  const [errorHint, setErrorHint] = useState('')
  const [playError, setPlayError] = useState('')
  /**
   * 画中画占着的是哪一集的地址：和当前 playUrl 一致才算「本地这一路停着」。
   * 用地址而不是布尔量，换集 / 换片时状态自动失效，不用在 effect 里 setState 清它。
   */
  const [pipUrl, setPipUrl] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [autoNext, setAutoNext] = useState(readAutoNext)
  const [cacheEntries, setCacheEntries] = useState<Map<string, CachedEpisodeEntry>>(new Map())
  const [cacheReady, setCacheReady] = useState(false)
  const [cacheBusy, setCacheBusy] = useState(false)
  /** 边下边看在取地址 / 切源：按钮期间置灰，避免连点把播放器切来切去 */
  const [liveBusy, setLiveBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  /** 强制刷新的结果 / 失败原因：详情加载失败的整页状态里没有播放器，不能用 notice */
  const [refreshNote, setRefreshNote] = useState('')
  const [decision, setDecision] = useState<PlaybackDecision>({ key: '', mode: 'remote' })
  const [localUrl, setLocalUrl] = useState<{
    key: string
    recordId: string
    url: string
    /** 这条地址是下载中的 partial playlist（边下边看），不是正式缓存 */
    live: boolean
  } | null>(null)
  const [cacheBroken, setCacheBroken] = useState<Set<string>>(new Set())
  /** 续播提示：从上次的位置起播后显示「已从 12:34 继续播放」+ 从头播放 */
  const [resumeNotice, setResumeNotice] = useState<{ seconds: number } | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const resumeTimerRef = useRef(0)
  /** 进度上报：播放器 hook 之后才建立，事件处理函数通过 ref 调它 */
  const watchRef = useRef<{
    report: (options?: { reset?: boolean; finished?: boolean; final?: boolean }) => void
  }>({ report: () => {} })
  const decisionRef = useRef<PlaybackDecision>({ key: '', mode: 'remote' })
  /** 详情请求令牌：强制刷新与初始读取并发时，后发起的那个说了算 */
  const detailRequestRef = useRef(0)
  /** 强制刷新进行中（state 是异步的，用 ref 挡住连点） */
  const refreshingRef = useRef(false)
  /** 已经试过「本集下完就切本地」的记录 id：一条只试一次，失败也不反复折腾 */
  const promoteTriedRef = useRef<Set<string>>(new Set())
  const noticeRef = useRef<(text: string) => void>(() => {})
  const cacheCurrentRef = useRef<() => void>(() => {})
  /** 边下边看：chip 上的动作按钮先转一手，真正的实现要等播放器 hook 建好 */
  const livePlayRef = useRef<() => void>(() => {})
  /** 控制条里的「画中画」：openPip 要读播放器的 position()，只能等实例建好后定义，这里转一手 */
  const openPipRef = useRef<() => void>(() => {})
  /** 投屏开始时暂停 / 结束回位用的播放器方法：hook 先建立，播放器创建后再填进来 */
  const playbackRef = useRef<PlaybackOps>({
    pause: () => {},
    resume: () => {},
    suspend: () => {},
    restore: () => {},
    seekTo: () => {},
    position: () => 0,
    capture: () => null
  })

  /**
   * 详情加载分两段：
   * 1. 先只读缓存（autoFetch: false）。只要有一个来源的详情在库里，就立刻渲染播放页并播这个来源，
   *    缺详情的来源先标成「加载中」，在后台逐个补（每个来源补上就并进详情，播放源 chip 随之可点）。
   * 2. 一个能播的来源都没有（典型是只有一个来源、详情还没缓存）才走整份抓取，
   *    保持原来的加载态，等详情写进缓存后再渲染页面、开始播放。
   */
  useEffect(() => {
    let alive = true
    const requestId = ++detailRequestRef.current
    /** 这次加载还算不算数：换片 / 重新加载 / 强制刷新之后旧回调都要丢掉 */
    const current = (): boolean => alive && requestId === detailRequestRef.current

    const failPage = (error?: string): void => {
      setPhase('error')
      if (error === 'ADULT_HIDDEN') {
        setErrorText('该内容已被隐藏')
        setErrorHint('它被标记为 18+，打开「设置 › 内容 › 显示 18+ 内容」后才能播放')
      } else {
        setErrorText(error === 'CACHE_UNAVAILABLE' ? '视频缓存不可用' : '读取视频详情失败')
        setErrorHint('没有详情缓存时会先抓一次，可以重新加载')
      }
    }

    /** 起播：优先播放载荷指定的来源 / 线路 / 集数，没指定就播排序后的第一格 */
    const start = (video: VideoDetail, built: PlayerLine[]): void => {
      const selection = initialSelection(built, video, payload)
      setLineKey(selection.line.key)
      setEpisodeIndex(selection.episodeIndex)
      setPhase('ready')
    }

    /** 补一个来源的详情：成功就并进详情并把 chip 变成可点，失败只把 chip 标成加载失败 */
    const fillSource = async (source: VideoDetailSource): Promise<void> => {
      let result: VideoDetailSourceResult
      try {
        result = await window.api.videos.detailSource(videoId, source.id)
      } catch {
        result = { ok: false }
      }
      if (!current()) return
      if (result.ok && result.detail) {
        const filled = result.detail
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                sources: prev.sources.map((item) =>
                  item.id === source.id
                    ? { ...item, detailAvailable: true, detail: filled, detailError: '' }
                    : item
                )
              }
            : prev
        )
        setPendingSources((prev) => prev.filter((item) => item.id !== source.id))
        return
      }
      setPendingSources((prev) =>
        prev.map((item) => (item.id === source.id ? { ...item, state: 'failed' } : item))
      )
    }

    /**
     * 后台补全部缺详情的来源。并发 3：一部视频通常只有一两个来源，
     * 但同名合并过的视频可能挂在十几个站上，一次全打出去没必要。
     */
    const fillAll = (sources: VideoDetailSource[]): void => {
      const queue = [...sources]
      const worker = async (): Promise<void> => {
        for (;;) {
          const next = queue.shift()
          if (!next || !current()) return
          await fillSource(next)
        }
      }
      void Promise.all([worker(), worker(), worker()])
    }

    window.api.videos
      .detail(videoId, { autoFetch: false })
      .then((quick) => {
        if (!current()) return
        if (!quick.ok || !quick.video) {
          failPage(quick.error)
          return
        }
        const video = quick.video
        const built = buildLines(video.sources)
        setDetail(video)
        if (built.length > 0) {
          const missing = video.sources.filter((source) => !source.detailAvailable)
          setPendingSources(missingSources(video.sources, 'loading'))
          start(video, built)
          if (missing.length > 0) fillAll(missing)
          return
        }
        // 没有可播来源：退回整份抓取，等详情缓存好再渲染（单来源视频就是这条路径）
        setPendingSources(missingSources(video.sources, 'loading'))
        return window.api.videos.detail(videoId).then((full) => {
          if (!current()) return
          if (!full.ok || !full.video) {
            failPage(full.error)
            return
          }
          const fullBuilt = buildLines(full.video.sources)
          setDetail(full.video)
          // 整份抓取已经试过所有来源，还缺的就是没补上
          setPendingSources(missingSources(full.video.sources, 'failed'))
          if (fullBuilt.length === 0) {
            // 一个来源的详情都没取到（网络 / 站点问题）和「取到了但没有 m3u8」要分开说
            const anyDetail = full.video.sources.some((source) => source.detailAvailable)
            setPhase('error')
            if (anyDetail) {
              setErrorText('这个视频没有 m3u8 播放源')
              setErrorHint('播放页只接受 HLS（.m3u8）格式，mp4 / flv 线路不会出现在这里')
            } else {
              setErrorText('没有取到播放源详情')
              setErrorHint('来源站点还没返回详情，可以重新加载，或用「强制刷新」再要一次')
            }
            return
          }
          start(full.video, fullBuilt)
        })
      })
      .catch(() => {
        if (!current()) return
        failPage()
      })

    return () => {
      alive = false
    }
  }, [videoId, payload, reloadToken])

  // 缓存集：进入播放页拉一次，之后结构变化重拉、进度事件就地打补丁
  useEffect(() => {
    let alive = true
    const load = async (): Promise<void> => {
      try {
        const result = await window.api.downloads.cachedEpisodes(videoId)
        if (!alive || !result.ok) return
        const map = new Map<string, CachedEpisodeEntry>()
        for (const item of result.items) {
          map.set(cacheKey(item.sourceId, item.lineIndex, item.episodeIndex), {
            recordId: item.recordId,
            status: item.status,
            progress: item.progress,
            speed: item.speed,
            live: item.live
          })
        }
        setCacheEntries(map)
      } catch {
        // 缓存库不可用时按「没有缓存」处理，不影响在线播放
      } finally {
        if (alive) setCacheReady(true)
      }
    }
    void load()
    const offChanged = window.api.downloads.onChange(() => {
      if (alive) void load()
    })
    const offProgress = window.api.downloads.onProgress((record) => {
      if (!alive || record.videoId !== videoId) return
      const { sourceId, lineIndex, episodeIndex: episode } = record
      if (
        typeof sourceId !== 'number' ||
        typeof lineIndex !== 'number' ||
        typeof episode !== 'number'
      ) {
        return
      }
      setCacheEntries((prev) => {
        const next = new Map(prev)
        next.set(cacheKey(sourceId, lineIndex, episode), {
          recordId: record.id,
          status: record.status,
          progress: record.progress,
          speed: record.speed,
          live: record.live
        })
        return next
      })
      // 重新缓存成功：把这个 id 的「缓存文件缺失」标记摘掉
      if (record.status === 'done') {
        setCacheBroken((prev) => {
          if (!prev.has(record.id)) return prev
          const next = new Set(prev)
          next.delete(record.id)
          return next
        })
      }
    })
    return () => {
      alive = false
      offChanged()
      offProgress()
    }
  }, [videoId])

  /** 线路从详情派生：某个来源补上详情后这里自动多出线路，不用另外存一份 */
  const lines = useMemo(() => (detail ? buildLines(detail.sources) : []), [detail])
  const line = useMemo(
    () => lines.find((item) => item.key === lineKey) ?? lines[0] ?? null,
    [lines, lineKey]
  )
  const episode = line?.episodes[episodeIndex] ?? line?.episodes[0] ?? null
  const groups = useMemo(() => groupBySource(lines), [lines])
  /** 播放源条：按详情里的来源顺序排，缺详情的来源显示成加载中 / 加载失败 */
  const sourceSlots = useMemo(
    () => buildSourceSlots(detail?.sources ?? [], lines, pendingSources),
    [detail, lines, pendingSources]
  )
  const lineLabel = line ? lineName(line, groups) : ''

  // 集名风格跟着「当前线路所属来源」的分类走：综艺按「期」、电影是「国语 / 正片」这类版本名
  const category = useMemo(
    () => detail?.sources.find((item) => item.id === line?.sourceId)?.categoryName ?? '',
    [detail, line?.sourceId]
  )
  const naming = useMemo(
    () => analyzeNaming(line?.episodes.map((episode) => episode.name) ?? [], category),
    [line?.episodes, category]
  )
  const countLabel = episodeCountLabel(naming, line?.episodes.length ?? 0)

  const title = detail?.name?.trim() || payload.title?.trim() || '正在播放'
  const episodeName = episode
    ? episodeTitle(episode.name, episodeIndex)
    : (payload.episodeName?.trim() ?? '')

  const episodeKey = line && episode ? cacheKey(line.sourceId, line.index, episode.index) : ''
  const currentCache = episodeKey ? cacheEntries.get(episodeKey) : undefined

  /**
   * 截图（C-04）：控制条那颗相机按钮 → 主进程写进「下载目录 / 截图」，
   * 成功后弹一条带「打开文件夹」的提示；拿不到画面时走播放器自己的 notice。
   */
  const screenshot = useScreenshot({
    capture: () => playbackRef.current.capture(),
    describe: () => ({ title, episode: episodeName }),
    onError: (message) => noticeRef.current(message)
  })

  /**
   * 续播位置只在「真正要播的就是进度里那一集」时生效：
   * 来源 / 线路 / 集数在详情刷新后可能已经变了，这时从头播比跳到错误的集里更安全。
   */
  const resumeStart =
    typeof payload.startTime === 'number' &&
    payload.startTime > 1 &&
    (payload.episodeIndex === undefined || episode?.index === payload.episodeIndex)
      ? payload.startTime
      : undefined

  /**
   * 优先缓存：换集 / 换线路那一刻落一次决策。
   * 这里只定「起点」——该集已经缓存好就直接播本机，否则先在线；
   * 正在缓存的那集下完之后要不要切源，交给下面的提升 effect，不会在别的集下完时乱切。
   */
  useLayoutEffect(() => {
    if (!episodeKey || !cacheReady) return
    if (decisionRef.current.key === episodeKey) return
    const entry = cacheEntries.get(episodeKey)
    const next: PlaybackDecision =
      entry?.status === 'done'
        ? { key: episodeKey, mode: 'cache', recordId: entry.recordId }
        : { key: episodeKey, mode: 'remote' }
    decisionRef.current = next
    setDecision(next)
  }, [episodeKey, cacheReady, cacheEntries])

  // 决策为缓存时取本机地址；取不到就标缺失并回退在线地址
  useEffect(() => {
    if (decision.mode === 'remote') return
    const recordId = decision.recordId
    const key = decision.key
    if (!recordId) return
    // 刚从在线切过来的那次已经在切之前取好了，不重复请求
    if (localUrl?.key === key && localUrl.recordId === recordId) return
    let alive = true
    const fallback = (): void => {
      setCacheBroken((prev) => {
        const next = new Set(prev)
        next.add(recordId)
        return next
      })
      const remote: PlaybackDecision = { key, mode: 'remote' }
      decisionRef.current = remote
      setDecision(remote)
    }
    window.api.downloads
      .playbackUrl(recordId)
      .then((result) => {
        if (!alive) return
        if (result.ok && result.url) {
          setLocalUrl({ key, recordId, url: result.url, live: result.mode === 'live' })
          return
        }
        fallback()
      })
      .catch(() => {
        if (alive) fallback()
      })
    return () => {
      alive = false
    }
  }, [decision, localUrl])

  /** 已经取到、且确实属于当前决策那一集（记录 id 也对得上）的缓存地址 */
  const resolvedLocalUrl =
    localUrl && localUrl.key === episodeKey && localUrl.recordId === decision.recordId
      ? localUrl.url
      : undefined
  const usingCache = decision.mode === 'cache' && Boolean(resolvedLocalUrl)
  /**
   * 原始播放地址：远程 m3u8 还要再换成主进程的代理地址（E-06），
   * 本机缓存地址（127.0.0.1）由 useStreamUrl 直接放行，不会再套一层。
   */
  let rawPlayUrl: string | undefined
  if (!episode || decision.key !== episodeKey) {
    rawPlayUrl = undefined
  } else if (decision.mode === 'remote') {
    rawPlayUrl = episode.url
  } else {
    rawPlayUrl = resolvedLocalUrl
  }
  const { url: playUrl, fellBack: streamProxyFailed } = useStreamUrl(rawPlayUrl)
  const preparing = phase === 'ready' && !playUrl && !playError
  /** 当前这一集正在画中画里播：本地画面盖黑、分片加载也停着 */
  const pipOpen = Boolean(playUrl && pipUrl === playUrl)

  const cacheChip = useMemo<CacheChipView | null>(() => {
    if (!currentCache) return null
    if (cacheBroken.has(currentCache.recordId)) {
      return { tone: 'failed' as CacheTone, text: '缓存文件缺失' }
    }
    if (currentCache.status === 'done') {
      return { tone: 'done' as CacheTone, text: usingCache ? '已缓存 · 本地播放' : '已缓存' }
    }
    if (currentCache.status === 'paused') {
      return {
        tone: 'paused' as CacheTone,
        text: `已暂停 ${Math.round(currentCache.progress)}%`
      }
    }
    if (currentCache.status === 'failed' || currentCache.status === 'canceled') {
      return { tone: 'failed' as CacheTone, text: '缓存失败' }
    }
    const speed = currentCache.speed > 0 ? ` · ↓ ${formatBytes(currentCache.speed)}/s` : ''
    // 已经在本机 partial 上播：只报进度，不再给动作
    if (usingCache && localUrl?.live) {
      return {
        tone: 'active' as CacheTone,
        text: `边下边看 · 已缓存 ${Math.round(currentCache.progress)}%${speed}`
      }
    }
    // 边下边看（F-06）：下载中且已经有连续完成的分片，给一个「边下边看」动作
    return {
      tone: 'active' as CacheTone,
      text: `正在缓存 ${Math.round(currentCache.progress)}%${speed}`,
      action: currentCache.live
        ? {
            label: liveBusy ? '起播中…' : '边下边看',
            busy: liveBusy,
            onClick: () => livePlayRef.current()
          }
        : undefined
    }
  }, [currentCache, cacheBroken, usingCache, localUrl, liveBusy])

  const lineCacheStates = useMemo(() => {
    const map = new Map<number, CacheTone>()
    if (!line) return map
    for (const item of line.episodes) {
      const entry = cacheEntries.get(cacheKey(line.sourceId, line.index, item.index))
      if (entry) map.set(item.index, cacheTone(entry.status))
    }
    return map
  }, [line, cacheEntries])

  // 任务详情 / 窗口标题跟着片名和集数走
  useEffect(() => {
    document.title = episodeName ? `${title} · ${episodeName} — 映盒影院` : `${title} — 映盒影院`
  }, [title, episodeName])

  // 自动连播：播完一集后按「自动连播」开关决定要不要往下走
  const goNext = useCallback(() => {
    if (!line) return
    // 播完这一集：先按「看完」落一次进度，续播 / 剧集标记才不会停在 99%
    watchRef.current.report({ finished: true })
    if (!autoNext) return
    if (episodeIndex + 1 < line.episodes.length) {
      setEpisodeIndex(episodeIndex + 1)
    }
  }, [autoNext, line, episodeIndex])

  /** 缓存若干集（当前集 / 多选批量都走这里） */
  const cacheEpisodes = useCallback(
    (indexes: number[]): void => {
      if (!line || indexes.length === 0) return
      setCacheBusy(true)
      window.api.downloads
        .cache({
          videoId,
          sourceId: line.sourceId,
          lineIndex: line.index,
          episodeIndexes: indexes
        })
        .then((result) => {
          if (!result.ok) {
            noticeRef.current(cacheErrorText(result.error))
            return
          }
          const parts: string[] = []
          if (result.queued) parts.push(`已加入 ${result.queued} 集`)
          if (result.restarted) parts.push(`重新缓存 ${result.restarted} 集`)
          if (result.existing) parts.push(`跳过 ${result.existing} 集已缓存`)
          noticeRef.current(parts.length > 0 ? parts.join('，') : '这些集已经在缓存中')
        })
        .catch(() => noticeRef.current('加入缓存队列失败'))
        .finally(() => setCacheBusy(false))
    },
    [line, videoId]
  )

  const cacheCurrent = useCallback((): void => {
    if (!episode) return
    const entry = episodeKey ? cacheEntries.get(episodeKey) : undefined
    if (entry?.status === 'done' && !cacheBroken.has(entry.recordId)) {
      noticeRef.current('本集已缓存，可在下载中心播放')
      return
    }
    if (entry?.status === 'paused') {
      void window.api.downloads
        .resume(entry.recordId)
        .then((result) => noticeRef.current(result.ok ? '已继续缓存' : '继续缓存失败'))
        .catch(() => noticeRef.current('继续缓存失败'))
      return
    }
    if (entry && isCacheActive(entry.status)) {
      noticeRef.current(`本集正在缓存中（${Math.round(entry.progress)}%）`)
      return
    }
    // 失败 / 已取消 / 缓存文件缺失：重新入队（后端会重开同一条记录）
    cacheEpisodes([episode.index])
  }, [episode, episodeKey, cacheEntries, cacheBroken, cacheEpisodes])

  useEffect(() => {
    cacheCurrentRef.current = cacheCurrent
  }, [cacheCurrent])

  const cast = useCastSession({
    currentKey: episodeKey,
    buildInput: (device) => {
      if (!episode) return null
      return decision.mode === 'cache' && decision.recordId && resolvedLocalUrl
        ? {
            deviceId: device.id,
            kind: 'cache',
            recordId: decision.recordId,
            position: playbackRef.current.position()
          }
        : {
            deviceId: device.id,
            kind: 'remote',
            videoId,
            url: episode.url,
            position: playbackRef.current.position()
          }
    },
    onCastStart: () => playbackRef.current.pause(),
    onCastEnd: (position) => {
      if (position > 0) playbackRef.current.seekTo(position)
      playbackRef.current.resume()
    },
    notice: (text) => noticeRef.current(text)
  })

  /**
   * 离开播放页前的最后一次进度上报。
   * 必须注册在 `useArtPlayer` **之前**：effect 的清理按注册顺序执行，
   * 放在后面的话播放器实例已经销毁，`position()` 读不到位置了。
   */
  const finalReportRef = useRef<() => void>(() => {})
  useEffect(
    () => () => {
      finalReportRef.current()
    },
    []
  )

  const {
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
    playerHost,
    capture
  } = useArtPlayer({
    containerRef: stageRef,
    // 重试 / 重新加载时旧剧集还在，先别把播放器拆掉，等新数据到了再切
    url: playUrl,
    poster: detail?.pic,
    accent,
    onEnded: goNext,
    onError: (message) => setPlayError(message),
    onEpisodes,
    onCache: () => cacheCurrentRef.current(),
    onCast: cast.toggle,
    onScreenshot: screenshot.take,
    // 走 ref 转一次：openPip 依赖播放器自己的 position()，只能在实例建好之后定义
    onPip: () => openPipRef.current(),
    // 续播（A-03）：创建实例时按 payload.startTime seek 一次；<5 秒或离结尾不足 10 秒不跳
    startAt: resumeStart,
    startAtSkipNearEnd: true,
    onStartAt: (seconds) => {
      setResumeNotice({ seconds })
      noticeRef.current(`已从 ${formatClock(seconds)} 继续播放`)
    }
  })

  useEffect(() => {
    noticeRef.current = notice
  }, [notice])

  /**
   * 边下边看（F-06）：当前集正在缓存且已经有可播的连续分片时，把正在播的流原地切到
   * 本机 partial playlist。播放器播到已缓存末尾会等后台继续写（hls.js 对没有 ENDLIST
   * 的清单按直播刷新），下载完再由下面的提升逻辑切到正式 playlist。
   */
  const livePlay = useCallback((): void => {
    if (!episode || !episodeKey || liveBusy) return
    const entry = currentCache
    if (!entry || entry.status !== 'downloading' || !entry.live) {
      noticeRef.current('可播放的分片还没准备好，稍等一下再试')
      return
    }
    const key = episodeKey
    const recordId = entry.recordId
    setLiveBusy(true)
    window.api.downloads
      .playbackUrl(recordId, 'live')
      .then(async (result) => {
        if (!result.ok || !result.url) {
          noticeRef.current('可播放的分片还没准备好，稍等一下再试')
          return
        }
        if (decisionRef.current.key !== key) return
        const local = result.url
        const live = result.mode === 'live'
        // 回退用的在线地址也要先过代理：webSecurity 恢复后直连远程分片会被 CORS 拦掉
        const remote = (await resolveStreamUrl(episode.url)).url
        if (decisionRef.current.key !== key) return
        const switched = switchSource(local, remote)
        const next: PlaybackDecision = { key, mode: 'cache', recordId }
        decisionRef.current = next
        setLocalUrl({ key, recordId, url: local, live })
        setDecision(next)
        if (await switched) {
          setPlayError('')
          noticeRef.current(
            live
              ? '正在边下边看：播到已缓存的分片末尾会等后台继续下载'
              : '本集已缓存完，已按当前进度切到本地播放'
          )
          return
        }
        if (decisionRef.current.key !== key) return
        // 切不过去就退回在线流，别把「本机地址坏了」变成黑屏
        const back: PlaybackDecision = { key, mode: 'remote' }
        decisionRef.current = back
        setDecision(back)
        setLocalUrl(null)
        noticeRef.current('本机缓存播放失败，继续在线播放')
      })
      .catch(() => noticeRef.current('边下边看启动失败'))
      .finally(() => setLiveBusy(false))
  }, [episode, episodeKey, liveBusy, currentCache, switchSource])

  useEffect(() => {
    livePlayRef.current = livePlay
  }, [livePlay])

  /** 边下边看期间下载被暂停 / 取消 / 失败：同一条记录只回退一次 */
  const liveFallbackRef = useRef<Set<string>>(new Set())

  /**
   * 边下边看期间下载被暂停 / 取消 / 失败：partial playlist 会被清掉，
   * 等播放器下一次刷新拿到 404 再报错就晚了，这里主动切回在线流继续看。
   * 下载完成（done）不在这里处理：由下面「下完切到本机」的提升逻辑负责。
   */
  useEffect(() => {
    if (!episode || !episodeKey || !currentCache) return
    if (!localUrl || localUrl.key !== episodeKey || !localUrl.live) return
    if (localUrl.recordId !== currentCache.recordId) return
    if (currentCache.status === 'downloading' || currentCache.status === 'done') return
    if (decision.mode !== 'cache') return
    if (liveFallbackRef.current.has(currentCache.recordId)) return
    liveFallbackRef.current.add(currentCache.recordId)
    const recordId = currentCache.recordId
    // 回退用的在线地址同样先过代理
    void resolveStreamUrl(episode.url)
      .then(async (next) => {
        if (decisionRef.current.key !== episodeKey) return
        const back: PlaybackDecision = { key: episodeKey, mode: 'remote' }
        decisionRef.current = back
        setDecision(back)
        setLocalUrl((prev) => (prev && prev.recordId === recordId ? null : prev))
        const switched = await switchSource(next.url, undefined)
        noticeRef.current(
          switched ? '缓存已暂停，已切回在线播放' : '缓存已暂停，本机播放已中断，可以重试或换线路'
        )
      })
      .catch(() => {})
  }, [episode, episodeKey, currentCache, localUrl, decision, switchSource])

  /**
   * 代理转换失败：已经回退到原始地址，这里补一条提示。
   * 依赖 playerHost：首次起播时代理先失败、播放器后建好，等实例就绪再提示一次。
   */
  useEffect(() => {
    if (!streamProxyFailed) return
    noticeRef.current('播放地址代理失败，已回退直连')
  }, [streamProxyFailed, rawPlayUrl, playerHost])

  // 观看进度（A-02 / A-05）：播放中 10 秒一次，暂停 / 切集 / 关窗时补报
  const { rows: watchRows, report: reportWatch } = useWatchProgress({
    videoId,
    token: payload.token,
    target:
      line && episode
        ? {
            videoId,
            sourceId: line.sourceId,
            lineIndex: line.index,
            episodeIndex: episode.index,
            episodeName: episode.name
          }
        : null,
    position,
    playing: () => controls.playing()
  })

  useEffect(() => {
    watchRef.current = { report: reportWatch }
    finalReportRef.current = () => reportWatch({ final: true })
  }, [reportWatch])

  /** 当前线路每一集的观看进度：剧集格子右下角 2px 进度条 / 已看完的实心点 */
  const watchStates = useMemo(() => {
    const map = new Map<number, { percent: number; finished: boolean }>()
    if (!line) return map
    for (const item of line.episodes) {
      const row = watchRows.get(watchKey(line.sourceId, line.index, item.index))
      if (!row) continue
      if (!row.finished && row.position < 3) continue
      map.set(item.index, {
        percent: row.duration > 0 ? (row.position / row.duration) * 100 : 0,
        finished: row.finished
      })
    }
    return map
  }, [line, watchRows])

  // 打开播放就把这部片的「更新」角标清掉（A-07）
  useEffect(() => {
    void window.api.favorites.markSeen(videoId)
  }, [videoId])

  // 续播提示自动消失：15 秒后收起，不挡画面
  useEffect(() => {
    if (!resumeNotice) return
    window.clearTimeout(resumeTimerRef.current)
    resumeTimerRef.current = window.setTimeout(() => setResumeNotice(null), 15_000)
    return () => window.clearTimeout(resumeTimerRef.current)
  }, [resumeNotice])

  /** 「从头播放」：seek 回 0 并把进度重置（不重置的话关掉再打开还会续播） */
  const restartFromBeginning = useCallback((): void => {
    setResumeNotice(null)
    playbackRef.current.seekTo(0)
    watchRef.current.report({ reset: true })
    noticeRef.current('已从头播放')
  }, [])

  /**
   * 画中画：开应用自己的置顶小窗（浏览器原生画中画顶部只会显示页面来源，改不了文案）。
   * 开小窗之前先暂停本地；小窗开起来之后再把本地整路停下来（suspend：暂停 + 停分片），
   * 画面由 `.is-pip-open` 盖黑——小窗播的就是同一路流，这边再下分片只是白占带宽。
   */
  const openPip = useCallback((): void => {
    if (!playUrl || !episode) return
    // 正在投屏时本地已经暂停，再开小窗就成了两边各播一份
    if (cast.state.active) return
    const at = position()?.currentTime ?? 0
    playbackRef.current.pause()
    window.api.pip
      .open({ url: playUrl, type: 'm3u8', title, episode: episodeName, position: at })
      .then((result) => {
        if (!result.ok) {
          playbackRef.current.resume()
          noticeRef.current('打开画中画失败')
          return
        }
        setPipUrl(playUrl)
        playbackRef.current.suspend()
      })
      .catch(() => {
        playbackRef.current.resume()
        noticeRef.current('打开画中画失败')
      })
  }, [playUrl, episode, position, title, episodeName, cast.state.active])

  useEffect(() => {
    openPipRef.current = openPip
  }, [openPip])

  // 画中画关掉（含直接关窗）：恢复本地加载，按小窗里的位置接着播
  useEffect(() => {
    return window.api.pip.onClosed(({ position: at }) => {
      setPipUrl(null)
      playbackRef.current.restore(at)
    })
  }, [])

  // 换集 / 换片 / 离开播放页：先把小窗静默收掉，别两边同时出声
  useEffect(() => {
    return () => {
      void window.api.pip.close({ notify: false })
    }
  }, [playUrl])

  // 把播放器方法交给投屏 / 画中画：开始暂停本地，结束时按对方位置回位再继续
  useEffect(() => {
    playbackRef.current = {
      pause,
      resume,
      suspend,
      restore,
      seekTo,
      position: () => position()?.currentTime ?? 0,
      capture
    }
  }, [pause, resume, suspend, restore, seekTo, position, capture])

  /**
   * 强制刷新：绕过详情缓存，重新向这个视频的所有来源站点要一次详情，
   * 写回详情文件后用新数据重渲染。
   * - 成功后尽量停在原来的线路 / 集数（线路按 key、集名匹配）。
   * - 正在播在线流时用 switchSource 原地切到刷新后的地址，进度 / 倍速由 switchQuality 接上；
   *   正在播本机缓存则不动，详情刷新不该打断本地文件。
   * - 从整页错误状态点进来时没有播放器实例，换完数据重新进入 ready 就会自动起播。
   */
  const refreshDetails = useCallback(async (): Promise<void> => {
    if (refreshingRef.current) return
    refreshingRef.current = true
    setRefreshing(true)
    setRefreshNote('')
    // 和初始读取共用一个令牌：谁后发起听谁的，等待期间被 reload 顶掉就丢弃本次结果
    const requestId = ++detailRequestRef.current
    const previousLine = line
    const previousEpisode = episode
    const previousIndex = episodeIndex
    // 用原始地址比较：playUrl 是代理后的地址，换集判断要按刷新前后拿到的同一个口径
    const previousUrl = rawPlayUrl
    const localPlayback = decision.mode === 'cache'
    const wasReady = phase === 'ready'

    const fail = (message: string): void => {
      setRefreshNote(message)
      if (wasReady) noticeRef.current(message)
    }

    try {
      const result = await window.api.videos.refreshDetail(videoId, { force: true })
      if (requestId !== detailRequestRef.current) return
      if (!result.ok || !result.video) {
        fail(
          result.error === 'ADULT_HIDDEN'
            ? '这部视频被标记为 18+，已不在展示端显示'
            : result.error === 'CACHE_UNAVAILABLE'
              ? '视频缓存库不可用，无法强制刷新'
              : result.error === 'NOT_FOUND'
                ? '这部视频已不在缓存里，无法强制刷新'
                : '强制刷新失败，请检查网络后重试'
        )
        return
      }

      const built = buildLines(result.video.sources)
      const summary =
        result.refreshed > 0
          ? `已刷新 ${result.refreshed} 个来源的详情${result.failed > 0 ? `，${result.failed} 个失败` : ''}`
          : result.failed > 0
            ? `强制刷新失败：${result.failed} 个来源都没有取到最新详情`
            : '没有可刷新的来源'

      if (built.length === 0) {
        // 原来还有可播线路：刷新出空数据时不要把正在播的画面抽掉
        if (lines.length > 0) {
          const message = '刷新完成，但没有找到可播放的 m3u8 线路，继续使用当前线路'
          setRefreshNote(message)
          noticeRef.current(message)
          return
        }
        setDetail(result.video)
        setPendingSources(missingSources(result.video.sources, 'failed'))
        setPhase('error')
        setErrorText('这个视频没有 m3u8 播放源')
        setErrorHint('已经重新获取全部来源的详情，仍然没有 HLS（.m3u8）线路')
        setRefreshNote('刷新完成，但所有来源里都没有可播放的 m3u8 线路')
        return
      }
      const nextLine = previousLine ? matchRefreshedLine(built, previousLine) : null
      let nextIndex: number
      let resolvedLine: PlayerLine
      if (previousLine && nextLine) {
        resolvedLine = nextLine
        nextIndex = matchRefreshedEpisode(nextLine, previousEpisode, previousIndex)
      } else {
        // 之前没有可播数据（整页错误态）：按播放载荷重新挑起播位置
        const selection = initialSelection(built, result.video, payload)
        resolvedLine = selection.line
        nextIndex = selection.episodeIndex
      }
      const nextEpisode = resolvedLine.episodes[nextIndex]
      // 只有在线流才切。本机缓存的地址不随详情变化，刷新时保持原样
      if (
        wasReady &&
        !localPlayback &&
        previousUrl &&
        nextEpisode &&
        nextEpisode.url !== previousUrl
      ) {
        const expectedKey = cacheKey(resolvedLine.sourceId, resolvedLine.index, nextEpisode.index)
        // 刷新后的地址同样是远程 m3u8：先换成代理入口再切（失败时 switchSource 用原始地址兜底）
        void resolveStreamUrl(nextEpisode.url)
          .then((next) => switchSource(next.url, undefined, 20_000))
          .then((ok) => {
            // 等待切换的这几秒里用户可能已经换集 / 切线路，别再用旧线路的错误盖上来
            if (!ok && decisionRef.current.key === expectedKey) {
              setPlayError('刷新后的播放地址加载超时，请重试或换线路')
            }
          })
      }

      setDetail(result.video)
      // 强制刷新已经挨个问过所有来源，还缺详情的直接标成加载失败
      setPendingSources(missingSources(result.video.sources, 'failed'))
      setLineKey(resolvedLine.key)
      setEpisodeIndex(nextIndex)
      setPhase('ready')
      setPlayError('')
      if (wasReady) noticeRef.current(summary)
    } catch {
      if (requestId !== detailRequestRef.current) return
      fail('强制刷新失败，请检查网络后重试')
    } finally {
      refreshingRef.current = false
      setRefreshing(false)
    }
  }, [
    videoId,
    payload,
    line,
    episode,
    episodeIndex,
    rawPlayUrl,
    decision.mode,
    phase,
    lines.length,
    switchSource
  ])

  /**
   * 本集缓存刚下完：按当前进度把正在播的在线流原地切到本机缓存。
   * - 只认当前这一集，别的集下完不动；一条记录只试一次，失败也不反复折腾。
   * - 进度 / 播放状态 / 倍速由 switchQuality 接上，切不过去就退回在线流继续播。
   * - 已经快播完（剩不到 3 秒）就不切了，省得在结尾闪一下。
   * - 边下边看（F-06）期间下完也要切一次：partial 会被删掉，虽然本机服务会
   *   把请求回落到正式 playlist，但换成正式地址后播放器才知道总时长、能拖进度条。
   */
  useEffect(() => {
    if (!episode || !episodeKey || !currentCache) return
    if (currentCache.status !== 'done' || cacheBroken.has(currentCache.recordId)) return
    const recordId = currentCache.recordId
    /** 现在播的是这一集的 partial playlist（边下边看），需要换成正式清单 */
    const playingLive =
      decision.mode === 'cache' &&
      decision.key === episodeKey &&
      decision.recordId === recordId &&
      localUrl?.key === episodeKey &&
      localUrl.recordId === recordId &&
      localUrl.live
    // 已经在本机播正式清单，或者决策还停在上一集（换集的第一帧）
    if (decision.mode === 'cache' && !playingLive) return
    if (decision.key !== episodeKey) return
    if (promoteTriedRef.current.has(recordId)) return
    const now = position()
    if (now && now.duration > 0 && now.duration - now.currentTime <= 3) return
    promoteTriedRef.current.add(recordId)
    const remoteUrl = episode.url
    // 这里不挂 cleanup：缓存进度推送会让这个 effect 反复重跑，用「用户是否已经换集」
    // （decisionRef 里的 key）判断这次切换还算不算数，比 alive 标志更稳
    window.api.downloads
      .playbackUrl(recordId)
      .then(async (result) => {
        if (!result.ok || !result.url) return
        // 取地址这段时间里用户可能已经换集 / 切线路，这次切换就作废
        if (decisionRef.current.key !== episodeKey) return
        const local = result.url
        // 回退用的在线地址也要先过代理：webSecurity 恢复后直连远程分片会被 CORS 拦掉
        const remote = (await resolveStreamUrl(remoteUrl)).url
        if (decisionRef.current.key !== episodeKey) return
        // 先切播放器（内部同步记下已应用的地址），再让状态跟上：
        // playUrl 变成同一个地址时，useArtPlayer 不会再来一遍从头开始的切换
        const switched = switchSource(local, remote)
        const next: PlaybackDecision = { key: episodeKey, mode: 'cache', recordId }
        decisionRef.current = next
        setLocalUrl({ key: episodeKey, recordId, url: local, live: false })
        setDecision(next)
        if (await switched) {
          // 在线流刚才可能报过「播放失败」，切回本机就把它撤掉
          setPlayError('')
          noticeRef.current(
            playingLive
              ? '本集已缓存完，已切到完整缓存继续播放'
              : '本集已缓存完，已按当前进度切到本地播放'
          )
          return
        }
        if (decisionRef.current.key !== episodeKey) return
        if (playingLive) {
          // 还在播 partial：本机服务会把请求回落到正式 playlist，这里不用退回在线流
          noticeRef.current('本集已缓存完，继续用边下边看播放')
          return
        }
        const back: PlaybackDecision = { key: episodeKey, mode: 'remote' }
        decisionRef.current = back
        setDecision(back)
        noticeRef.current('本机缓存播放失败，继续在线播放')
      })
      .catch(() => {})
  }, [episode, episodeKey, currentCache, cacheBroken, decision, localUrl, position, switchSource])

  const reload = useCallback(() => {
    setPhase('loading')
    setPlayError('')
    setRefreshNote('')
    setReloadToken((value) => value + 1)
  }, [])

  const selectEpisode = useCallback((index: number) => {
    // 切集前先把当前进度落库：关窗 / 暂停以外的路径也要保证「切集后进度是最新的」
    watchRef.current.report()
    setPlayError('')
    setResumeNotice(null)
    setEpisodeIndex(index)
  }, [])

  const switchLine = useCallback(
    (next: PlayerLine) => {
      // 换线路同样先落一次（按当前 sourceId + lineIndex 存，切过去之后还能各自续播）
      watchRef.current.report()
      setResumeNotice(null)
      setPlayError('')
      const currentOriginal = episode?.index
      const target =
        next.episodes.find((item) => item.index === currentOriginal) ??
        next.episodes[Math.min(episodeIndex, next.episodes.length - 1)]
      setLineKey(next.key)
      setEpisodeIndex(next.episodes.indexOf(target))
    },
    [episode, episodeIndex]
  )

  const toggleAutoNext = useCallback((value: boolean) => {
    setAutoNext(value)
    localStorage.setItem(AUTO_NEXT_KEY, value ? '1' : '0')
  }, [])

  /**
   * 系统媒体控制（C-07）的封面：详情里可能有多个候选封面，只挑第一个 http(s) 远程地址，
   * 拿不到就不传 artwork（`artwork` 传空数组），系统面板上只显示片名 / 集名。
   */
  const mediaArtwork = useMemo(() => {
    const candidates = [detail?.pic, ...(detail?.picCandidates ?? [])]
    const remote = candidates.find((url) => /^https?:\/\//i.test(url?.trim() ?? ''))
    return remote?.trim() || undefined
  }, [detail])

  /**
   * 交给系统媒体面板的曲目：title = 片名，artist = 集名（没有集名时退回线路名 / 来源站名），
   * album 由 hook 固定成「映盒影院」。没有可播的集（加载中 / 整页错误）时给 null，
   * 媒体卡片和媒体键一起收起来。
   */
  const mediaTrack = useMemo<MediaSessionTrack | null>(() => {
    if (!episodeKey) return null
    return { title, artist: episodeName || lineLabel, artwork: mediaArtwork }
  }, [episodeKey, title, episodeName, lineLabel, mediaArtwork])

  /** 媒体键「上一集」：复用剧集面板的切集逻辑，只在本线路里走（第一集时 hook 把 handler 置 null） */
  const previousEpisode = useCallback(() => {
    if (episodeIndex <= 0) return
    selectEpisode(episodeIndex - 1)
  }, [episodeIndex, selectEpisode])

  /** 媒体键「下一集」：同样复用切集逻辑，最后一集时 hook 把 handler 置 null */
  const nextEpisode = useCallback(() => {
    if (!line || episodeIndex + 1 >= line.episodes.length) return
    selectEpisode(episodeIndex + 1)
  }, [line, episodeIndex, selectEpisode])

  useMediaSession({
    track: mediaTrack,
    hasPrevious: episodeIndex > 0,
    hasNext: Boolean(line && episodeIndex + 1 < line.episodes.length),
    onPrevious: previousEpisode,
    onNext: nextEpisode,
    onPlay: resume,
    onPause: pause,
    onSeek: seekTo,
    position,
    playing: controls.playing,
    subscribePlaying
  })

  const retryPlayback = useCallback(() => {
    setPlayError('')
    retry()
  }, [retry])

  /** 播放失败时的「换线路」：按当前顺序切到下一条 */
  const nextLine = useMemo(() => {
    if (!line || lines.length < 2) return null
    const index = lines.findIndex((item) => item.key === line.key)
    return lines[(index + 1) % lines.length]
  }, [line, lines])

  return (
    <div className="player-app">
      <PlayerTitleBar
        title={title}
        episode={episodeName}
        countLabel={countLabel}
        videoId={videoId}
        onRefresh={() => void refreshDetails()}
        refreshing={refreshing}
      />

      <div className={`player-body${line && panelOpen ? ' has-panel' : ''}`}>
        {/* is-cast-open：投屏面板打开期间把控制条钉住（见 player.css），不跟着指针跑到面板上就收起；
            is-pip-open：画中画在播，本地画面盖黑、也不再下分片 */}
        <section
          className={`player-stage${cast.open ? ' is-cast-open' : ''}${pipOpen ? ' is-pip-open' : ''}`}
        >
          {/* ArtPlayer 的挂载点：尺寸由外层 section 决定 */}
          <div className="player-stage-art" ref={stageRef} />

          {/* 全屏 HUD：portal 进播放器内部（全屏元素就是播放器本身，这一层的兄弟节点全屏时看不见） */}
          {!cast.state.active && <PlayerHud host={hudHost} title={title} episode={episodeName} />}

          {cacheChip && (
            <div
              className={`player-cache-chip is-${cacheChip.tone}${
                cacheChip.action ? ' is-actionable' : ''
              }`}
              role="status"
            >
              <span className="player-cache-dot" aria-hidden="true" />
              {cacheChip.text}
              {cacheChip.action && (
                <button
                  type="button"
                  className="player-cache-action"
                  disabled={cacheChip.action.busy}
                  onClick={cacheChip.action.onClick}
                >
                  {cacheChip.action.label}
                </button>
              )}
            </div>
          )}

          {/* 代理不可用：已经回退到原始地址，直连可能被 CORS 拦住；提示别静默降级 */}
          {streamProxyFailed && (
            <div className="player-cache-chip is-failed is-proxy" role="status">
              <span className="player-cache-dot" aria-hidden="true" />
              代理不可用，已回退直连
            </div>
          )}

          {/* 续播提示（A-03）：从上次的位置起播后告诉用户，并提供「从头播放」 */}
          {resumeNotice && (
            <div className="player-resume-chip" role="status">
              <span>已从 {formatClock(resumeNotice.seconds)} 继续播放</span>
              <button type="button" onClick={restartFromBeginning}>
                从头播放
              </button>
            </div>
          )}

          {/* 截图提示（C-04）：portal 进播放器元素，全屏时也看得见 */}
          {screenshot.notice && playerHost && (
            <ScreenshotChip
              notice={screenshot.notice}
              host={playerHost}
              onOpenFolder={screenshot.openFolder}
              onDismiss={screenshot.dismiss}
            />
          )}

          {phase === 'loading' && (
            <div className="player-state">
              <span className="player-spinner" aria-hidden="true" />
              <p className="player-state-title">正在读取播放源…</p>
            </div>
          )}

          {phase === 'error' && (
            <div className="player-state is-error">
              <VideoCameraOutlined className="player-state-icon" />
              <p className="player-state-title">{errorText}</p>
              {errorHint && <p className="player-state-hint">{errorHint}</p>}
              {refreshNote && <p className="player-state-hint is-warn">{refreshNote}</p>}
              <div className="player-state-actions">
                <button type="button" className="player-btn" onClick={reload} disabled={refreshing}>
                  <ReloadOutlined />
                  重新加载
                </button>
                {/* 强制刷新要挨个问所有来源站点，比重新加载重，所以排在后面、用次要样式 */}
                <button
                  type="button"
                  className="player-btn is-ghost"
                  onClick={() => void refreshDetails()}
                  disabled={refreshing}
                >
                  <SyncOutlined spin={refreshing} />
                  {refreshing ? '刷新中…' : '强制刷新'}
                </button>
              </div>
            </div>
          )}

          {preparing && (
            <div className="player-state">
              <span className="player-spinner" aria-hidden="true" />
              <p className="player-state-title">
                {decision.mode === 'cache' ? '正在读取本集缓存…' : '正在准备播放…'}
              </p>
            </div>
          )}

          {phase === 'ready' && playError && (
            <div className="player-state is-overlay">
              <p className="player-state-title">{playError}</p>
              <p className="player-state-hint">线路地址可能已经过期，可以强制刷新详情后重试</p>
              <div className="player-state-actions">
                <button type="button" className="player-btn" onClick={retryPlayback}>
                  重试
                </button>
                {nextLine && (
                  <button
                    type="button"
                    className="player-btn is-ghost"
                    onClick={() => switchLine(nextLine)}
                  >
                    换线路
                  </button>
                )}
                <button
                  type="button"
                  className="player-btn is-ghost"
                  onClick={() => void refreshDetails()}
                  disabled={refreshing}
                >
                  <SyncOutlined spin={refreshing} />
                  {refreshing ? '刷新中…' : '强制刷新'}
                </button>
              </div>
            </div>
          )}

          {cast.state.active && (
            <CastStage
              state={cast.state}
              onPause={cast.pause}
              onResume={cast.resume}
              onStop={cast.stop}
            />
          )}

          {cast.open && !cast.state.active && (
            <CastPanel
              devices={cast.devices}
              loading={cast.loading}
              error={cast.error}
              onRefresh={cast.refresh}
              onClose={cast.close}
              onStart={(device) => void cast.start(device)}
            />
          )}

          {/* 画中画在播：本地这一路停着，画面停在最后一帧，这层提示说明声音 / 画面去哪儿了 */}
          {pipOpen && (
            <div className="player-pip-hint" role="status">
              <div className="player-pip-hint-card">
                <p className="player-pip-hint-title">正在画中画播放</p>
                <p className="player-pip-hint-text">关掉小窗后从这里接着播</p>
              </div>
            </div>
          )}
        </section>

        {line && panelOpen && (
          <PlayerPanel
            tab={panelTab}
            onTab={onPanelTab}
            lines={lines}
            slots={sourceSlots}
            line={line}
            onLine={switchLine}
            episodeIndex={episodeIndex}
            onEpisode={selectEpisode}
            autoNext={autoNext}
            onAutoNext={toggleAutoNext}
            detail={detail}
            lineLabel={lineLabel}
            naming={naming}
            category={category}
            countLabel={countLabel}
            cacheStates={lineCacheStates}
            watchStates={watchStates}
            cacheBusy={cacheBusy}
            onCacheEpisodes={cacheEpisodes}
          />
        )}

        {line && (
          <PanelToggle
            open={panelOpen}
            pinned={cast.open}
            controls={controls}
            onToggle={onTogglePanel}
          />
        )}
      </div>
    </div>
  )
}

/**
 * 本机文件播放（下载中心点「播放」）：不查详情、没有线路和剧集面板，
 * 直接把 cine-file:// 地址交给 ArtPlayer 原生播；离线缓存包是 m3u8，走 hls.js。
 * 播放失败时只给重试。
 */
function LocalSession({
  payload,
  accent
}: {
  payload: PlayerPayload
  accent: string
}): React.JSX.Element {
  const [playError, setPlayError] = useState('')
  /**
   * 画中画占着的是哪个地址（本机文件就是这个 fileUrl）：和当前地址一致才算「本地这一路停着」。
   * 用地址而不是布尔量，换片时状态自动失效，不用在 effect 里 setState 清它。
   */
  const [pipUrl, setPipUrl] = useState<string | null>(null)
  const pipOpen = Boolean(payload.fileUrl && pipUrl === payload.fileUrl)
  const stageRef = useRef<HTMLDivElement>(null)
  /** 控制条里的「画中画」：openPip 要读播放器的 position()，只能等实例建好后定义，这里转一手 */
  const openPipRef = useRef<() => void>(() => {})
  const title = payload.title?.trim() || payload.fileName?.trim() || '本机视频'
  const episode = payload.episodeName?.trim() ?? ''
  const hls = payload.hls === true
  const playbackRef = useRef<PlaybackOps>({
    pause: () => {},
    resume: () => {},
    suspend: () => {},
    restore: () => {},
    seekTo: () => {},
    position: () => 0,
    capture: () => null
  })
  /** 播放器自己的 notice：截图失败时用它提示（要等实例建好才有，先转一手） */
  const noticeRef = useRef<(text: string) => void>(() => {})

  useEffect(() => {
    document.title = episode ? `${title} · ${episode} — 映盒影院` : `${title} — 映盒影院`
  }, [title, episode])

  /** 截图（C-04）：本机文件 / 缓存包同样能截，文件名用载荷里的片名 + 集名 */
  const screenshot = useScreenshot({
    capture: () => playbackRef.current.capture(),
    describe: () => ({ title, episode }),
    onError: (message) => noticeRef.current(message)
  })

  const cast = useCastSession({
    currentKey: String(payload.token),
    buildInput: (device) =>
      payload.downloadId
        ? {
            deviceId: device.id,
            kind: 'cache',
            recordId: payload.downloadId,
            position: playbackRef.current.position()
          }
        : null,
    onCastStart: () => playbackRef.current.pause(),
    onCastEnd: (position) => {
      if (position > 0) playbackRef.current.seekTo(position)
      playbackRef.current.resume()
    },
    notice: () => {}
  })

  const {
    retry,
    notice,
    pause,
    resume,
    seekTo,
    suspend,
    restore,
    position,
    subscribePlaying,
    controls,
    hudHost,
    playerHost,
    capture
  } = useArtPlayer({
    containerRef: stageRef,
    url: payload.fileUrl,
    type: hls ? 'm3u8' : 'auto',
    accent,
    showEpisodes: false,
    onError: (message) => setPlayError(message),
    onCast: payload.downloadId ? cast.toggle : undefined,
    onScreenshot: screenshot.take,
    onPip: () => openPipRef.current()
  })

  useEffect(() => {
    noticeRef.current = notice
  }, [notice])

  useEffect(() => {
    playbackRef.current = {
      pause,
      resume,
      suspend,
      restore,
      seekTo,
      position: () => position()?.currentTime ?? 0,
      capture
    }
  }, [pause, resume, suspend, restore, seekTo, position, capture])

  /**
   * 边下边看（F-06）：下载中心用 partial playlist 起播时，如果这条任务被暂停 / 取消 /
   * 失败，本机清单会被清掉。这里提前收尾并说明原因，别等 hls.js 刷新到 404 再报错。
   * 下载完成不在这里处理：本机服务会把请求回落到正式 playlist，继续播即可。
   */
  useEffect(() => {
    const downloadId = payload.downloadId
    if (!downloadId || !payload.hls || !payload.fileUrl?.includes('index.partial.m3u8')) return
    return window.api.downloads.onProgress((record) => {
      if (record.id !== downloadId) return
      if (record.status === 'downloading' || record.status === 'done') return
      // suspend = 暂停 + hls.stopLoad()：本机清单已经没了，继续按 TARGETDURATION 刷新
      // 只会撞一串 404，最后变成「这条线路播放失败」的报错浮层
      playbackRef.current.suspend()
      noticeRef.current('缓存已暂停，边下边看结束')
    })
  }, [payload.downloadId, payload.hls, payload.fileUrl])

  /**
   * 系统媒体控制（C-07）：本机文件没有剧集 / 封面，只接播放、暂停、进度和停止；
   * 上一集 / 下一集在本机文件上没有意义，handler 由 hook 置 null。
   */
  const mediaTrack = useMemo<MediaSessionTrack>(
    () => ({ title, artist: episode || payload.fileName || '本机视频' }),
    [title, episode, payload.fileName]
  )
  /** 本机文件没有上一集 / 下一集：占位回调，hook 不会真的调用它 */
  const noop = useCallback((): void => {}, [])
  useMediaSession({
    track: mediaTrack,
    hasPrevious: false,
    hasNext: false,
    onPrevious: noop,
    onNext: noop,
    onPlay: resume,
    onPause: pause,
    onSeek: seekTo,
    position,
    playing: controls.playing,
    subscribePlaying
  })

  /** 画中画：本机文件同样自己开窗（原生画中画顶部只有页面来源） */
  const openPip = useCallback((): void => {
    if (!payload.fileUrl) return
    const at = position()?.currentTime ?? 0
    playbackRef.current.pause()
    window.api.pip
      .open({
        url: payload.fileUrl,
        type: hls ? 'm3u8' : 'auto',
        title,
        episode,
        position: at
      })
      .then((result) => {
        if (!result.ok) {
          playbackRef.current.resume()
          return
        }
        // 小窗已经开始加载 / 播放：本地整路停下来，画面盖黑
        setPipUrl(payload.fileUrl ?? null)
        playbackRef.current.suspend()
      })
      .catch(() => playbackRef.current.resume())
  }, [payload.fileUrl, hls, title, episode, position])

  useEffect(() => {
    openPipRef.current = openPip
  }, [openPip])

  // 小窗关掉：恢复本地加载，按它带回来的位置接着播
  useEffect(() => {
    return window.api.pip.onClosed(({ position: at }) => {
      setPipUrl(null)
      playbackRef.current.restore(at)
    })
  }, [])

  // 离开播放页（换片 / 关窗）：静默收掉小窗
  useEffect(() => {
    return () => {
      void window.api.pip.close({ notify: false })
    }
  }, [])

  const retryPlayback = (): void => {
    setPlayError('')
    retry()
  }

  return (
    <div className="player-app">
      <PlayerTitleBar title={title} episode={episode} countLabel={hls ? '离线缓存' : '本机文件'} />

      <div className="player-body">
        {/* 下载中心播缓存包时也有同一块投屏面板，钉住控制条的规则一样；画中画期间同样盖黑 */}
        <section
          className={`player-stage${cast.open ? ' is-cast-open' : ''}${pipOpen ? ' is-pip-open' : ''}`}
        >
          <div className="player-stage-art" ref={stageRef} />

          {!cast.state.active && <PlayerHud host={hudHost} title={title} episode={episode} />}

          {/* 截图提示（C-04）：portal 进播放器元素，全屏时也看得见 */}
          {screenshot.notice && playerHost && (
            <ScreenshotChip
              notice={screenshot.notice}
              host={playerHost}
              onOpenFolder={screenshot.openFolder}
              onDismiss={screenshot.dismiss}
            />
          )}

          {playError && (
            <div className="player-state is-overlay">
              <p className="player-state-title">{playError}</p>
              <div className="player-state-actions">
                <button type="button" className="player-btn" onClick={retryPlayback}>
                  重试
                </button>
              </div>
            </div>
          )}

          {cast.state.active && (
            <CastStage
              state={cast.state}
              onPause={cast.pause}
              onResume={cast.resume}
              onStop={cast.stop}
            />
          )}

          {cast.open && !cast.state.active && (
            <CastPanel
              devices={cast.devices}
              loading={cast.loading}
              error={cast.error}
              onRefresh={cast.refresh}
              onClose={cast.close}
              onStart={(device) => void cast.start(device)}
            />
          )}

          {/* 画中画在播：本地这一路停着，画面停在最后一帧，这层提示说明声音 / 画面去哪儿了 */}
          {pipOpen && (
            <div className="player-pip-hint" role="status">
              <div className="player-pip-hint-card">
                <p className="player-pip-hint-title">正在画中画播放</p>
                <p className="player-pip-hint-text">关掉小窗后从这里接着播</p>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

/**
 * 独立播放窗口的页面：先取主进程给的播放载荷，再交给按 token 挂载的会话组件。
 * 播放页固定深色，跟随主窗口的强调色与主题配色的深色那一份；面板开合状态放在这一层，换片不会重置。
 */
function PlayerApp({ initialAccent }: { initialAccent: string }): React.JSX.Element {
  const [payload, setPayload] = useState<PlayerPayload | null>(null)
  const [missing, setMissing] = useState(false)
  const [accentKey, setAccentKey] = useState(initialAccent)
  const [panelOpen, setPanelOpen] = useState(readPanelOpen)
  const [panelTab, setPanelTab] = useState<PlayerPanelTab>(readPanelTab)

  // 旧的三档布局已经删掉，清掉遗留的本地配置
  useEffect(() => {
    localStorage.removeItem(LEGACY_LAYOUT_KEY)
  }, [])

  useEffect(() => {
    localStorage.setItem(PANEL_OPEN_KEY, panelOpen ? '1' : '0')
  }, [panelOpen])

  useEffect(() => {
    localStorage.setItem(PANEL_TAB_KEY, panelTab)
  }, [panelTab])

  useEffect(() => {
    let alive = true
    void window.api.player.payload().then((value) => {
      if (!alive) return
      if (value) {
        setPayload(value)
      } else {
        setMissing(true)
      }
    })
    const off = window.api.player.onLoad((value) => setPayload(value))
    return () => {
      alive = false
      off()
    }
  }, [])

  // 主窗口切换强调色 / 主题配色：播放页固定深色，换的是深色那一份 CSS 变量，
  // 再更新 ArtPlayer 的主题色
  useEffect(() => {
    return window.api.appearance.onChange((value) => {
      applyPlayerAppearance(findAccent(value.accent), findTheme(value.theme))
      setAccentKey(value.accent)
    })
  }, [])

  // 控制条里的「选集」是开关：收起或在「简介」tab 时打开并切到剧集，
  // 已经停在剧集时再点一下收起；但从全屏退出来那一次只能算「打开」——
  // 全屏下面板在播放器外面根本看不见，当成收起就会出现「退出全屏后没有侧栏」
  const toggleEpisodes = useCallback(
    (fromFullscreen = false) => {
      if (!fromFullscreen && panelOpen && panelTab === 'episodes') {
        setPanelOpen(false)
        return
      }
      setPanelTab('episodes')
      setPanelOpen(true)
    },
    [panelOpen, panelTab]
  )

  // 右缘中部那颗按钮：只做开合，保留当前 tab
  const togglePanel = useCallback(() => {
    setPanelOpen((value) => !value)
  }, [])

  const changePanelTab = useCallback((tab: PlayerPanelTab) => setPanelTab(tab), [])

  const accent = findAccent(accentKey).dark

  if (!payload) {
    return (
      <div className="player-app">
        <PlayerTitleBar title={missing ? '无法播放' : '正在准备播放'} episode="" countLabel="" />
        <div className="player-body">
          <section className="player-stage">
            <div className="player-state is-error">
              <VideoCameraOutlined className="player-state-icon" />
              <p className="player-state-title">
                {missing ? '没有收到播放信息' : '正在读取播放信息…'}
              </p>
              {missing && <p className="player-state-hint">回到视频详情，重新点一集试试</p>}
            </div>
          </section>
        </div>
      </div>
    )
  }

  // 本机下载文件：播放页直接播，不按 videoId 取详情
  if (payload.fileUrl) {
    return <LocalSession key={payload.token} payload={payload} accent={accent} />
  }

  const videoId = payload.videoId
  if (typeof videoId !== 'number') {
    return (
      <div className="player-app">
        <PlayerTitleBar title="无法播放" episode="" countLabel="" />
        <div className="player-body">
          <section className="player-stage">
            <div className="player-state is-error">
              <VideoCameraOutlined className="player-state-icon" />
              <p className="player-state-title">没有收到播放信息</p>
              <p className="player-state-hint">回到列表重新点一集试试</p>
            </div>
          </section>
        </div>
      </div>
    )
  }

  return (
    <PlayerSession
      key={payload.token}
      payload={payload}
      videoId={videoId}
      accent={accent}
      panelOpen={panelOpen}
      panelTab={panelTab}
      onEpisodes={toggleEpisodes}
      onTogglePanel={togglePanel}
      onPanelTab={changePanelTab}
    />
  )
}

export default PlayerApp
