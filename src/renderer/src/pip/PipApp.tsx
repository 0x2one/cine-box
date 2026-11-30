import { useCallback, useEffect, useRef, useState } from 'react'
import { CloseOutlined, ExportOutlined } from '@ant-design/icons'
import { findAccent } from '../theme/appearance'
import { useArtPlayer, type PlayerControlsState } from '../player/useArtPlayer'
import { useStreamUrl } from '../player/stream-url'

/**
 * 多久没动鼠标就把两条操作栏一起收起来（毫秒）。
 * 比 ArtPlayer 自己的 3 秒稍早一点，让「收」这件事由这里说了算（它只管指针不在控制条上的情况）。
 */
const CHROME_IDLE_MS = 2800

/** 播放位置从子组件回传给外层：关窗时要把进度交回主播放器 */
interface PlaybackRef {
  position: () => number
}

interface PipStageProps {
  payload: PipPayload
  /** 已经过代理转换的播放地址：远程流走本机代理，本机缓存 / 文件原样 */
  url: string
  accent: string
  playbackRef: React.RefObject<PlaybackRef>
  /** 把控制条的句柄交给外层：顶部操作栏要跟它同一个开关 */
  onControls: (controls: PlayerControlsState | null) => void
  onError: (message: string) => void
}

/**
 * 小窗里的播放器：只留播放 / 进度 / 时间这些控件，不要全屏、设置、倍速面板
 * （compact），避免在 480px 的小窗里挤成一排。
 */
function PipStage({
  payload,
  url,
  accent,
  playbackRef,
  onControls,
  onError
}: PipStageProps): React.JSX.Element {
  const stageRef = useRef<HTMLDivElement>(null)
  const { position, controls } = useArtPlayer({
    containerRef: stageRef,
    url,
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
   * 把控制条的句柄交给外层：小窗的顶部标题条跟它共用一个显隐开关（见下面 PipApp 里的计时）。
   * 句柄本身是稳定的（`useArtPlayer` 里 useMemo 出来的），换载荷重挂载时才重新交一次。
   */
  useEffect(() => {
    onControls(controls)
    return () => onControls(null)
  }, [controls, onControls])

  return <div className="pip-stage" ref={stageRef} />
}

/**
 * 画中画小窗的页面：顶部一条自己画的标题条（片名 + 集数 + 回到播放器 / 关闭），
 * 下面铺满播放器。
 *
 * 顶部这条和播放器底部的控制条是同一个开关（`.pip-app.is-idle`）：鼠标一动两条一起亮，
 * 停手几秒还没暂停就一起收，指针停在哪一条上都是这样——小窗里只留视频最干净。
 *
 * 之所以不用浏览器原生画中画：那颗「来源」标签是 Chromium 画的（开发时是 localhost:5173、
 * 打包后是 file://），页面改不了；自己开窗才能把片名和集数写上去。
 */
function PipApp({ initialAccent }: { initialAccent: string }): React.JSX.Element {
  const [payload, setPayload] = useState<PipPayload | null>(null)
  /** 播放器控制条的句柄：拿到之后才开始跟着它算显隐 */
  const [controls, setControls] = useState<PlayerControlsState | null>(null)
  /** 两条操作栏现在是不是收起来了 */
  const [barIdle, setBarIdle] = useState(false)
  const [error, setError] = useState('')
  const playbackRef = useRef<PlaybackRef>({ position: () => 0 })
  const accent = findAccent(initialAccent).dark
  /**
   * 播放地址统一过一遍代理（E-06）：正常入口传来的已经是本机代理地址，
   * 本机缓存 / cine-file 会被 useStreamUrl 原样放行，不会二次套代理。
   */
  const {
    url: streamUrl,
    pending: streamPending,
    fellBack: streamFellBack
  } = useStreamUrl(payload?.url)
  /** 代理转换失败已经回退到原始地址：和播放器错误共用底部提示，不静默降级 */
  const errorText = error || (streamFellBack ? '播放地址代理失败，已回退直连' : '')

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

  /*
   * 两条操作栏（顶部标题条 + 底部控制条）共用一个开关，规则只有一条：
   * 鼠标一动就都亮起来并重新计时，停手 CHROME_IDLE_MS 还没暂停就都收起来。
   *
   * 计时自己做，不能只跟 ArtPlayer 的 `control` 事件：它只在指针不在控制条上时才自动收
   * （`isHover`），小窗本来就只有巴掌大，指针常常正好停在控制条那一条上，于是控制条永远不收；
   * 反过来它又会用 `.art-hover` 让控制条在 `control` 事件之外亮着，顶部那条就跟不上，
   * 出现「下面在、上面没了」。这里统一按「多久没动鼠标」算，两条永远同进同退。
   */
  useEffect(() => {
    if (!controls) return
    let timer = 0

    const clear = (): void => {
      if (!timer) return
      window.clearTimeout(timer)
      timer = 0
    }
    /** 开始计时：到点还在播就收起来（暂停 / 播完时留着，那会儿用户正要操作） */
    const arm = (): void => {
      clear()
      timer = window.setTimeout(() => {
        timer = 0
        if (controls.playing()) controls.show(false)
      }, CHROME_IDLE_MS)
    }
    const reveal = (): void => {
      if (!controls.visible()) controls.show(true)
    }
    /** ArtPlayer 自己显隐（暂停 / 缓冲 / 播完 / 它自己的鼠标监听）也走这里 */
    const sync = (): void => {
      const shown = controls.visible()
      setBarIdle(!shown)
      if (shown) arm()
      else clear()
    }

    sync()
    const off = controls.subscribe(sync)

    const onMove = (): void => {
      reveal()
      arm()
    }
    // 捕获阶段挂：控制条 / 进度条上的事件也照样收到，不受 ArtPlayer 自己的监听顺序影响
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('mousedown', onMove, true)
    return () => {
      off()
      clear()
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('mousedown', onMove, true)
    }
  }, [controls])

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

      {payload && streamUrl ? (
        <PipStage
          key={payload.token}
          payload={payload}
          url={streamUrl}
          accent={accent}
          playbackRef={playbackRef}
          onControls={setControls}
          onError={setError}
        />
      ) : (
        <div className="pip-state">{streamPending ? '正在连接播放代理…' : '正在准备画中画…'}</div>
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

      {errorText && <p className="pip-error">{errorText}</p>}
    </div>
  )
}

export default PipApp
