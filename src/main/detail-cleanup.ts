/**
 * 详情缓存自动清理（E-08）。
 *
 * 详情 JSON 存在 `userData/Data/videos`，体积到 GB 级后不能无限长：
 * 默认开启，先按保留天数删掉过期条目，再按「最久没有被读取」删到总量上限以下。
 * - 决策是纯函数（`planDetailCleanup`），不 import electron / fs，能直接单测；
 * - 执行器只负责定时、互斥与分批执行（删除 → 重置索引），文件操作由 `remove` 注入；
 * - 正在播放 / 最近 30 分钟播放过的视频由调用方通过 `isProtected` 排除；
 * - 启动 5 分钟后跑一次，之后每天一次；改设置后由主进程立刻跑一轮。
 */

export interface DetailCleanupLimits {
  enabled: boolean
  /** 保留天数；0 = 不按时间限制 */
  maxAgeDays: number
  /** 详情文件总容量上限（字节）；0 = 不按体积限制 */
  maxBytes: number
}

/** 纯计算用的条目快照：只取清理需要看的字段 */
export interface DetailCleanupEntry {
  /** 唯一键（详情索引的 source id） */
  key: string
  /** 所属视频 id：正在播放 / 最近播放的判断按它来 */
  videoId: number
  /** 详情文件字节数 */
  bytes: number
  /** 最后读取时间（ISO）；缺失 / 非法按「很久以前」处理 */
  accessedAt: string
  /** 正在播放 / 最近播放过，不能删 */
  protected?: boolean
  /** 详情文件相对路径（执行器删除时用；纯函数忽略） */
  path?: string
}

export interface DetailCleanupPlan {
  /** 按计划要删的条目 key（按访问时间从旧到新） */
  keys: string[]
  /** 这些条目占用的字节数（约等于能释放的体积） */
  freedBytes: number
  /** 因为是「正在播放 / 最近播放」而跳过的条目数 */
  skippedProtected: number
}

export type DetailCleanupReason = 'startup' | 'daily' | 'settings' | 'manual'

export interface DetailCleanupResult {
  /** ISO 时间 */
  ranAt: string
  reason: DetailCleanupReason
  /** 真的处理掉的条目数 */
  removed: number
  /** 文件 rename 成功、真正释放的字节数 */
  freedBytes: number
  /** 因为正在播放 / 最近播放而跳过的条目数 */
  skippedProtected: number
  /** 开关关闭或上一轮还没跑完，这一轮没做事 */
  skipped?: boolean
}

export interface DetailCleanupStatus {
  enabled: boolean
  running: boolean
  last: DetailCleanupResult | null
}

export interface DetailCleanup {
  /** 立刻跑一轮；返回本轮结果 */
  run: (reason: DetailCleanupReason) => Promise<DetailCleanupResult>
  /** 启动后延迟跑一次（默认 5 分钟） */
  scheduleStartup: (delayMs?: number) => void
  /** 每天跑一次（默认 24 小时）；重复调用会替换旧的定时器 */
  scheduleDaily: (intervalMs?: number) => void
  status: () => DetailCleanupStatus
  dispose: () => void
}

const DAY_MS = 24 * 60 * 60 * 1000

/** 启动后第一次清理的延迟：别和首屏 / 采集抢磁盘 */
export const DETAIL_CLEANUP_STARTUP_DELAY = 5 * 60 * 1000
/** 每天一次 */
export const DETAIL_CLEANUP_INTERVAL = DAY_MS
/** 每批处理的条目数：批间让出事件循环，5GB 机械盘也不会卡住主进程 */
export const DETAIL_CLEANUP_BATCH = 50

function toTime(iso: string): number {
  const value = Date.parse(iso)
  return Number.isFinite(value) ? value : 0
}

function bytesOf(entry: DetailCleanupEntry): number {
  return Math.max(0, entry.bytes)
}

function byAccessedAt(a: DetailCleanupEntry, b: DetailCleanupEntry): number {
  return toTime(a.accessedAt) - toTime(b.accessedAt) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

/**
 * 计算这一轮要删哪些详情（纯函数）。
 *
 * 1. 先删超过保留天数的条目（`accessedAt` 缺失 / 解析失败按过期处理）；
 * 2. 仍超过总量上限时，按 `accessedAt` 升序（最久没读的优先）继续删，直到降到上限以下；
 * 3. `protected` 的条目只统计、不删。
 *
 * 总量按**全部条目**的体积统计（正在播放的也占磁盘），可删的只有非保护条目，
 * 所以极端情况下删光可删条目仍然超标 —— 这时就停在「能删的都删了」。
 */
export function planDetailCleanup(
  entries: readonly DetailCleanupEntry[],
  limits: DetailCleanupLimits,
  now: number = Date.now()
): DetailCleanupPlan {
  if (!limits.enabled) {
    return { keys: [], freedBytes: 0, skippedProtected: 0 }
  }

  const totalBytes = entries.reduce((sum, entry) => sum + bytesOf(entry), 0)
  const deletable = entries.filter((entry) => !entry.protected)
  const skippedProtected = entries.length - deletable.length

  const chosen = new Set<DetailCleanupEntry>()
  let freedBytes = 0

  if (limits.maxAgeDays > 0) {
    const expireBefore = now - limits.maxAgeDays * DAY_MS
    for (const entry of deletable) {
      if (toTime(entry.accessedAt) <= expireBefore) {
        chosen.add(entry)
        freedBytes += bytesOf(entry)
      }
    }
  }

  if (limits.maxBytes > 0 && totalBytes - freedBytes > limits.maxBytes) {
    let remaining = totalBytes - freedBytes
    const rest = deletable.filter((entry) => !chosen.has(entry)).sort(byAccessedAt)
    for (const entry of rest) {
      if (remaining <= limits.maxBytes) break
      chosen.add(entry)
      freedBytes += bytesOf(entry)
      remaining -= bytesOf(entry)
    }
  }

  return {
    keys: [...chosen].sort(byAccessedAt).map((entry) => entry.key),
    freedBytes,
    skippedProtected
  }
}

export interface DetailCleanupOptions {
  /** 列出当前所有详情条目（由详情缓存实现：索引 + 文件 mtime 兜底） */
  list: () => Promise<DetailCleanupEntry[]> | DetailCleanupEntry[]
  /**
   * 把一批文件挪进 `videos-trash` 再后台删除，返回真正释放的字节数。
   * 必须容错：文件已不在当作成功，单条失败不影响其它条目。
   */
  remove: (entries: DetailCleanupEntry[]) => Promise<number>
  /**
   * 文件挪走后重置索引（`detail_hash` / `detail_accessed_at` 置空，保留 `detail_path`）。
   * 由主进程保证逐条容错。
   */
  reset: (entries: DetailCleanupEntry[]) => void
  getSettings: () => DetailCleanupLimits
  /** 正在播放 / 最近播放过的视频不能删 */
  isProtected: (videoId: number) => boolean
  /** 跑完一轮（包括被跳过）后回调，用来通知界面刷新 */
  onResult?: (result: DetailCleanupResult) => void
}

/** 让出主线程一个事件循环：批量 rename + 索引写入之间调用 */
function yieldToLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

export function createDetailCleanup(options: DetailCleanupOptions): DetailCleanup {
  const startupTimers = new Set<ReturnType<typeof setTimeout>>()
  let dailyTimer: ReturnType<typeof setInterval> | null = null
  let running = false
  let last: DetailCleanupResult | null = null
  /** 上一轮跑着时又被安排的那一轮：等这一轮结束补跑，不丢触发 */
  let pending: DetailCleanupReason | null = null

  function emptyResult(reason: DetailCleanupReason, skipped: boolean): DetailCleanupResult {
    return {
      ranAt: new Date().toISOString(),
      reason,
      removed: 0,
      freedBytes: 0,
      skippedProtected: 0,
      ...(skipped ? { skipped: true } : {})
    }
  }

  async function execute(reason: DetailCleanupReason): Promise<DetailCleanupResult> {
    const limits = options.getSettings()
    if (!limits.enabled) {
      last = emptyResult(reason, true)
      options.onResult?.(last)
      return last
    }
    if (running) {
      // 把触发记下来，等当前这轮结束再补跑；返回「跳过」不阻塞调用方
      pending = reason
      return emptyResult(reason, true)
    }

    running = true
    let result: DetailCleanupResult
    try {
      const entries = await options.list()
      const candidates: DetailCleanupEntry[] = entries.map((entry) => ({
        ...entry,
        protected: Boolean(entry.protected) || options.isProtected(entry.videoId)
      }))
      const plan = planDetailCleanup(candidates, limits)
      const byKey = new Map(candidates.map((entry) => [entry.key, entry]))
      const targets = plan.keys
        .map((key) => byKey.get(key))
        .filter((entry): entry is DetailCleanupEntry => entry !== undefined)
      let removed = 0
      let freedBytes = 0
      // 分批执行：每批 rename → 重置索引 → 让出事件循环
      for (let index = 0; index < targets.length; index += DETAIL_CLEANUP_BATCH) {
        const batch = targets.slice(index, index + DETAIL_CLEANUP_BATCH)
        try {
          freedBytes += await options.remove(batch)
        } catch {
          // 这一批文件删不掉（被占用 / 权限）：索引照常重置，下一轮或读详情时再补
        }
        try {
          options.reset(batch)
        } catch {
          // 索引重置失败不中断整轮清理
        }
        removed += batch.length
        if (index + DETAIL_CLEANUP_BATCH < targets.length) await yieldToLoop()
      }
      result = {
        ranAt: new Date().toISOString(),
        reason,
        removed,
        freedBytes,
        skippedProtected: plan.skippedProtected
      }
    } catch {
      // 清理失败不影响详情读取与播放：记成「这轮没做事」，等下一个触发点再来
      result = emptyResult(reason, true)
    } finally {
      running = false
    }
    last = result
    options.onResult?.(result)
    // 上一轮期间又被触发过：紧接着补跑一轮
    if (pending) {
      const nextReason = pending
      pending = null
      void execute(nextReason)
    }
    return result
  }

  return {
    run: execute,
    scheduleStartup: (delayMs) => {
      const delay = Math.max(0, delayMs ?? DETAIL_CLEANUP_STARTUP_DELAY)
      const timer = setTimeout(() => {
        startupTimers.delete(timer)
        void execute('startup')
      }, delay)
      startupTimers.add(timer)
    },
    scheduleDaily: (intervalMs) => {
      if (dailyTimer) clearInterval(dailyTimer)
      dailyTimer = setInterval(
        () => {
          void execute('daily')
        },
        Math.max(1000, intervalMs ?? DETAIL_CLEANUP_INTERVAL)
      )
    },
    status: () => ({ enabled: options.getSettings().enabled, running, last }),
    dispose: () => {
      for (const timer of startupTimers) clearTimeout(timer)
      startupTimers.clear()
      if (dailyTimer) {
        clearInterval(dailyTimer)
        dailyTimer = null
      }
      pending = null
    }
  }
}
