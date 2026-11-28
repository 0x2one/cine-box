import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

/** 时钟文案：24 小时制的 HH:mm */
function clockText(): string {
  const now = new Date()
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

/**
 * 左上角的时间：对齐到分钟边界再更新，不跟着秒跳（只显示到分钟）。
 * 电脑从睡眠里醒来时定时器会晚一阵，下次触发会自己重新对齐。
 */
function useClock(): string {
  const [text, setText] = useState(clockText)

  useEffect(() => {
    let timer = 0
    const schedule = (): void => {
      const delay = 60_000 - (Date.now() % 60_000)
      timer = window.setTimeout(() => {
        setText(clockText())
        schedule()
      }, delay)
    }
    schedule()
    return () => window.clearTimeout(timer)
  }, [])

  return text
}

interface PlayerHudProps {
  /** createHudHost 建出来的挂载点；播放器还没建好时是 null */
  host: HTMLElement | null
  title: string
  /** 当前播放的集数，空串就不渲染那颗胶囊 */
  episode: string
}

/**
 * 全屏播放时浮在视频顶部的一行信息：左上是片名 + 集数，右上是当前时间。
 * 播放器一收起控制条，整条跟着淡出（见 player.css 的 .player-hud）。
 */
function PlayerHud({ host, title, episode }: PlayerHudProps): React.JSX.Element | null {
  const clock = useClock()
  if (!host) return null
  return createPortal(
    <>
      <div className="player-hud-heading">
        <span className="player-hud-title" title={title}>
          {title}
        </span>
        {episode && <span className="player-hud-episode">{episode}</span>}
      </div>
      <span className="player-hud-clock">{clock}</span>
    </>,
    host
  )
}

export default PlayerHud
