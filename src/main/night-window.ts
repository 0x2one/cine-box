/**
 * 夜间下载窗口（F-04）的纯逻辑：每天 23:00 开始，次日 07:00 结束，跨午夜。
 *
 * 这里不 import electron / fs，也不读任何运行时状态：引擎只注入 `now` 调用这几个函数，
 * vitest 直接按本地时间构造 Date 就能测边界（23:00 / 07:00 / 跨天）。
 */

/** 窗口开始的小时：23:00（含） */
export const NIGHT_START_HOUR = 23
/** 窗口结束的小时：次日 07:00（不含，07:00 整点已经出窗口） */
export const NIGHT_END_HOUR = 7

/** 把小时补成两位的 HH:00，窗口文案和常量共用同一份，改时间不会只改一半 */
function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

/**
 * 现在是否在夜间窗口里。
 *
 * 窗口是 [23:00, 次日 07:00)：23:00 整点已经进窗口，07:00 整点已经出来。
 * 开始时间晚于结束时间，所以「今天 23 点以后」和「今天 7 点以前」都算窗口内。
 */
export function isNightWindow(now: Date): boolean {
  const hour = now.getHours()
  return hour >= NIGHT_START_HOUR || hour < NIGHT_END_HOUR
}

/**
 * 下一次窗口开始的毫秒时间戳。
 *
 * 今天 23:00 还没到就返回今天，已经到点（正好 23:00）或过了就返回明天；
 * 跨天用 setDate 交给 Date 处理，不手算 24 小时，夏令时切换也不会偏一小时。
 */
export function nextNightStart(now: Date): number {
  const next = new Date(now.getTime())
  next.setHours(NIGHT_START_HOUR, 0, 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  return next.getTime()
}

/** 窗口文案：「23:00–07:00」；设置页和下载中心页头都显示这一份说明 */
export function formatNightWindow(): string {
  return `${hourLabel(NIGHT_START_HOUR)}–${hourLabel(NIGHT_END_HOUR)}`
}
