/**
 * 全局下载限速（F-01）：一个共享的令牌桶，所有缓存任务、所有分片并发都从这里领令牌。
 *
 * 为什么是「队列 + 定时唤醒」而不是每个调用自己 sleep：
 * - 分片并发 3、同时下载任务 2 时会有 6 条请求同时在读字节，各自算各自的等待会互相叠加，
 *   实际速率会明显偏低甚至抖动；集中在一个队列里按序发令牌，总速率才是设定值。
 * - 限速值每次唤醒都重新读（`getLimit()`），所以设置里改小立刻生效，已经在跑的任务不用打断。
 * - 等待期间可以用 `AbortSignal` 退出（取消 / 暂停下载），不会把任务吊死。
 *
 * 桶容量按「0.2 秒的流量」给，允许一点点突发（否则每个分片都要等整段时长的令牌，
 * 进度条会一顿一顿），但不会一次把整集全放出去。
 */

export interface RateLimiter {
  /** 领 `bytes` 字节的令牌；返回的 Promise 在限速放开、或 signal 中止时 settle */
  take: (bytes: number, signal?: AbortSignal) => Promise<void>
  /** 当前限速（字节 / 秒），0 = 不限 */
  limit: () => number
}

interface Waiter {
  bytes: number
  resolve: () => void
  reject: (error: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

export function createRateLimiter(getLimit: () => number): RateLimiter {
  /** 当前可用令牌（字节） */
  let tokens = 0
  let updatedAt = Date.now()
  const queue: Waiter[] = []
  let timer: NodeJS.Timeout | null = null

  const limitNow = (): number => Math.max(0, Number(getLimit()) || 0)

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  /**
   * 按流逝时间补令牌。桶容量 = max(0.2 秒流量, 64KB, 本次要的字节数)：
   * 容量必须能装下一次请求（一个分片 50KB、限速 150KB/s 时 0.2 秒只有 30KB），
   * 否则「等不到这么多令牌」会永远卡住 —— 这是第一版踩过的坑。
   * 多出来的部分不预支：仍然按 (needed - tokens) / limit 等够时间才放行。
   */
  const refill = (need = 0): number => {
    const now = Date.now()
    const limit = limitNow()
    if (limit <= 0) {
      tokens = 0
      updatedAt = now
      return 0
    }
    const elapsed = Math.max(0, now - updatedAt)
    updatedAt = now
    const capacity = Math.max(limit * 0.2, 64 * 1024, need)
    tokens = Math.min(Math.max(tokens + (elapsed * limit) / 1000, 0), capacity)
    return limit
  }

  const settleAborted = (waiter: Waiter): void => {
    if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener('abort', waiter.onAbort)
    waiter.reject(new Error('ABORT'))
  }

  const pump = (): void => {
    clearTimer()
    for (;;) {
      const waiter = queue[0]
      if (!waiter) return
      if (waiter.signal?.aborted) {
        queue.shift()
        settleAborted(waiter)
        continue
      }
      const limit = refill(Math.max(1, waiter.bytes))
      // 限速被关掉：队列里剩下的全放行，不再等
      if (limit <= 0) {
        queue.shift()
        if (waiter.onAbort && waiter.signal) {
          waiter.signal.removeEventListener('abort', waiter.onAbort)
        }
        waiter.resolve()
        continue
      }
      const needed = Math.max(1, waiter.bytes)
      if (tokens >= needed) {
        tokens -= needed
        queue.shift()
        if (waiter.onAbort && waiter.signal) {
          waiter.signal.removeEventListener('abort', waiter.onAbort)
        }
        waiter.resolve()
        continue
      }
      // 还差多少毫秒才够这一笔；至少 5ms，避免空转
      const waitMs = Math.max(5, Math.ceil(((needed - tokens) / limit) * 1000))
      timer = setTimeout(pump, waitMs)
      return
    }
  }

  const take = (bytes: number, signal?: AbortSignal): Promise<void> => {
    if (limitNow() <= 0) return Promise.resolve()
    if (signal?.aborted) return Promise.reject(new Error('ABORT'))
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { bytes, resolve, reject, signal }
      if (signal) {
        waiter.onAbort = (): void => {
          const index = queue.indexOf(waiter)
          if (index >= 0) queue.splice(index, 1)
          signal.removeEventListener('abort', waiter.onAbort as () => void)
          reject(new Error('ABORT'))
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      queue.push(waiter)
      pump()
    })
  }

  return { take, limit: limitNow }
}
