import { useCallback, useEffect, useRef, useState } from 'react'
import { CloseOutlined, ExportOutlined } from '@ant-design/icons'
import { findAccent } from '../theme/appearance'
import { useArtPlayer } from '../player/useArtPlayer'

/** 播放位置从子组件回传给外层：关窗时要把进度交回主播放器 */
interface PlaybackRef {
  position: () => number
}

interface PipStageProps {
  payload: PipPayload
  accent: string
  playbackRef: React.RefObject<PlaybackRef>
  /** 顶部操作栏跟着控制条一起显隐：这里只把「现在该不该收起」报给外层 */
  onBarIdle: (idle: boolean) => void
  onError: (message: string) => void
}

/**
 * 小窗里的播放器：只留播放 / 进度 / 时间这些控件，不要全屏、设置、倍速面板
 * （compact），避免在 480px 的小窗里挤成一排。
 */
function PipStage({
  payload,
  accent,
  playbackRef,
  onBarIdle,
  onError
}: PipStageProps): React.JSX.Element {
  const stageRef = useRef<HTMLDivElement>(null)
  const { position, controls } = useArtPlayer({
    containerRef: stageRef,
    url: payload.url,
    type: payload.type,
    accent,
    compact: true,
    startAt: payload.position,
    seekStep: 15,
    showEpisodes: false,
    onError
  })

  useEffect(() => {
    playbackRef.current = { position: () => position()?.currentTime ?? 0 }
  }, [position, playbackRef])

  /*
   * 顶部那条自绘操作栏跟播放器下方的控制条共用一个开关：ArtPlayer 每次显隐控制条都会发
   * `control` 事件（`art-control-show`），这里只把结果报给外层。
   * 订阅放在最靠近播放器的地方，小窗其余部分不用跟着每一次显隐重渲染。
   */
  useEffect(() => {
    const sync = (): void => onBarIdle(!controls.visible())
    // 先对一次现状：播放器刚建好时控制条是显示着的，别让标题条一上来就没了
    sync()
    return controls.subscribe(sync)
  }, [controls, onBarIdle])

  return <div className="pip-stage" ref={stageRef} />
}

/**
 * 画中画小窗的页面：顶部一条自己画的标题条（片名 + 集数 + 回到播放器 / 关闭），
 * 下面铺满播放器。
 *
 * 这条操作栏跟播放器下方的控制条一起自动收放（`.pip-app.is-idle`）：看片时画面干净，
 * 鼠标一动控制条回来，片名和「回到播放器 / 关闭」也跟着回来；暂停 / 加载时控制条常亮，
 * 操作栏也照常在。
 *
 * 之所以不用浏览器原生画中画：那颗「来源」标签是 Chromium 画的（开发时是 localhost:5173、
 * 打包后是 file://），页面改不了；自己开窗才能把片名和集数写上去。
 */
function PipApp({ initialAccent }: { initialAccent: string }): React.JSX.Element {
  const [payload, setPayload] = useState<PipPayload | null>(null)
  /** 顶部操作栏是否跟着控制条一起收起了 */
  const [barIdle, setBarIdle] = useState(false)
  const [error, setError] = useState('')
  const playbackRef = useRef<PlaybackRef>({ position: () => 0 })
  const accent = findAccent(initialAccent).dark

  useEffect(() => {
    let alive = true
    void window.api.pip.payload().then((value) => {
      if (alive && value) setPayload(value)
    })
    const off = window.api.pip.onLoad((value) => {
      setError('')
      setPayload(value)
    })
    return () => {
      alive = false
      off()
    }
  }, [])

  const title = payload?.title ?? ''
  const episode = payload?.episode ?? ''

  // 任务栏 / 窗口标题（窗口是无边框的，看不见，但系统里认这个）
  useEffect(() => {
    document.title = episode ? `${title} · ${episode} — 画中画` : `${title} — 画中画`
  }, [title, episode])

  // 每秒把位置报给主进程：直接关窗（Alt+F4 等）时只能靠它把进度带回主播放器
  useEffect(() => {
    const timer = window.setInterval(
      () => window.api.pip.report(playbackRef.current.position()),
      1000
    )
    return () => window.clearInterval(timer)
  }, [])

  const close = useCallback((focusPlayer: boolean) => {
    void window.api.pip.close({ position: playbackRef.current.position(), focusPlayer })
  }, [])

  return (
    <div className={`pip-app${barIdle ? ' is-idle' : ''}`}>
      {/* 标题条浮在画面上：这层 scrim 负责压暗，标题条本身是透明的、只当拖拽区 */}
      <div className="pip-scrim" aria-hidden="true" />

      <header className="pip-head">
        <span className="pip-title" title={title}>
          {title || '正在准备画中画…'}
        </span>
        {episode && <span className="pip-episode">{episode}</span>}
      </header>

      {payload ? (
        <PipStage
          key={payload.token}
          payload={payload}
          accent={accent}
          playbackRef={playbackRef}
          onBarIdle={setBarIdle}
          onError={setError}
        />
      ) : (
        <div className="pip-state">正在准备画中画…</div>
      )}

      {/*
        两颗按钮单独放在播放器后面：整个画面是拖拽区，Chromium 按 DOM / 绘制顺序
        叠加 `-webkit-app-region`，排在拖拽区之后的 no-drag 才能真正把它抠出来。
        塞在标题条里时它排在 `.pip-stage` 之前，被那一整块拖拽区盖掉，点不动。
      */}
      <div className="pip-head-actions">
        <button
          type="button"
          className="pip-head-btn"
          onClick={() => close(true)}
          title="回到播放器"
          aria-label="回到播放器"
        >
          <ExportOutlined />
        </button>
        <button
          type="button"
          className="pip-head-btn is-close"
          onClick={() => close(false)}
          title="关闭画中画"
          aria-label="关闭画中画"
        >
          <CloseOutlined />
        </button>
      </div>

      {error && <p className="pip-error">{error}</p>}
    </div>
  )
}

export default PipApp
