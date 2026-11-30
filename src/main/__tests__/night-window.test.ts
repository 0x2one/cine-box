import { describe, expect, it } from 'vitest'
import {
  formatNightWindow,
  isNightWindow,
  nextNightStart,
  NIGHT_END_HOUR,
  NIGHT_START_HOUR
} from '../night-window'

/** 本地时间更直观：所有断言都用本地构造的 Date，换时区不受影响 */
function localDate(year: number, month: number, day: number, hour = 0, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0)
}

describe('isNightWindow', (): void => {
  it('窗口内：23 点以后到午夜、午夜到 7 点以前', (): void => {
    expect(isNightWindow(localDate(2026, 11, 30, 23, 0))).toBe(true)
    expect(isNightWindow(localDate(2026, 11, 30, 23, 59))).toBe(true)
    expect(isNightWindow(localDate(2026, 12, 1, 0, 0))).toBe(true)
    expect(isNightWindow(localDate(2026, 12, 1, 3, 30))).toBe(true)
    expect(isNightWindow(localDate(2026, 12, 1, 6, 59))).toBe(true)
  })

  it('窗口外：白天与 7 点整点', (): void => {
    expect(isNightWindow(localDate(2026, 11, 30, 22, 59))).toBe(false)
    expect(isNightWindow(localDate(2026, 12, 1, 7, 0))).toBe(false)
    expect(isNightWindow(localDate(2026, 12, 1, 12, 0))).toBe(false)
    expect(isNightWindow(localDate(2026, 12, 1, 18, 45))).toBe(false)
  })

  it('23:00 边界：22:59:59 不算、23:00:00 算', (): void => {
    expect(isNightWindow(new Date(2026, 10, 30, 22, 59, 59, 999))).toBe(false)
    expect(isNightWindow(new Date(2026, 10, 30, 23, 0, 0, 0))).toBe(true)
  })

  it('07:00 边界：06:59:59 算、07:00:00 不算', (): void => {
    expect(isNightWindow(new Date(2026, 11, 1, 6, 59, 59, 999))).toBe(true)
    expect(isNightWindow(new Date(2026, 11, 1, 7, 0, 0, 0))).toBe(false)
  })

  it('跨天：23 点进窗口、跨过午夜仍在窗口里、7 点出窗口', (): void => {
    // 同一晚的三个时刻：进窗口 → 跨过午夜 → 出窗口
    expect(isNightWindow(localDate(2026, 12, 31, 23, 30))).toBe(true)
    expect(isNightWindow(localDate(2027, 1, 1, 0, 30))).toBe(true)
    expect(isNightWindow(localDate(2027, 1, 1, 7, 30))).toBe(false)
  })
})

describe('nextNightStart', (): void => {
  it('白天返回当天 23:00', (): void => {
    expect(nextNightStart(localDate(2026, 11, 30, 8, 0))).toBe(
      localDate(2026, 11, 30, 23, 0).getTime()
    )
    expect(nextNightStart(localDate(2026, 11, 30, 22, 59))).toBe(
      localDate(2026, 11, 30, 23, 0).getTime()
    )
  })

  it('正好 23:00 或已经过了，返回次日 23:00', (): void => {
    expect(nextNightStart(localDate(2026, 11, 30, 23, 0))).toBe(
      localDate(2026, 12, 1, 23, 0).getTime()
    )
    expect(nextNightStart(localDate(2026, 11, 30, 23, 30))).toBe(
      localDate(2026, 12, 1, 23, 0).getTime()
    )
  })

  it('凌晨仍在窗口里，下一次开始是当晚 23:00', (): void => {
    expect(nextNightStart(localDate(2026, 12, 1, 0, 30))).toBe(
      localDate(2026, 12, 1, 23, 0).getTime()
    )
    expect(nextNightStart(localDate(2026, 12, 1, 6, 59))).toBe(
      localDate(2026, 12, 1, 23, 0).getTime()
    )
  })

  it('跨年 / 跨月按本地日历加一天', (): void => {
    expect(nextNightStart(localDate(2026, 12, 31, 23, 10))).toBe(
      localDate(2027, 1, 1, 23, 0).getTime()
    )
    expect(nextNightStart(localDate(2027, 1, 31, 12, 0))).toBe(
      localDate(2027, 1, 31, 23, 0).getTime()
    )
  })

  it('返回值永远晚于 now，且落在窗口起点（23:00）', (): void => {
    const now = localDate(2026, 11, 30, 9, 15)
    const start = nextNightStart(now)
    expect(start).toBeGreaterThan(now.getTime())
    expect(new Date(start).getHours()).toBe(NIGHT_START_HOUR)
    expect(new Date(start).getMinutes()).toBe(0)
    expect(isNightWindow(new Date(start))).toBe(true)
  })
})

describe('formatNightWindow', (): void => {
  it('固定输出「23:00–07:00」', (): void => {
    expect(formatNightWindow()).toBe('23:00–07:00')
  })

  it('文案和常量一致', (): void => {
    expect(formatNightWindow()).toBe(
      `${String(NIGHT_START_HOUR).padStart(2, '0')}:00–${String(NIGHT_END_HOUR).padStart(2, '0')}:00`
    )
  })
})

describe('连续 48 小时逐小时', (): void => {
  it('每小时判定与「23 点后 / 7 点前」一致，下一次开始始终是最近的 23:00', (): void => {
    // 从一个普通日期的 0 点开始连跑 48 小时，覆盖两整天的窗口与两次跨午夜
    const start = localDate(2026, 11, 30, 0, 0)
    for (let offset = 0; offset < 48; offset += 1) {
      const now = new Date(start.getTime() + offset * 60 * 60 * 1000)
      const hour = now.getHours()
      expect(isNightWindow(now)).toBe(hour >= NIGHT_START_HOUR || hour < NIGHT_END_HOUR)

      const next = nextNightStart(now)
      expect(next).toBeGreaterThan(now.getTime())
      // 下一次开始不晚于 24 小时（窗口每天都有一次）
      expect(next - now.getTime()).toBeLessThanOrEqual(24 * 60 * 60 * 1000)
      const at = new Date(next)
      expect(at.getHours()).toBe(NIGHT_START_HOUR)
      expect(at.getMinutes()).toBe(0)
      expect(at.getSeconds()).toBe(0)
      expect(at.getMilliseconds()).toBe(0)
      // 到点那一刻必须已经在窗口里，否则定时器会错过整晚
      expect(isNightWindow(at)).toBe(true)
    }
  })
})
