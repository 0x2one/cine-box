import type { DownloadKind } from './download-store'

/** 下载记录里「带详情的播放页」需要的那几列：只取定位信息，不依赖 fs / electron */
export interface DownloadPlayRecord {
  kind: DownloadKind
  videoId?: number
  sourceId?: number
  lineIndex?: number
  episodeIndex?: number
}

/** 带详情的播放页起播位置：和播放页的 PlayerOpenInput 是同一套字段 */
export interface DownloadDetailTarget {
  videoId: number
  sourceId: number
  lineIndex: number
  episodeIndex: number
}

function usableId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function usableIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * 下载中心点「播放」时该打开哪种播放页（默认仍是只播本机缓存包的最小播放页）。
 *
 * 只有下面几条同时成立才返回带详情的起播位置：
 * - 设置 › 播放里打开了「下载中心播放时打开带详情的播放页」；
 * - 记录是 HLS 缓存包，并且带着完整的线路定位（视频 / 来源 / 线路 / 集数）；
 * - 视频还在缓存库里 —— 缓存被清掉之后详情页只会显示错误页，退回最小播放页还能照常看；
 * - 不是边下边看：只有 partial 清单时播的是本机那一份，详情页没有对应入口。
 *
 * 返回 null 表示按原来的方式播本机文件。
 */
export function resolveDownloadDetailTarget(input: {
  record: DownloadPlayRecord
  /** 设置 › 播放 ›「下载中心播放时打开带详情的播放页」 */
  enabled: boolean
  /** 边下边看（只有 partial playlist，正式 playlist 还没写出来） */
  live: boolean
  /** 记录里的 videoId 在缓存库里还能查到 */
  videoAvailable: boolean
}): DownloadDetailTarget | null {
  if (!input.enabled || input.live || !input.videoAvailable) return null
  const { record } = input
  if (record.kind !== 'hls') return null
  const { videoId, sourceId, lineIndex, episodeIndex } = record
  if (
    !usableId(videoId) ||
    !usableId(sourceId) ||
    !usableIndex(lineIndex) ||
    !usableIndex(episodeIndex)
  ) {
    return null
  }
  return { videoId, sourceId, lineIndex, episodeIndex }
}
