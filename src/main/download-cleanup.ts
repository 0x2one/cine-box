import type { DownloadRecord, DownloadRecordView, DownloadStore } from './download-store'

/**
 * 下载自动清理（F-03）。
 *
 * 缓存目录不能无限长：设置里打开「自动清理」后，按「保留天数 / 总量上限」删掉最旧的
 * 已完成记录（连缓存包与导出的 MP4 一起删），失败 / 取消 / 暂停的记录不碰。
 * - 正在播放的记录由调用方通过 `isProtected` 排除，避免删到一半播放中断；
 * - 决策是纯函数（`planDownloadCleanup`），执行器只负责 cancel → remove；
 * - 启动 5 分钟后跑一次，每次缓存完成后防抖 60 秒再跑，设置变更后 2 秒跑一次。
 */

export interface DownloadCleanupSettings {
  enabled: boolean
  /** 保留天数；0 = 不按时间限制 */
  maxAgeDays: number
  /** 缓存总容量上限（字节）；0 = 不按体积限制 */
  maxBytes: number
}

/** 纯计算用的记录快照：只取清理需要看的字段 */
export interface DownloadCleanupCandidate {
  id: string
  status: DownloadRecord['status']
  createdAt: string
  completedAt: string
  /** 缓存包 / 文件的字节数 */
  size: number
  /** 导出的 MP4 字节数；没导出过为 0 */
  mp4Size: number
  /** 正在播放 / 正在使用，不能删 */
  protected?: boolean
}

export interface DownloadCleanupPlan {
  /** 按计划要删的记录 id */
  ids: string[]
  /** 这些记录占用的字节数（约等于能释放的体积） */
  freedBytes: number
  /** 因为是「正在播放」而跳过的已完成记录数 */
  skippedProtected: number
}

export type DownloadCleanupReason = 'startup' | 'download' | 'settings' | 'manual'

export interface DownloadCleanupResult {
  /** ISO 时间 */
  ranAt: string
  reason: DownloadCleanupReason
  /** 真的删掉的记录数 */
  removed: number
  /** 释放的字节数（按删前记录的体积估算） */
  freedBytes: number
  /** 因为正在播放 / 正在使用而跳过的记录数 */
  skippedPlaying: number
  /** 开关关闭或上一轮还没跑完，这一轮没做事 */
  skipped?: boolean
}

export interface DownloadCleanupStatus {
  enabled: boolean
  running: boolean
  last: DownloadCleanupResult | null
}

export interface DownloadCleanup {
  /** 立刻跑一轮；返回本轮结果 */
  run: (reason: DownloadCleanupReason) => Promise<DownloadCleanupResult>
  /** 安排一轮（防抖）：重复调用只保留最后安排的这一次 */
  schedule: (reason: DownloadCleanupReason, delayMs?: number) => void
  status: () => DownloadCleanupStatus
  dispose: () => void
}

const DAY_MS = 24 * 60 * 60 * 1000

/** 默认防抖间隔：缓存完成 / 改设置后不必立刻扫一遍全部记录 */
export const CLEANUP_DELAY_BY_REASON: Record<DownloadCleanupReason, number> = {
  startup: 5 * 60 * 1000,
  download: 60 * 1000,
  settings: 2 * 1000,
  manual: 0
}

function toTime(iso: string): number {
  const value = Date.parse(iso)
  return Number.isFinite(value) ? value : 0
}

function bytesOf(record: DownloadCleanupCandidate): number {
  return Math.max(0, record.size) + Math.max(0, record.mp4Size)
}

/**
 * 计算这一轮要删哪些记录（纯函数）。
 *
 * 1. 先删超过保留天数的已完成记录（`completedAt` 缺失时退回 `createdAt`）；
 * 2. 仍超过总量上限时，从最旧的已完成记录开始继续删，直到降到上限以下；
 * 3. 只有 `done` 的记录会被删，失败 / 取消 / 暂停 / 进行中的记录与 `protected` 记录一律跳过。
 *
 * 总量按**全部记录**的体积统计（失败 / 暂停的记录也占磁盘），但可删的只有已完成的那部分，
 * 所以极端情况下可能删光已完成记录仍然超标 —— 这时就停在「能删的都删了」。
 */
export function planDownloadCleanup(
  records: readonly DownloadCleanupCandidate[],
  settings: DownloadCleanupSettings,
  now: number = Date.now()
): DownloadCleanupPlan {
  if (!settings.enabled) {
    return { ids: [], freedBytes: 0, skippedProtected: 0 }
  }

  const totalBytes = records.reduce((sum, record) => sum + bytesOf(record), 0)
  const deletable = records.filter((record) => record.status === 'done' && !record.protected)
  const skippedProtected = records.filter(
    (record) => record.status === 'done' && Boolean(record.protected)
  ).length

  const chosen = new Set<string>()
  let freedBytes = 0

  if (settings.maxAgeDays > 0) {
    const expireBefore = now - settings.maxAgeDays * DAY_MS
    for (const record of deletable) {
      // 时间解析失败按「很久以前」处理：这种记录留着也说不清来历
      const at = toTime(record.completedAt) || toTime(record.createdAt)
      if (at <= expireBefore) {
        chosen.add(record.id)
        freedBytes += bytesOf(record)
      }
    }
  }

  if (settings.maxBytes > 0 && totalBytes - freedBytes > settings.maxBytes) {
    let remaining = totalBytes - freedBytes
    const rest = deletable
      .filter((record) => !chosen.has(record.id))
      .sort(
        (a, b) =>
          (toTime(a.completedAt) || toTime(a.createdAt)) -
            (toTime(b.completedAt) || toTime(b.createdAt)) ||
          // 时间完全一样时按 id 稳定排序，测试与多次运行结果一致
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      )
    for (const record of rest) {
      if (remaining <= settings.maxBytes) break
      chosen.add(record.id)
      freedBytes += bytesOf(record)
      remaining -= bytesOf(record)
    }
  }

  return { ids: [...chosen], freedBytes, skippedProtected }
}

/** 把存储层给的视图转成纯计算用的快照 */
export function cleanupCandidateOf(view: DownloadRecordView): DownloadCleanupCandidate {
  return {
    id: view.id,
    status: view.status,
    createdAt: view.createdAt,
    completedAt: view.completedAt,
    size: view.size,
    // MP4 被手动删掉时不再计入体积，免得按不存在的文件做决策
    mp4Size: view.mp4Exists ? view.mp4Size : 0
  }
}

export interface DownloadCleanupOptions {
  store: DownloadStore
  /** 删文件前先让下载引擎停下这些记录（已完成记录本来就是空操作，留作兜底） */
  cancelMany: (ids: string[]) => Promise<void>
  getSettings: () => DownloadCleanupSettings
  /** 正在播放 / 正在使用的记录不能删 */
  isProtected: (id: string) => boolean
  /** 跑完一轮（包括被跳过）后回调，用来通知界面刷新 */
  onResult?: (result: DownloadCleanupResult) => void
}

export function createDownloadCleanup(options: DownloadCleanupOptions): DownloadCleanup {
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let running = false
  let last: DownloadCleanupResult | null = null
  /** 上一轮跑着时又被安排的那一轮：等这一轮结束补跑，不丢触发 */
  let pending: DownloadCleanupReason | null = null

  function clearTimers(): void {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }

  function emptyResult(reason: DownloadCleanupReason, skipped: boolean): DownloadCleanupResult {
    return {
      ranAt: new Date().toISOString(),
      reason,
      removed: 0,
      freedBytes: 0,
      skippedPlaying: 0,
      ...(skipped ? { skipped: true } : {})
    }
  }

  async function execute(reason: DownloadCleanupReason): Promise<DownloadCleanupResult> {
    const settings = options.getSettings()
    if (!settings.enabled) {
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
    let result: DownloadCleanupResult
    try {
      const views = options.store.list()
      const candidates = views.map((view) => ({
        ...cleanupCandidateOf(view),
        // 正在播放 / 正在导出的记录只统计、不删
        protected: options.isProtected(view.id)
      }))
      const plan = planDownloadCleanup(candidates, settings)
      if (plan.ids.length > 0) {
        // 先停下任务再删，避免删到正在写的分片（已完成记录这一步是空操作）
        await options.cancelMany(plan.ids).catch(() => {})
        options.store.remove(plan.ids, { deleteFiles: true })
      }
      result = {
        ranAt: new Date().toISOString(),
        reason,
        removed: plan.ids.length,
        freedBytes: plan.freedBytes,
        skippedPlaying: plan.skippedProtected
      }
    } catch {
      // 清理失败不影响下载与播放：记成「这轮没做事」，等下一个触发点再来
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
    schedule: (reason, delayMs) => {
      if (timers.size > 0) clearTimers()
      const delay = Math.max(0, delayMs ?? CLEANUP_DELAY_BY_REASON[reason])
      const timer = setTimeout(() => {
        timers.delete(timer)
        void execute(reason)
      }, delay)
      timers.add(timer)
    },
    status: () => ({ enabled: options.getSettings().enabled, running, last }),
    dispose: () => {
      clearTimers()
      pending = null
    }
  }
}
