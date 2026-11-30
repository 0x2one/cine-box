/**
 * 播放页的数据整理入口：纯函数都在 `player-episodes.ts`，这里只保留需要浏览器
 * localStorage 的集数排序偏好，并把纯函数原样再导出——调用方继续从
 * './player-data' 导入即可，接口不变。
 */

export {
  analyzeNaming,
  buildLines,
  buildSourceSlots,
  circledNumber,
  describeEpisode,
  episodeCountLabel,
  episodeTitle,
  firstEpisodeIndex,
  groupBySource,
  isM3u8,
  lineName,
  lineOrdinal,
  type EpisodeLabel,
  type EpisodeNaming,
  type EpisodeOrder,
  type EpisodeUnit,
  type PendingSource,
  type PlayerEpisode,
  type PlayerLine,
  type PlayerSourceGroup,
  type PlayerSourceSlot
} from './player-episodes'

import type { EpisodeOrder } from './player-episodes'

export const EPISODE_ORDER_KEY = 'player-episode-order'

/** 读集数排序偏好；没存过或者值不合法都按倒序 */
export function readEpisodeOrder(): EpisodeOrder {
  return localStorage.getItem(EPISODE_ORDER_KEY) === 'asc' ? 'asc' : 'desc'
}
