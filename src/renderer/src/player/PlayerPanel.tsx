import EpisodePanel from './EpisodePanel'
import PlayerInfo from './PlayerInfo'
import QueuePanel from './QueuePanel'
import type { EpisodeNaming, PlayerLine, PlayerSourceSlot } from './player-data'

export type PlayerPanelTab = 'episodes' | 'info' | 'queue'

interface PlayerPanelProps {
  tab: PlayerPanelTab
  onTab: (tab: PlayerPanelTab) => void
  lines: PlayerLine[]
  /** 播放源条：可点的线路 + 还在补详情的来源 */
  slots: PlayerSourceSlot[]
  line: PlayerLine
  onLine: (line: PlayerLine) => void
  episodeIndex: number
  onEpisode: (index: number) => void
  autoNext: boolean
  onAutoNext: (value: boolean) => void
  detail: VideoDetail | null
  /** 当前线路名，简介里显示在元信息里 */
  lineLabel: string
  /** 当前线路的集名风格 */
  naming: EpisodeNaming
  /** 视频分类（综艺 / 剧情片…） */
  category: string
  /** 头部 / 简介里的集数文案：「共 12 期」「单集」「共 2 个版本」 */
  countLabel: string
  /** 当前线路每一集的缓存状态（原始 episodes 下标） */
  cacheStates: Map<number, 'done' | 'active' | 'paused' | 'failed'>
  /** 当前线路每一集的观看进度（原始 episodes 下标）：右下角 2px 进度条 / 实心点 */
  watchStates: Map<number, { percent: number; finished: boolean }>
  /** 批量入队请求进行中 */
  cacheBusy: boolean
  /** 多选批量缓存：一次提交当前线路的若干集 */
  onCacheEpisodes: (indexes: number[]) => void
  /** 播放队列（A-09）：非空时才出现「队列」tab */
  queue: PlayerQueueState | null
  onQueuePlay: (index: number) => void
  onQueueRemove: (index: number) => void
  onQueueClear: () => void
}

/**
 * 播放器右侧的停靠面板：剧集 / 简介两个 tab（有队列时多一个「队列」）。
 * 面板本身不滚动，剧集用内部的网格滚，简介整体滚；头部固定。
 * 头部只有这几个 tab：收起 / 展开统一走播放器右缘那颗 `.player-panel-toggle`。
 */
function PlayerPanel({
  tab,
  onTab,
  lines,
  slots,
  line,
  onLine,
  episodeIndex,
  onEpisode,
  autoNext,
  onAutoNext,
  detail,
  lineLabel,
  naming,
  category,
  countLabel,
  cacheStates,
  watchStates,
  cacheBusy,
  onCacheEpisodes,
  queue,
  onQueuePlay,
  onQueueRemove,
  onQueueClear
}: PlayerPanelProps): React.JSX.Element {
  const tabs: { value: PlayerPanelTab; label: string }[] = [
    { value: 'episodes', label: '剧集' },
    { value: 'info', label: '简介' }
  ]
  if (queue && queue.items.length > 0) tabs.push({ value: 'queue', label: '队列' })

  return (
    <aside className="player-panel" aria-label="剧集与简介">
      <div className="player-panel-head">
        <div className="player-panel-tabs" role="tablist" aria-label="播放信息">
          {tabs.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={tab === item.value}
              className={`player-panel-tab${tab === item.value ? ' is-active' : ''}`}
              onClick={() => onTab(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className={`player-panel-body is-${tab}`} role="tabpanel">
        {tab === 'episodes' && (
          <EpisodePanel
            lines={lines}
            slots={slots}
            line={line}
            onLine={onLine}
            episodeIndex={episodeIndex}
            onEpisode={onEpisode}
            autoNext={autoNext}
            onAutoNext={onAutoNext}
            naming={naming}
            category={category}
            cacheStates={cacheStates}
            watchStates={watchStates}
            cacheBusy={cacheBusy}
            onCacheEpisodes={onCacheEpisodes}
          />
        )}
        {tab === 'info' && (
          <PlayerInfo detail={detail} line={line} lineLabel={lineLabel} countLabel={countLabel} />
        )}
        {tab === 'queue' && queue && (
          <QueuePanel
            queue={queue}
            currentIndex={queue.index}
            onPlay={onQueuePlay}
            onRemove={onQueueRemove}
            onClear={onQueueClear}
          />
        )}
      </div>
    </aside>
  )
}

export default PlayerPanel
