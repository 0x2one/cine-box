import type { ScheduleTiming } from './video-types'

/** 每天固定时间点的格式：24 小时制 HH:mm */
export const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

export function isValidDailyTime(value: string): boolean {
  return DAILY_TIME_PATTERN.test(value)
}

/**
 * 下一次触发时间：按间隔就直接往后推，按每天固定时间点就取最近的 HH:mm。
 * 当天这个点还没到就排今天，已过（或正好到点）就排明天；时间按本地时区算。
 *
 * 「软件启动后」没有时间点：它由应用启动流程触发（每个自然日最多一次），
 * 这里返回空串，落到 next_run_at 上就是「定时器永远不判它到期」。
 */
export function nextRunAt(
  from: Date,
  timing: ScheduleTiming,
  intervalMinutes: number,
  dailyTime: string
): string {
  if (timing === 'startup') return ''
  if (timing === 'daily' && isValidDailyTime(dailyTime)) {
    const [hour, minute] = dailyTime.split(':').map(Number)
    const next = new Date(from)
    next.setHours(hour, minute, 0, 0)
    if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1)
    return next.toISOString()
  }
  return new Date(from.getTime() + intervalMinutes * 60_000).toISOString()
}

/**
 * 两个 ISO 时间是不是同一个本地自然日（「当天第一次启动」按用户本地时区算）。
 * 空串 / 非法时间一律算「不是今天」——从没跑过的计划今天该跑。
 */
export function isSameLocalDay(iso: string, reference: Date): boolean {
  if (!iso) return false
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return false
  return (
    date.getFullYear() === reference.getFullYear() &&
    date.getMonth() === reference.getMonth() &&
    date.getDate() === reference.getDate()
  )
}
