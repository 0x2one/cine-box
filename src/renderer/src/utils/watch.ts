/**
 * 「继续观看」与「播放历史」共用的文案工具。
 *
 * 两个入口的数据是同一条进度（`WatchRecentEntry`），剩余时长 / 集名的说法必须一致，
 * 所以放在这里，不各自复制一份。
 */

/** 秒数转 `12:34`（不足一分钟只给 `0:34`） */
export function clockText(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

/** 剩余时长文案：「剩 34 分钟」/「剩不到 1 分钟」/「已看 12:34」 */
export function remainingText(position: number, duration: number): string {
  if (duration <= 0) return `已看 ${clockText(position)}`
  const left = Math.max(0, duration - position)
  if (left < 60) return '即将看完'
  const minutes = Math.round(left / 60)
  if (minutes < 60) return `剩 ${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `剩 ${hours} 小时 ${rest} 分钟` : `剩 ${hours} 小时`
}

/** 集数文案：优先用采集到的集名，其次「第 N 集」 */
export function episodeText(entry: { episodeName: string; episodeIndex: number }): string {
  const name = entry.episodeName.trim()
  if (name) return name
  return `第 ${entry.episodeIndex + 1} 集`
}
