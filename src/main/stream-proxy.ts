import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { isHttpUrl } from './lan/lan-media-url'

/**
 * HLS 流代理（E-06）。
 *
 * 播放窗 / 画中画窗恢复 `webSecurity: true` 之后，第三方 CDN 的 m3u8、分片、AES 密钥
 * 不一定带 CORS 头，直连会被浏览器拦掉。这里把「拉远程 m3u8 → 把播放列表里所有 URI
 * 改写成本机地址 → 按 Range 转发分片 → 补 CORS 头」抽成一套可复用实现：
 * - 桌面播放窗用 `createStreamProxy`：只监听 `127.0.0.1:<随机端口>`，带随机 token；
 * - 局域网网页端用 `createUpstreamProxy`：复用同一套转发 / 改写逻辑，白名单与地址
 *   形态由 lan-proxy 自己决定（行为与改造前一致）。
 *
 * 纯逻辑（目标校验、播放列表改写）都不依赖 Electron / fs，单测直接覆盖。
 */

export const PROXY_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const DEFAULT_TIMEOUT = 20_000
const DEFAULT_MAX_PLAYLIST_BYTES = 8 * 1024 * 1024
/** 单个分片 / 子播放列表的硬上限：超过就中止，避免被超大文件拖死 */
const DEFAULT_MAX_STREAM_BYTES = 64 * 1024 * 1024
/** 播放地址最大长度：签名 URL 可能不短，超过这个长度按异常输入处理 */
export const MAX_TARGET_LENGTH = 8 * 1024

/** 这些标签里的 URI 指向另一份播放列表；其余标签（KEY / MAP / PART…）都是分片或密钥 */
const PLAYLIST_URI_TAGS = new Set([
  '#EXT-X-MEDIA',
  '#EXT-X-I-FRAME-STREAM-INF',
  '#EXT-X-IMAGE-STREAM-INF',
  '#EXT-X-RENDITION-REPORT'
])

const FORWARDED_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'last-modified',
  'etag',
  'cache-control'
]

/** 代理请求用的 fetch：生产环境注入 Electron 的 net.fetch（走应用配置的代理） */
export type StreamFetch = (input: string, init?: RequestInit) => Promise<Response>

function tagName(line: string): string {
  const index = line.indexOf(':')
  return index < 0 ? line : line.slice(0, index)
}

function resolveHttp(value: string, base: string): string {
  try {
    const resolved = new URL(value, base)
    return isHttpUrl(resolved.href) ? resolved.href : ''
  } catch {
    return ''
  }
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true
  const [a, b] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

/**
 * 本机 / 内网 / .local：不允许播放代理访问（SSRF 防护的最低限度）。
 * `localhost` 这类域名一律拒绝，IP 字面量按网段判断。
 */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true
  }
  const family = isIP(host)
  if (family === 0) return false
  if (family === 4) return isPrivateIpv4(host)
  if (host === '::' || host === '::1') return true
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
  if (mapped) return isPrivateIpv4(mapped[1])
  return false
}

/** 解析渲染层 / 播放列表里的地址：只接受长度合理的 http(s) 绝对地址 */
export function parseProxyTarget(value: unknown): URL | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > MAX_TARGET_LENGTH) return null
  try {
    const target = new URL(text)
    return isHttpUrl(target.href) ? target : null
  } catch {
    return null
  }
}

/**
 * 能否把这个地址交给代理。
 *
 * `allowLoopback` 只给冒烟 / 性能测试用（fixture 起在 127.0.0.1），生产环境由
 * `CINEBOX_STREAM_PROXY_ALLOW_LOOPBACK=1` 之外的调用方保持关闭。
 */
export function isProxyableTarget(target: URL, options: { allowLoopback?: boolean } = {}): boolean {
  if (!isHttpUrl(target.href)) return false
  if (options.allowLoopback) return true
  return !isLocalOrPrivateHost(target.hostname)
}

export interface RewriteStreamPlaylistOptions {
  /** 播放列表最终地址：解析相对地址用 */
  base: string
  /**
   * 绝对地址 → 本服务地址。返回空串表示不重写（保留原始行），
   * 例如 `data:` / `blob:` 这类交给浏览器自己处理。
   */
  mapUrl: (target: URL, kind: 'playlist' | 'resource') => string
}

export interface RewriteStreamPlaylistResult {
  text: string
  /** 这次改写碰到的所有 http(s) 地址（按出现顺序）：调用方可以据此登记来源域 */
  targets: { url: URL; kind: 'playlist' | 'resource' }[]
}

function rewriteLine(
  line: string,
  isMaster: boolean,
  options: RewriteStreamPlaylistOptions,
  targets: RewriteStreamPlaylistResult['targets']
): string {
  const trimmed = line.trim()
  if (!trimmed) return line
  if (trimmed.startsWith('#')) {
    if (!trimmed.includes('URI="')) return line
    const kind: 'playlist' | 'resource' = PLAYLIST_URI_TAGS.has(tagName(trimmed).toUpperCase())
      ? 'playlist'
      : 'resource'
    return trimmed.replace(/URI="([^"]*)"/gi, (whole, raw: string) => {
      const absolute = resolveHttp(raw, options.base)
      if (!absolute) return whole
      const target = new URL(absolute)
      targets.push({ url: target, kind })
      const mapped = options.mapUrl(target, kind)
      return mapped ? `URI="${mapped}"` : whole
    })
  }
  const absolute = resolveHttp(trimmed, options.base)
  if (!absolute) return line
  // 主播放列表里的裸地址都是子播放列表（清晰度 / 音轨），媒体播放列表里的是分片
  const kind: 'playlist' | 'resource' = isMaster ? 'playlist' : 'resource'
  const target = new URL(absolute)
  targets.push({ url: target, kind })
  const mapped = options.mapUrl(target, kind)
  return mapped || line
}

/**
 * 把播放列表里的所有 URI 改写成本服务地址。
 *
 * 覆盖 master 的变体 / `EXT-X-MEDIA` 音轨字幕、media 的分片、`EXT-X-KEY` 密钥、
 * `EXT-X-MAP` init 段、`EXT-X-I-FRAME-STREAM-INF` / `EXT-X-IMAGE-STREAM-INF` 等。
 * 纯函数：不登记来源、不发请求，映射规则由调用方给。
 */
export function rewriteStreamPlaylist(
  text: string,
  options: RewriteStreamPlaylistOptions
): RewriteStreamPlaylistResult {
  const lines = text.split(/\r\n|\n|\r/)
  const isMaster = lines.some((line) =>
    line.trimStart().toUpperCase().startsWith('#EXT-X-STREAM-INF')
  )
  const targets: RewriteStreamPlaylistResult['targets'] = []
  const rewritten = lines.map((line) => rewriteLine(line, isMaster, options, targets))
  return { text: rewritten.join('\n'), targets }
}

export function sendProxyError(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = JSON.stringify({ ok: false, error })
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  })
  res.end(body)
}

export function waitDrain(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
  })
}

interface Upstream {
  response: Response
  controller: AbortController
}

export interface UpstreamProxyOptions {
  fetch: StreamFetch
  /** 目标是否允许（局域网：来源域白名单；播放窗：只允许公网 http(s)） */
  isAllowed: (target: URL) => boolean
  /** 播放列表里的绝对地址 → 本服务地址 */
  mapUrl: (target: URL, kind: 'playlist' | 'resource') => string
  timeoutMs?: number
  maxPlaylistBytes?: number
  maxStreamBytes?: number
}

export interface UpstreamProxy {
  handlePlaylist: (req: IncomingMessage, res: ServerResponse, target: URL) => Promise<void>
  handleStream: (req: IncomingMessage, res: ServerResponse, target: URL) => Promise<void>
}

/**
 * 转发 m3u8 / 分片的公共实现。
 *
 * 调用方只管「允许谁」和「改写成什么地址」，超时、大小上限、CORS、Range、HEAD、
 * 上游错误映射都在这里。`net.fetch` 在 `redirect: 'follow'` 下拿不到最终地址
 * （Electron 返回空 response.url），所以重定向交给 Chromium 自己处理；初始目标
 * 已经由 `isAllowed` 校验过。
 */
export function createUpstreamProxy(options: UpstreamProxyOptions): UpstreamProxy {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT
  const maxPlaylistBytes = options.maxPlaylistBytes ?? DEFAULT_MAX_PLAYLIST_BYTES
  const maxStreamBytes = options.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES

  const openUpstream = async (
    target: URL,
    request: { range?: string; accept?: string; method?: 'GET' | 'HEAD'; noCache?: boolean }
  ): Promise<Upstream> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const headers = new Headers({
      'User-Agent': PROXY_USER_AGENT,
      Accept: request.accept ?? '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: `${target.origin}/`
    })
    if (request.range) headers.set('Range', request.range)
    if (request.noCache) headers.set('Cache-Control', 'no-cache')
    try {
      const response = await options.fetch(target.href, {
        method: request.method ?? 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal
      })
      return { response, controller }
    } finally {
      // 只约束「拿到响应头」这一段：分片正文可能很大，不能整体按 20s 掐断
      clearTimeout(timer)
    }
  }

  const handlePlaylist: UpstreamProxy['handlePlaylist'] = async (req, res, target) => {
    if (!options.isAllowed(target)) {
      sendProxyError(res, 403, 'FORBIDDEN')
      return
    }
    let upstream: Upstream
    try {
      upstream = await openUpstream(target, {
        accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*',
        noCache: true
      })
    } catch {
      sendProxyError(res, 502, 'UPSTREAM_FAILED')
      return
    }
    const { response, controller } = upstream
    res.on('close', () => controller.abort())
    if (!response.ok) {
      sendProxyError(res, 502, `UPSTREAM_HTTP_${response.status}`)
      return
    }
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > maxPlaylistBytes) {
      sendProxyError(res, 502, 'PLAYLIST_TOO_LARGE')
      return
    }
    let text: string
    try {
      text = await response.text()
    } catch {
      sendProxyError(res, 502, 'UPSTREAM_FAILED')
      return
    }
    if (Buffer.byteLength(text, 'utf-8') > maxPlaylistBytes) {
      sendProxyError(res, 502, 'PLAYLIST_TOO_LARGE')
      return
    }
    // net.fetch 拿不到重定向后的地址：相对地址只能按请求地址解析，和改造前的行为一致
    const base = response.url || target.href
    const rewritten = rewriteStreamPlaylist(text, { base, mapUrl: options.mapUrl }).text
    const body = Buffer.from(rewritten, 'utf-8')
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Content-Length': body.byteLength,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff'
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    res.end(body)
  }

  const handleStream: UpstreamProxy['handleStream'] = async (req, res, target) => {
    if (!options.isAllowed(target)) {
      sendProxyError(res, 403, 'FORBIDDEN')
      return
    }
    const range = typeof req.headers.range === 'string' ? req.headers.range : ''
    let upstream: Upstream
    try {
      upstream = await openUpstream(target, {
        range: range || undefined,
        method: req.method === 'HEAD' ? 'HEAD' : 'GET'
      })
    } catch {
      sendProxyError(res, 502, 'UPSTREAM_FAILED')
      return
    }
    const { response, controller } = upstream
    res.on('close', () => controller.abort())

    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > maxStreamBytes) {
      controller.abort()
      sendProxyError(res, 413, 'STREAM_TOO_LARGE')
      return
    }
    const headers: Record<string, string | number> = {
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff'
    }
    // net.fetch 会自动解压；此时上游的 content-length 是压缩后的长度，不能原样转发
    const encoded = Boolean(response.headers.get('content-encoding'))
    for (const name of FORWARDED_HEADERS) {
      if (encoded && name === 'content-length') continue
      const value = response.headers.get(name)
      if (value) headers[name] = value
    }
    res.writeHead(response.status, headers)
    if (req.method === 'HEAD' || !response.body) {
      res.end()
      return
    }

    const reader = response.body.getReader()
    let received = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.byteLength
        if (received > maxStreamBytes) {
          controller.abort()
          res.destroy()
          return
        }
        if (!res.write(value)) await waitDrain(res)
      }
      res.end()
    } catch {
      res.destroy()
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // reader 已经被 cancel，忽略
      }
    }
  }

  return { handlePlaylist, handleStream }
}

export interface StreamProxyOptions {
  fetch: StreamFetch
  /**
   * 允许访问回环地址（默认关闭）。只给 tmp/ 里的性能测试 / 冒烟用：
   * 生产由 services.ts 按 `CINEBOX_STREAM_PROXY_ALLOW_LOOPBACK` 显式打开。
   */
  allowLoopback?: boolean
  /** 随机 token：渲染层拿到的入口地址里带着它，外部页面猜不到就无法借用这个代理 */
  token?: string
  /** 上游超时（拿到响应头之前）；默认 20s */
  timeoutMs?: number
  /** 播放列表大小上限；默认 8MiB */
  maxPlaylistBytes?: number
  /** 单个分片响应上限；默认 64MiB */
  maxStreamBytes?: number
}

export interface StreamProxy {
  /** 把远程 m3u8 换成本机代理入口；不可代理时返回 null（渲染层回退原始地址） */
  urlFor: (target: string) => Promise<string | null>
  /** 纯校验：这个地址能不能交给代理（不发请求、不启动服务） */
  canProxy: (target: string) => boolean
  /** 当前监听端口：还没启动时为 0（诊断 / 冒烟用） */
  port: () => number
  dispose: () => void
}

/**
 * 播放窗 / 画中画专用的本机代理服务。
 *
 * - 只监听 `127.0.0.1:<随机端口>`，首次 `urlFor` 才启动；
 * - 校验 Host 必须正是这个地址（防 DNS rebinding），路径里必须带随机 token；
 * - 只转发 http(s)、拒绝本机 / 内网目标（防 SSRF），每个响应都有大小上限；
 * - `dispose()` 关闭监听并中止在途请求。
 */
export function createStreamProxy(options: StreamProxyOptions): StreamProxy {
  const token = options.token ?? randomBytes(16).toString('hex')
  const allowLoopback = options.allowLoopback === true
  let server: Server | null = null
  let port = 0
  let starting: Promise<number | null> | null = null

  const canProxyUrl = (target: URL): boolean => isProxyableTarget(target, { allowLoopback })

  const proxyOrigin = (): string => `http://127.0.0.1:${port}`

  const upstream = createUpstreamProxy({
    fetch: options.fetch,
    isAllowed: canProxyUrl,
    timeoutMs: options.timeoutMs,
    maxPlaylistBytes: options.maxPlaylistBytes,
    maxStreamBytes: options.maxStreamBytes,
    mapUrl: (target, kind) => {
      if (!isHttpUrl(target.href)) return ''
      // 目标是否真的是公网地址由 handleStream / handlePlaylist 再校验一次：
      // 私网地址也照常改写成代理路径，让请求在本机就被 403，而不是留在页面里直连
      const path = kind === 'playlist' ? 'play.m3u8' : 'stream'
      return `${proxyOrigin()}/s/${token}/${path}?u=${encodeURIComponent(target.href)}`
    }
  })

  function handle(req: IncomingMessage, res: ServerResponse): void {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, Content-Type',
        // Chromium 的 Private Network Access 预检：页面在 localhost / file 下访问 127.0.0.1 时可能带上
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
        'Cache-Control': 'no-store'
      })
      res.end()
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendProxyError(res, 405, 'METHOD_NOT_ALLOWED')
      return
    }
    // 只接受我们给出的地址：Host 必须是 127.0.0.1 上的这个端口，挡 DNS rebinding
    const expectedHost = `127.0.0.1:${port}`
    if ((req.headers.host ?? '') !== expectedHost) {
      sendProxyError(res, 403, 'FORBIDDEN_HOST')
      return
    }
    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://${expectedHost}`)
    } catch {
      sendProxyError(res, 400, 'INVALID_REQUEST')
      return
    }
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length !== 3 || parts[0] !== 's' || parts[1] !== token) {
      sendProxyError(res, 404, 'NOT_FOUND')
      return
    }
    const target = parseProxyTarget(url.searchParams.get('u'))
    if (!target || !canProxyUrl(target)) {
      sendProxyError(res, 403, 'FORBIDDEN_TARGET')
      return
    }
    const task =
      parts[2] === 'play.m3u8'
        ? upstream.handlePlaylist(req, res, target)
        : parts[2] === 'stream'
          ? upstream.handleStream(req, res, target)
          : null
    if (!task) {
      sendProxyError(res, 404, 'NOT_FOUND')
      return
    }
    void task.catch(() => {
      if (!res.headersSent) sendProxyError(res, 502, 'PROXY_FAILED')
      else res.destroy()
    })
  }

  function start(): Promise<number | null> {
    if (port > 0) return Promise.resolve(port)
    if (starting) return starting
    starting = new Promise<number | null>((resolveStart) => {
      const httpServer = createServer(handle)
      httpServer.once('error', () => {
        starting = null
        resolveStart(null)
      })
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address()
        if (!address || typeof address !== 'object') {
          httpServer.close()
          starting = null
          resolveStart(null)
          return
        }
        port = address.port
        server = httpServer
        resolveStart(port)
      })
    })
    return starting
  }

  return {
    canProxy: (target) => {
      const parsed = parseProxyTarget(target)
      return Boolean(parsed && canProxyUrl(parsed))
    },
    urlFor: async (target) => {
      const parsed = parseProxyTarget(target)
      if (!parsed || !canProxyUrl(parsed)) return null
      const actualPort = await start()
      if (!actualPort) return null
      return `${proxyOrigin()}/s/${token}/play.m3u8?u=${encodeURIComponent(parsed.href)}`
    },
    port: () => port,
    dispose: () => {
      const current = server
      server = null
      port = 0
      starting = null
      if (!current) return
      // 在途请求的 res 会收到 close：各 handler 已经挂了 controller.abort()
      current.close()
      current.closeAllConnections?.()
    }
  }
}
