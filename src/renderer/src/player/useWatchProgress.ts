import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * 播放页的观看进度上报（A-02）与剧集进度快照（A-05）。
 *
 * - 播放中每 10 秒报一次；暂停 / 切集 / 播完 / 关窗时立刻补一次。
 * - 关窗最后一下用 `watch.report`（`ipcRenderer.send`，不等返回）；
 *   其余用 invoke，成功后把返回的行并进本地快照，剧集面板的进度条即时更新。
 * - 同一条进度按 `video_key + 来源 + 线路 + 集` 区分，多开一个播放窗也不会互相覆盖。
 */

export interface WatchTarget {
  videoId: number
  sourceId: number
  lineIndex: number
  episodeIndex: number
  episodeName: string
}

/** 进度行的本地键：和主进程的复合主键同一套顺序 */
export function watchKey(sourceId: number, lineIndex: number, episodeIndex: number): string {
  return `${sourceId}:${lineIndex}:${episodeIndex}`
}

/** 播放中每 10 秒上报一次 */
const REPORT_INTERVAL_MS = 10_000
/** 位置小于这个秒数就不写：刚打开还没播起来的那一下不该把已有进度冲掉 */
const MIN_REPORT_SECONDS = 3
/** 离结尾不到这个秒数算看完（与主进程的 WATCH_FINISH_MARGIN 不同：这里只用来提前报 finished） */
const FINISH_MARGIN = 20

export function useWatchProgress(options: {
  videoId: number
  /** 播放载荷 token：主进程据此丢弃过期会话 */
  token: number
  /** 当前集；换集时调用方先手动 report 一次再换 */
  target: WatchTarget | null
  position: () => { currentTime: number; duration: number } | null
  playing: () => boolean
}): {
  rows: Map<string, WatchProgressRow>
  report: (options?: { reset?: boolean; finished?: boolean; final?: boolean }) => void
} {
  const { videoId, token, target, position, playing } = options
  const [rows, setRows] = useState<Map<string, WatchProgressRow>>(new Map())
  /** 最新 target 放 ref：定时器 / pagehide 回调里读到的必须是最新一集 */
  const targetRef = useRef<WatchTarget | null>(target)
  const positionRef = useRef(position)
  const playingRef = useRef(playing)
  const lastSentRef = useRef(0)
  const lastPlayingRef = useRef(false)

  useEffect(() => {
    targetRef.current = target
    positionRef.current = position
    playingRef.current = playing
  })

  // 进入播放页拉一次该视频所有集的进度：剧集面板一打开就有标记
  useEffect(() => {
    let alive = true
    void window.api.watch
      .forVideo(videoId)
      .then((result) => {
        if (!alive || !result.ok) return
        const map = new Map<string, WatchProgressRow>()
        for (const row of result.items) {
          map.set(watchKey(row.sourceId, row.lineIndex, row.episodeIndex), row)
        }
        setRows(map)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [videoId])

  const report = useCallback(
    (reportOptions?: { reset?: boolean; finished?: boolean; final?: boolean }): void => {
      const current = targetRef.current
      if (!current) return
      const at = positionRef.current()
      if (!at) return
      const duration = Number.isFinite(at.duration) && at.duration > 0 ? at.duration : 0
      let seconds = Number.isFinite(at.currentTime) ? Math.max(0, at.currentTime) : 0
      // 短片（比 40 秒还短）用 5 秒判定，否则 duration - 20 变负数、一开播就算看完
      const margin = duration > FINISH_MARGIN * 2 ? FINISH_MARGIN : 5
      const finished =
        reportOptions?.finished === true || (duration > 0 && seconds >= duration - margin)
      if (finished && duration > 0) seconds = duration
      // 刚起播 / 换集后那一帧的位置没有意义，不写
      if (!reportOptions?.reset && !finished && seconds < MIN_REPORT_SECONDS) return

      const input: WatchProgressInput = {
        videoId: current.videoId,
        sourceId: current.sourceId,
        lineIndex: current.lineIndex,
        episodeIndex: current.episodeIndex,
        episodeName: current.episodeName,
        position: seconds,
        duration,
        token,
        ...(reportOptions?.reset ? { reset: true } : {}),
        ...(finished ? { finished: true } : {})
      }

      lastSentRef.current = Date.now()
      // 关窗最后一下不等返回：主进程收到就落库
      if (reportOptions?.final) {
        window.api.watch.report(input)
        return
      }
      void window.api.watch
        .progress(input)
        .then((result) => {
          if (!result.ok || !result.row) return
          const row = result.row
          setRows((previous) => {
            const next = new Map(previous)
            next.set(watchKey(row.sourceId, row.lineIndex, row.episodeIndex), row)
            return next
          })
        })
        .catch(() => {})
    },
    [token]
  )

  // 10 秒节流 + 暂停 / 播完补报：1 秒轮询一次播放状态就够，不额外订阅 hls.js 事件
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now()
      const isPlaying = playingRef.current()
      if (!isPlaying && lastPlayingRef.current) {
        // 暂停（含播完 / 拖动后暂停）：立刻把当前进度落库
        report()
      } else if (isPlaying && now - lastSentRef.current >= REPORT_INTERVAL_MS) {
        report()
      }
      lastPlayingRef.current = isPlaying
    }, 1000)
    return () => window.clearInterval(timer)
  }, [report])

  // 关窗 / 刷新：用 send 同步发最后一次
  useEffect(() => {
    const flush = (): void => report({ final: true })
    window.addEventListener('pagehide', flush)
    return () => window.removeEventListener('pagehide', flush)
  }, [report])

  return { rows, report }
}
