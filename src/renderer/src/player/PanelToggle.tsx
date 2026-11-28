import { useEffect, useState } from 'react'
import { LeftOutlined, RightOutlined } from '@ant-design/icons'
import type { PlayerControlsState } from './useArtPlayer'

interface PanelToggleProps {
  /** 侧边面板是否展开 */
  open: boolean
  /** 投屏面板打开期间控制条被钉住（见 player.css 的 is-cast-open），按钮也跟着留着 */
  pinned: boolean
  controls: PlayerControlsState
  onToggle: () => void
}

/**
 * 播放器右缘中部的面板开合按钮。
 *
 * 面板收起时它只是浮在画面上的一颗按钮，画面上的控制条都收起来了，它也不该还留着一颗
 * 孤零零的钮，所以订阅 ArtPlayer 的 control 事件跟着控制条一起隐身（.is-idle）。
 * 订阅只在这一颗按钮里做，不把控制条状态提到播放会话上——否则每次显隐都要重渲染整块面板。
 * 面板展开时它贴着自己的面板、投屏面板打开时控制条被钉住，这两种情况都照常在。
 */
function PanelToggle({ open, pinned, controls, onToggle }: PanelToggleProps): React.JSX.Element {
  // 播放器刚建好时控制条是收起的，之后每次显隐都会收到 control 事件，所以初值直接给 false
  const [shown, setShown] = useState(false)

  useEffect(() => controls.subscribe(() => setShown(controls.visible())), [controls])

  const idle = !open && !pinned && !shown

  return (
    <button
      type="button"
      className={`player-panel-toggle${idle ? ' is-idle' : ''}`}
      onClick={onToggle}
      title={open ? '收起侧边面板' : '展开侧边面板'}
      aria-label={open ? '收起侧边面板' : '展开侧边面板'}
      aria-expanded={open}
      tabIndex={idle ? -1 : 0}
    >
      {open ? <LeftOutlined /> : <RightOutlined />}
    </button>
  )
}

export default PanelToggle
