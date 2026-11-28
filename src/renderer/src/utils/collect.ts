/** 采集相关文案与格式化：进度、采集、概览三个分区共用，避免各写一份 */

import { formatDateTime } from './format'

/** 采集状态文案 */
export const COLLECT_STATUS_TEXT: Record<CollectStatus, string> = {
  idle: '未采集',
  queued: '排队中',
  running: '采集中',
  paused: '已暂停',
  replacing: '全量替换中',
  done: '已完成',
  error: '出错'
}

/** 采集模式文案：全量 / 增量 / 检索（进度、采集、概览、日志共用一份） */
export function collectModeText(mode: string): string {
  if (mode === 'full') return '全量'
  if (mode === 'search') return '检索'
  return '增量'
}

/** 检索关键词状态文案：进度卡片上的词条用 */
export const SEARCH_WORD_TEXT: Record<SearchWordStatus, string> = {
  pending: '待检索',
  running: '检索中',
  done: '已采集',
  error: '失败'
}

/** 发起采集失败时的错误文案：采集、进度两处共用 */
export const COLLECT_ERRORS: Record<string, string> = {
  ALREADY_QUEUED: '同一模式与采集方式已在队列中，请稍后查看进度',
  INVALID_INPUT: '采集参数不合法',
  NOT_FOUND: '站点不存在，可能已被删除',
  CACHE_UNAVAILABLE: '缓存库不可用，请重启应用后重试',
  BUSY: '缓存正在清理，请稍后再试',
  SITE_DISABLED: '站点已禁用，先在「站点」里启用后再采集'
}

/** 采集状态对应的 antd Tag 颜色 */
export const COLLECT_STATUS_COLOR: Record<CollectStatus, string> = {
  idle: 'default',
  queued: 'processing',
  running: 'processing',
  paused: 'warning',
  replacing: 'processing',
  done: 'success',
  error: 'error'
}

/** 列表排序权重：越靠前越需要关注 */
export const COLLECT_STATUS_ORDER: Record<CollectStatus, number> = {
  running: 0,
  replacing: 1,
  queued: 2,
  error: 3,
  paused: 4,
  idle: 5,
  done: 6
}

/** 运行中与全量替换算同一档：进入替换阶段时卡片不换位置 */
function progressWeight(status: CollectStatus): number {
  return status === 'replacing' ? 0 : COLLECT_STATUS_ORDER[status]
}

/**
 * 进度列表排序：运行中（含全量替换）最前，其次排队、出错、暂停、未采集、已完成。
 *
 * 同一状态内只有「非运行中」按更新时间倒序；运行中的任务按开始时间升序，不再随进度
 * 事件变化——否则每落一页都会把那张卡片顶到最前面，多站点并行时列表会来回跳。
 * 两个时间都相同时用 id 兜底，保证排序结果确定。
 */
export function compareCollectProgress(
  left: VideoCollectProgress,
  right: VideoCollectProgress
): number {
  const byStatus = progressWeight(left.status) - progressWeight(right.status)
  if (byStatus !== 0) return byStatus
  const leftActive = left.status === 'running' || left.status === 'replacing'
  const rightActive = right.status === 'running' || right.status === 'replacing'
  if (leftActive && rightActive) {
    return left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id)
  }
  return right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id)
}

/** 间隔的短说明：30 分钟 / 6 小时 / 1.5 小时 */
export function formatInterval(minutes: number): string {
  if (minutes < 60) return `${minutes} 分钟`
  const hours = minutes / 60
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} 小时`
}

/**
 * 定时方式的短说明：每天 20:00 / 每 6 小时 / 软件启动后。
 * 卡片那一行很窄，所以这里只留最短的说法——「当天首次」由「计划：」那行表达，
 * 完整说明（每页多少条、含详情、启动续采）走悬停提示。
 */
export function formatScheduleTiming(
  schedule: Pick<VideoSchedule, 'timing' | 'intervalMinutes' | 'dailyTime'>
): string {
  if (schedule.timing === 'startup') return '软件启动后'
  return schedule.timing === 'daily'
    ? `每天 ${schedule.dailyTime}`
    : `每 ${formatInterval(schedule.intervalMinutes)}`
}

/** 定时计划的完整描述：卡片上的「定时」一行放不下时用它当悬停提示 */
export function describeSchedule(
  schedule: Pick<
    VideoSchedule,
    'timing' | 'intervalMinutes' | 'dailyTime' | 'pageSize' | 'cacheDetail' | 'resumeOnStartup'
  >
): string {
  return [
    schedule.timing === 'startup'
      ? '软件启动后（当天第一次打开应用时执行）'
      : formatScheduleTiming(schedule),
    schedule.resumeOnStartup ? '启动后继续上次没跑完的采集' : '',
    schedule.pageSize > 0 ? `每页 ${schedule.pageSize} 条` : '',
    schedule.cacheDetail ? '采集时同时生成详情缓存' : ''
  ]
    .filter(Boolean)
    .join(' · ')
}

/** 「下次运行」文案：软件启动后的计划没有时间点，写「当天首次启动」 */
export function formatScheduleNextRun(
  schedule: Pick<VideoSchedule, 'timing' | 'enabled' | 'nextRunAt'>
): string {
  if (!schedule.enabled) return '未启用'
  if (schedule.timing === 'startup') return '当天首次启动'
  return schedule.nextRunAt ? formatDateTime(schedule.nextRunAt, true) : '未启用'
}

/** 站点显示名；拿不到站点（已删除）时退化到 ID 前缀 */
export function siteLabel(site: Site | undefined | null, siteId = ''): string {
  if (site) return site.display || site.name
  return `已删除站点 ${siteId.slice(0, 8)}`
}

/** 采集进度主键：站点 + 模式 + 采集方式，与主进程 collect_progress.id 保持一致 */
export function collectProgressKey(
  siteId: string,
  mode: CollectMode,
  fetchRange: FetchRange
): string {
  return `${siteId}:${mode}:${fetchRange}`
}

/** 暂停 / 出错的任务既有断点也有失败页：可以接着采，也可以清空进度重来 */
export function isResumableStatus(status: CollectStatus): boolean {
  return status === 'paused' || status === 'error'
}

/** 上次手动采集是否勾了「同时生成详情缓存」 */
export const MANUAL_CACHE_DETAIL_KEY = 'collect-manual-cache-detail'

/** 手动采集的详情缓存选择；没记录过就按勾选处理（与采集弹窗默认值一致） */
export function manualCacheDetail(): boolean {
  return localStorage.getItem(MANUAL_CACHE_DETAIL_KEY) !== '0'
}
