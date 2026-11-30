import { useEffect, useState } from 'react'

/**
 * 播放地址的代理转换（E-06）。
 *
 * 播放窗恢复 `webSecurity: true` 之后，远程 m3u8 / 分片 / 密钥都要先经过主进程的
 * `stream-proxy`，才能绕开第三方 CDN 的 CORS 限制。本模块负责：
 * - 判断哪些地址需要代理（本机缓存服务、cine-file、blob / data 不套）；
 * - 把转换结果按原始地址缓存：同一集来回切只问主进程一次；
 * - 转换失败时回退原始地址，并把失败标记交给调用方提示。
 */

/** 本机 HLS 缓存服务 / 本机文件：已经在同源或受信协议上，不能再套一层代理 */
export function isLocalPlaybackUrl(url: string): boolean {
  if (!url) return false
  if (/^(blob:|data:|cine-file:)/i.test(url)) return true
  if (!/^https?:\/\//i.test(url)) return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

/** 这个地址要不要走本机代理：http(s) 远程流才需要 */
export function needsStreamProxy(url: string): boolean {
  return /^https?:\/\//i.test(url) && !isLocalPlaybackUrl(url)
}

export interface ResolvedStreamUrl {
  /** 最终交给播放器的地址：转换成功是代理地址，失败回退原始地址 */
  url: string
  /** 是否真的换成了本机代理地址 */
  proxied: boolean
  /** 代理转换是否失败（失败时 url 是原始地址） */
  failed: boolean
}

/** 同一目标地址只问主进程一次；上限兜底，避免长时间播放后无限增长 */
const MAX_CACHE_ENTRIES = 400
const cache = new Map<string, Promise<ResolvedStreamUrl>>()
/** 已经拿到的结果：刷新详情后同一个地址可以同步渲染，不必再等一轮 effect */
const resolvedValues = new Map<string, ResolvedStreamUrl>()

export function resolveStreamUrl(url: string): Promise<ResolvedStreamUrl> {
  if (!url || !needsStreamProxy(url)) {
    return Promise.resolve({ url, proxied: false, failed: false })
  }
  const cached = cache.get(url)
  if (cached) return cached
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const first = cache.keys().next().value
    if (first) {
      cache.delete(first)
      resolvedValues.delete(first)
    }
  }
  const task = window.api.player
    .streamUrl(url)
    .then((result): ResolvedStreamUrl => {
      if (result.ok && result.url) return { url: result.url, proxied: true, failed: false }
      return { url, proxied: false, failed: true }
    })
    .catch((): ResolvedStreamUrl => ({ url, proxied: false, failed: true }))
  cache.set(url, task)
  void task.then((result) => {
    // 失败不缓存：代理服务刚起来 / 临时故障时，下一集再试一次
    if (result.failed && cache.get(url) === task) cache.delete(url)
    else resolvedValues.set(url, result)
  })
  return task
}

export interface StreamUrlState {
  /** 可以交给播放器的地址；还在转换 / 没有原始地址时为 undefined */
  url: string | undefined
  /** 正在等主进程返回代理地址 */
  pending: boolean
  /** 代理转换失败，已回退原始地址 */
  fellBack: boolean
}

/**
 * Hook 版：原始地址变化时异步换成代理地址。
 * 本机地址同步返回；远程地址在结果回来之前 `url` 为 undefined（调用方显示准备中）。
 */
export function useStreamUrl(raw: string | undefined): StreamUrlState {
  const [resolved, setResolved] = useState<{
    raw: string
    url: string
    fellBack: boolean
  } | null>(null)

  const remote = Boolean(raw && needsStreamProxy(raw))

  useEffect(() => {
    if (!raw || !needsStreamProxy(raw)) return
    let alive = true
    void resolveStreamUrl(raw).then((result) => {
      if (!alive) return
      setResolved({ raw, url: result.url, fellBack: result.failed })
    })
    return () => {
      alive = false
    }
  }, [raw])

  if (!raw) return { url: undefined, pending: false, fellBack: false }
  if (!remote) return { url: raw, pending: false, fellBack: false }
  const cached = resolvedValues.get(raw)
  if (cached) return { url: cached.url, pending: false, fellBack: cached.failed }
  if (resolved && resolved.raw === raw) {
    return { url: resolved.url, pending: false, fellBack: resolved.fellBack }
  }
  return { url: undefined, pending: true, fellBack: false }
}
