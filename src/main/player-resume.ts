/**
 * 续播进度的起播位置该不该用在这次播放载荷上（纯逻辑，主进程与单测共用）。
 *
 * 普通卡片只给 videoId，载荷不指定任何一集，进度里的来源 / 线路 / 集数就一起带上了；
 * 但下载中心「带详情的播放页」会显式指定来源 / 线路 / 集数，这时如果进度记的是另一集，
 * 就不能把它的起播位置 seek 过来，否则一打开就停在别的集的时间点上。
 */

/** 播放定位：来源 / 线路 / 集数的原始下标，缺省表示「没指定」 */
export interface PlaybackLocator {
  sourceId?: number
  lineIndex?: number
  episodeIndex?: number
}

export interface ResumeProgress extends PlaybackLocator {
  startTime: number
}

/** 载荷里指定了的字段必须和进度一致；没指定的字段不参与判断 */
function locatorFits(locator: PlaybackLocator, progress: PlaybackLocator): boolean {
  if (locator.sourceId !== undefined && progress.sourceId !== locator.sourceId) return false
  if (locator.lineIndex !== undefined && progress.lineIndex !== locator.lineIndex) return false
  if (locator.episodeIndex !== undefined && progress.episodeIndex !== locator.episodeIndex) {
    return false
  }
  return true
}

/**
 * 返回这次播放该用的续播位置：没有进度、或者进度属于另一集时返回 undefined（从头播）。
 * `locator` 是载荷里显式指定的定位（`player:open` / `downloads:play` 传进来的那几个字段）。
 */
export function resolveResumeStart(
  locator: PlaybackLocator | null | undefined,
  progress: ResumeProgress | null | undefined
): number | undefined {
  if (!progress) return undefined
  const startTime = Number(progress.startTime)
  if (!Number.isFinite(startTime) || startTime <= 0) return undefined
  if (!locator) return startTime
  return locatorFits(locator, progress) ? startTime : undefined
}
