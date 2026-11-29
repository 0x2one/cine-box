import type { BrowserWindow } from 'electron'
import type { DownloadRecord, DownloadStatus } from './download-store'

/**
 * 下载任务栏进度（F-02）。
 *
 * 主窗口最小化后只剩任务栏那一条，所以把「这一批缓存任务的总体进度」写进窗口进度条：
 * - 下载中 + 排队中的任务一起算，暂停 / 完成 / 失败 / 取消都不占分母；
 * - 本轮已经完成的任务按 100% 计入：只算未完成的话，每换一集分母就少一条，
 *   3 集一起下会看到 0 → 66% → 0 → 99% 的回落；
 * - 一条下载中 / 排队中的任务都没有时清除进度条（全部暂停也就不占任务栏了）；
 * - Linux 只有 Unity 系启动器认这个接口，其它桌面调了也是空操作，直接跳过；
 * - 只按整数百分比写原生接口：分片级进度事件一秒好几次，没必要每次都进 shell。
 *
 * 这里只管任务栏，不碰下载记录本身；调用方在记录变化后调 `refresh()`。
 */

export interface DownloadProgressSummary {
  /** 有任务还没下完（下载中或排队）；false 时任务栏不显示进度 */
  active: boolean
  /** 0–1，本轮缓存任务的总体进度（已完成的按 100% 计入） */
  fraction: number
  /** 还没下完的任务数（下载中 + 排队中） */
  tasks: number
}

/**
 * 把下载记录折算成任务栏要的一个总进度。
 *
 * 总字节要等 playlist 解析、甚至下完才知道，所以单条进度优先用 `receivedBytes / totalBytes`，
 * 拿不到总大小时退回记录里的百分比——两者都是「这一集下了多少」，不会因为分片大小不均跳。
 */
export function summarizeDownloads(
  records: readonly DownloadRecord[],
  /** 本轮已经下完的任务数（由调用方跟踪状态变化得出） */
  completed = 0
): DownloadProgressSummary {
  let tasks = 0
  let sum = 0
  for (const record of records) {
    // 暂停的任务不计：用户主动停下的，不该继续占着任务栏
    if (record.status !== 'downloading' && record.status !== 'waiting') continue
    tasks += 1
    const ratio =
      record.totalBytes > 0 ? record.receivedBytes / record.totalBytes : record.progress / 100
    sum += Math.min(Math.max(ratio, 0), 1)
  }
  const total = tasks + completed
  return {
    active: tasks > 0,
    fraction: total > 0 ? (completed + sum) / total : 0,
    tasks
  }
}

const ACTIVE_STATUSES: DownloadStatus[] = ['downloading', 'waiting']
const FINISHED_STATUSES: DownloadStatus[] = ['done', 'failed', 'canceled']

const isUnfinished = (status: DownloadStatus): boolean => ACTIVE_STATUSES.includes(status)
const isFinished = (status: DownloadStatus): boolean => FINISHED_STATUSES.includes(status)

export interface DownloadTaskbar {
  /** 记录变化后重算一次；窗口还没建好时只更新计数，不写原生接口 */
  refresh: () => void
  /** 退出前清掉，别把上一条进度留在任务栏上 */
  dispose: () => void
}

export function createDownloadTaskbar(options: {
  window: () => BrowserWindow | null
  records: () => readonly DownloadRecord[]
}): DownloadTaskbar {
  /** 上一次写进任务栏的值（`<窗口 id>:<百分比>` / `none`）：没变化就不重复调原生接口 */
  let applied = ''
  /** 本轮已经下完的任务数：避免每换一集进度条掉回 0 */
  let completed = 0
  /** 本轮算过 100% 的记录 id：重试 / 继续时要能扣回去 */
  const counted = new Set<string>()
  /** 上一次看到的每一条记录的状态：靠状态迁移判断「这一集下完了」 */
  const statuses = new Map<string, DownloadStatus>()

  /** Linux 上只有 Unity 系启动器支持任务栏进度，别的桌面调了也是空操作，直接不调 */
  function supported(): boolean {
    return process.platform !== 'linux'
  }

  /** 先按状态迁移维护「本轮完成数」，再算总进度 */
  function track(records: readonly DownloadRecord[]): void {
    const present = new Set<string>()
    for (const record of records) {
      present.add(record.id)
      const previous = statuses.get(record.id)
      if (previous === record.status) continue
      statuses.set(record.id, record.status)
      // 第一次见到的记录（启动时读盘）不参与本轮统计
      if (!previous) continue
      if (isUnfinished(previous) && isFinished(record.status)) {
        completed += 1
        counted.add(record.id)
      } else if (counted.has(record.id) && isUnfinished(record.status)) {
        // 失败 / 完成的任务重新入队：它不再是「已完成」
        completed = Math.max(0, completed - 1)
        counted.delete(record.id)
      }
    }
    // 记录被删掉后不用再跟踪；已经算过的完成数保留（那部分活确实干完了）
    for (const id of statuses.keys()) {
      if (!present.has(id)) statuses.delete(id)
    }
    for (const id of counted) {
      if (!present.has(id)) counted.delete(id)
    }
  }

  function clear(win: BrowserWindow): void {
    try {
      // 负数是 Electron 约定的「移除进度条」
      win.setProgressBar(-1)
    } catch {
      // 个别 Linux 桌面 / 被系统禁用时会抛错，静默跳过，不影响下载本身
    }
  }

  function apply(): void {
    if (!supported()) return
    const records = options.records()
    // 窗口还没建好时也照常跟踪状态：窗口重建后能接着算这一批
    track(records)
    const summary = summarizeDownloads(records, completed)
    // 一轮任务全部结束（完成 / 失败 / 取消 / 暂停）：清掉进度条，下一批从头算
    if (!summary.active) {
      completed = 0
      counted.clear()
      statuses.clear()
    }
    const win = options.window()
    if (!win || win.isDestroyed()) return
    // 窗口 id 也进 key：窗口重建后要把进度补到新窗口上，不能因为百分比没变就跳过
    const key = `${win.id}:${summary.active ? String(Math.round(summary.fraction * 100)) : 'none'}`
    if (key === applied) return
    applied = key
    try {
      if (summary.active) {
        win.setProgressBar(Math.min(Math.max(summary.fraction, 0), 1), { mode: 'normal' })
      } else {
        clear(win)
      }
    } catch {
      // 同上：任务栏进度失败不能打断下载
    }
  }

  return {
    refresh: apply,
    dispose: () => {
      const win = options.window()
      applied = ''
      completed = 0
      counted.clear()
      statuses.clear()
      if (!supported() || !win || win.isDestroyed()) return
      clear(win)
    }
  }
}
