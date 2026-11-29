/**
 * 渲染层错误上报（E-07）：把 window.onerror / unhandledrejection 和 React ErrorBoundary
 * 抓到的错误丢给主进程，写进 `Data/Logs/main.log`。
 *
 * 为什么还要自己兜一层：
 * - 主进程只能看到「渲染进程挂了」，看不到它为什么挂；
 * - 用户报「打不开 / 卡死」时，最常见的信息就是一条 JS 报错，没有它只能靠猜；
 * - 上报要防刷屏：同一条错误 10 秒内只报一次（错误循环里 onerror 会被疯狂触发）。
 */

/** 上报间隔：同一条错误（message + 前 200 字堆栈）在这个窗口内只报一次 */
const DEDUPE_MS = 10_000

interface Seen {
  at: number
}

const seen = new Map<string, Seen>()

function keyOf(message: string, stack: string): string {
  return `${message}::${stack.slice(0, 200)}`
}

export function reportRendererError(input: {
  message: string
  stack?: string
  source?: string
}): void {
  const message = String(input.message || '未知错误').slice(0, 500)
  const stack = String(input.stack || '').slice(0, 4000)
  const key = keyOf(message, stack)
  const now = Date.now()
  const previous = seen.get(key)
  if (previous && now - previous.at < DEDUPE_MS) return
  seen.set(key, { at: now })
  // 最多记 50 个 key，省得长会话里 map 越攒越大
  if (seen.size > 50) {
    const oldest = [...seen.entries()].sort((left, right) => left[1].at - right[1].at)[0]
    if (oldest) seen.delete(oldest[0])
  }
  try {
    void window.api.log
      .error({
        message,
        stack,
        source: `${input.source || 'window'} · ${window.location.hash || window.location.pathname}`
      })
      .catch(() => {})
  } catch {
    // preload 还没就绪 / 不在 Electron 里跑：静默丢弃
  }
}

/** 在渲染入口调一次：挂上全局错误钩子 */
export function installErrorReporting(): void {
  window.addEventListener('error', (event) => {
    // 资源加载失败（img / script）不冒泡到 window.onerror，但也可能说明服务异常；
    // 这里只报真正的 JS 异常，普通事件没有 error 对象
    const error = event.error as Error | undefined
    if (error) {
      reportRendererError({
        message: error.message || String(event.message || 'JS 异常'),
        stack: error.stack,
        source: 'window.onerror'
      })
      return
    }
    if (event.message) {
      reportRendererError({
        message: String(event.message),
        source: 'window.onerror'
      })
    }
  })

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason as unknown
    if (reason instanceof Error) {
      reportRendererError({
        message: reason.message,
        stack: reason.stack,
        source: 'unhandledrejection'
      })
      return
    }
    let text: string
    try {
      text = typeof reason === 'string' ? reason : JSON.stringify(reason)
    } catch {
      text = String(reason)
    }
    reportRendererError({ message: text || '未处理的 Promise 拒绝', source: 'unhandledrejection' })
  })
}
