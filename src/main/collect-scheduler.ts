import type { CollectLogStore } from './collect-log-store'
import type { CollectScheduleStore } from './collect-schedule-store'
import { isSameLocalDay, nextRunAt } from './schedule-time'
import type { VideoCollector } from './video-collector'
import type { VideoCollectProgress, VideoSchedule } from './video-types'

export interface CollectScheduler {
  start: () => void
  stop: () => void
  /** 立即检查一次到期计划（启动补跑与测试用） */
  tick: () => Promise<void>
  /**
   * 应用启动时补做两件事：
   * 1. 继续上次被退出打断的采集（计划里「启动后继续」勾着的站点）；
   * 2. 跑「软件启动后」且今天还没跑过的计划。
   */
  startup: () => Promise<void>
}

const TICK_MS = 30_000

/**
 * 定时调度器：每 30 秒查一次到期计划，只负责入队，不直接访问站点。
 * 启动时过期计划只补跑一次；入队失败也推进 next_run_at，避免每 30 秒重试。
 *
 * 「软件启动后」不靠 next_run_at（它没有时间点，next_run_at 为空、定时器永远不判它到期），
 * 由 startup() 在每个自然日的第一次启动时触发；同一天再启动不会重复。
 */
export function createCollectScheduler(options: {
  schedules: CollectScheduleStore
  collector: VideoCollector
  logs: CollectLogStore
  /** 站点被禁用时跳过这次定时任务（时间照常推进，不重复触发） */
  isSiteDisabled?: (siteId: string) => boolean
  /** 被应用退出 / 崩溃打断、还能接着采的进度（启动后继续用） */
  interruptedTasks?: (siteId: string) => VideoCollectProgress[]
}): CollectScheduler {
  const { schedules, collector, logs } = options
  let timer: ReturnType<typeof setInterval> | null = null
  let ticking = false
  let running = false

  async function runSchedule(schedule: VideoSchedule): Promise<void> {
    const now = new Date()
    // 先推进时间：即使入队失败也不重复触发
    const next = nextRunAt(now, schedule.timing, schedule.intervalMinutes, schedule.dailyTime)
    schedules.markRun(schedule.siteId, now.toISOString(), next)
    // 站点禁用期间不采集：时间已经推进，重新启用后按自己的节奏继续
    if (options.isSiteDisabled?.(schedule.siteId)) {
      logs.append({
        level: 'warn',
        siteId: schedule.siteId,
        mode: schedule.mode,
        fetchRange: schedule.fetchRange,
        message: '站点已禁用，跳过本次定时采集',
        detail: 'SITE_DISABLED'
      })
      return
    }
    const result = await collector.enqueue(
      {
        siteId: schedule.siteId,
        mode: schedule.mode,
        fetchRange: schedule.fetchRange,
        cacheDetail: schedule.cacheDetail,
        // 保存计划时探测到的真实页大小；0 表示当时没探到，采集器按默认 100
        pageSize: schedule.pageSize || undefined
      },
      'schedule'
    )
    if (!result.ok) {
      logs.append({
        level: 'warn',
        siteId: schedule.siteId,
        mode: schedule.mode,
        fetchRange: schedule.fetchRange,
        message: '定时采集未能入队',
        detail: result.error ?? ''
      })
    }
  }

  /**
   * 继续这个站点被退出打断的采集：按进度自己的模式 / 采集方式重新入队，
   * 采集器按断点接着翻页（prepareTask 见到 interrupted 不会清零页码）。
   * 返回已经接上的「模式:采集方式」集合，「软件启动后」用它判断今天这次是否已经算跑过。
   */
  async function resumeInterrupted(schedule: VideoSchedule): Promise<Set<string>> {
    const resumed = new Set<string>()
    const rows = options.interruptedTasks?.(schedule.siteId) ?? []
    for (const row of rows) {
      const key = `${row.mode}:${row.fetchRange}`
      if (resumed.has(key)) continue
      // 检索的断点在关键词上：listInterruptedProgress 只留下还没跑完的词
      const words = row.mode === 'search' ? (row.words ?? []).map((word) => word.word) : undefined
      const result = await collector.enqueue(
        {
          siteId: schedule.siteId,
          mode: row.mode,
          fetchRange: row.fetchRange,
          cacheDetail: schedule.cacheDetail,
          pageSize: row.pageSize || schedule.pageSize || undefined,
          ...(words ? { words } : {})
        },
        'schedule'
      )
      // ALREADY_QUEUED 说明它已经在跑（比如用户刚手动点了继续），也算接上了
      if (!result.ok && result.error !== 'ALREADY_QUEUED') {
        logs.append({
          level: 'warn',
          siteId: schedule.siteId,
          mode: row.mode,
          fetchRange: row.fetchRange,
          message: '启动后继续采集失败',
          detail: result.error ?? ''
        })
        continue
      }
      resumed.add(key)
      logs.append({
        level: 'info',
        siteId: schedule.siteId,
        mode: row.mode,
        fetchRange: row.fetchRange,
        message: '启动后继续上次未完成的采集',
        detail: row.page > 0 ? `从第 ${row.page + 1} 页继续` : '从第 1 页继续'
      })
    }
    return resumed
  }

  async function startup(): Promise<void> {
    let list: VideoSchedule[]
    try {
      list = schedules.list()
    } catch {
      return
    }
    const now = new Date()
    for (const schedule of list) {
      if (!schedule.enabled) continue
      // 禁用站点既不继续也不补跑；计划本身保留，重新启用后照常生效
      if (options.isSiteDisabled?.(schedule.siteId)) continue
      const resumed = schedule.resumeOnStartup
        ? await resumeInterrupted(schedule)
        : new Set<string>()
      if (schedule.timing !== 'startup') continue
      // 当天已经跑过这个计划的启动采集（自适应本地自然日）
      if (isSameLocalDay(schedule.lastRunAt, now)) continue
      if (resumed.has(`${schedule.mode}:${schedule.fetchRange}`)) {
        // 今天这次启动采集 = 刚才接着跑的那个任务，记一次运行即可，别再起第二个
        schedules.markRun(schedule.siteId, now.toISOString(), '')
        logs.append({
          level: 'info',
          siteId: schedule.siteId,
          mode: schedule.mode,
          fetchRange: schedule.fetchRange,
          message: '启动后继续了上次未完成的采集，今天的启动采集不再重复触发',
          detail: ''
        })
        continue
      }
      logs.append({
        level: 'info',
        siteId: schedule.siteId,
        mode: schedule.mode,
        fetchRange: schedule.fetchRange,
        message: '当天第一次启动，按计划开始定时采集',
        detail: ''
      })
      await runSchedule(schedule)
    }
  }

  async function tick(): Promise<void> {
    if (!running || ticking) return
    ticking = true
    try {
      const due = schedules.due(new Date().toISOString())
      for (const schedule of due) {
        try {
          await runSchedule(schedule)
        } catch {
          logs.append({
            level: 'error',
            siteId: schedule.siteId,
            mode: schedule.mode,
            fetchRange: schedule.fetchRange,
            message: '定时采集触发失败',
            detail: 'SCHEDULE'
          })
        }
      }
    } catch {
      // 计划表读取失败时下一轮再试
    } finally {
      ticking = false
    }
  }

  return {
    start: () => {
      if (timer) return
      running = true
      // 先补做启动相关的事，再看有没有过期计划：两者都只入队，先后顺序只影响排队次序
      void (async () => {
        try {
          await startup()
        } catch {
          // 启动补做失败不挡住正常调度
        }
        await tick()
      })()
      timer = setInterval(() => void tick(), TICK_MS)
    },
    stop: () => {
      running = false
      if (timer) clearInterval(timer)
      timer = null
    },
    tick,
    startup
  }
}
