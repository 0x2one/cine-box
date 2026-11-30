import { describe, expect, it } from 'vitest'
import { isSameLocalDay, isValidDailyTime, nextRunAt } from '../schedule-time'

/** 本地时间更直观：所有断言都用本地构造的 Date，换时区不受影响 */
function localDate(year: number, month: number, day: number, hour = 0, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0)
}

describe('isValidDailyTime', (): void => {
  it('只接受 24 小时制的 HH:mm', (): void => {
    expect(isValidDailyTime('00:00')).toBe(true)
    expect(isValidDailyTime('23:59')).toBe(true)
    expect(isValidDailyTime('9:00')).toBe(false)
    expect(isValidDailyTime('24:00')).toBe(false)
    expect(isValidDailyTime('08:60')).toBe(false)
    expect(isValidDailyTime('')).toBe(false)
  })
})

describe('nextRunAt', (): void => {
  it('按间隔直接往后推', (): void => {
    const from = localDate(2026, 1, 1, 8)
    expect(nextRunAt(from, 'interval', 30, '')).toBe(
      new Date(from.getTime() + 30 * 60_000).toISOString()
    )
    expect(nextRunAt(from, 'interval', 24 * 60, '')).toBe(
      new Date(from.getTime() + 24 * 60 * 60_000).toISOString()
    )
  })

  it('每天固定时间：当天还没到就排今天', (): void => {
    const from = localDate(2026, 1, 1, 8)
    expect(nextRunAt(from, 'daily', 60, '09:30')).toBe(localDate(2026, 1, 1, 9, 30).toISOString())
  })

  it('每天固定时间：正好到点或已经过了就排明天（跨天）', (): void => {
    const exact = localDate(2026, 1, 1, 9, 30)
    expect(nextRunAt(exact, 'daily', 60, '09:30')).toBe(localDate(2026, 1, 2, 9, 30).toISOString())
    expect(nextRunAt(localDate(2026, 12, 31, 23, 30), 'daily', 60, '00:15')).toBe(
      localDate(2027, 1, 1, 0, 15).toISOString()
    )
  })

  it('每日时间不合法时退回按间隔计算', (): void => {
    const from = localDate(2026, 1, 1, 8)
    expect(nextRunAt(from, 'daily', 60, '25:00')).toBe(
      new Date(from.getTime() + 60 * 60_000).toISOString()
    )
    expect(nextRunAt(from, 'daily', 60, '')).toBe(
      new Date(from.getTime() + 60 * 60_000).toISOString()
    )
  })

  it('「软件启动后」没有时间点，返回空串', (): void => {
    expect(nextRunAt(localDate(2026, 1, 1, 8), 'startup', 60, '09:30')).toBe('')
  })
})

describe('isSameLocalDay', (): void => {
  const reference = localDate(2026, 5, 20, 12)

  it('按本地自然日比较', (): void => {
    expect(isSameLocalDay(localDate(2026, 5, 20, 0, 5).toISOString(), reference)).toBe(true)
    expect(isSameLocalDay(localDate(2026, 5, 21, 0, 5).toISOString(), reference)).toBe(false)
  })

  it('空串 / 非法时间都算「不是今天」', (): void => {
    expect(isSameLocalDay('', reference)).toBe(false)
    expect(isSameLocalDay('不是时间', reference)).toBe(false)
  })
})
