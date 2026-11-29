import { CloseOutlined, PlayCircleFilled } from '@ant-design/icons'

/**
 * 播放队列面板（A-09）：从收藏 / 搜索「连播」带过来的待播列表。
 * 队列只在主进程里维护，这里只负责展示与三个动作（播放某一项 / 移除 / 清空）。
 */
interface QueuePanelProps {
  queue: PlayerQueueState
  /** 当前正在播的那一项下标 */
  currentIndex: number
  onPlay: (index: number) => void
  onRemove: (index: number) => void
  onClear: () => void
}

function QueuePanel({
  queue,
  currentIndex,
  onPlay,
  onRemove,
  onClear
}: QueuePanelProps): React.JSX.Element {
  return (
    <section className="episode-panel queue-panel" aria-label="播放队列">
      <div className="episode-head">
        <span className="episode-total">共 {queue.items.length} 部</span>
        <span className="episode-now">
          <span className="episode-now-label">正在播放</span>
          <span className="episode-now-episode">第 {currentIndex + 1} 部</span>
        </span>
      </div>

      <div className="queue-list">
        {queue.items.map((item, index) => {
          const active = index === currentIndex
          return (
            <div
              key={`${item.videoId}-${index}`}
              className={`queue-item${active ? ' is-active' : ''}`}
            >
              <button
                type="button"
                className="queue-item-play"
                title={active ? `正在播放《${item.title}》` : `播放《${item.title}》`}
                aria-current={active ? 'true' : undefined}
                onClick={() => onPlay(index)}
              >
                <PlayCircleFilled className="queue-item-icon" />
                <span className="queue-item-title">{item.title || '未命名视频'}</span>
              </button>
              <button
                type="button"
                className="queue-item-remove"
                title="从队列移除"
                aria-label={`从队列移除《${item.title}》`}
                onClick={() => onRemove(index)}
              >
                <CloseOutlined />
              </button>
            </div>
          )
        })}
      </div>

      <div className="queue-actions">
        <button type="button" className="player-btn is-ghost" onClick={onClear}>
          清空队列
        </button>
      </div>
    </section>
  )
}

export default QueuePanel
