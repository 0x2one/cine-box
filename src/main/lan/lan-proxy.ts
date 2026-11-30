import type { IncomingMessage, ServerResponse } from 'node:http'
import { isHttpUrl } from './lan-media-url'
import type { LanFetch, LanVideoDetail } from './lan-types'
import {
  createUpstreamProxy,
  isLocalOrPrivateHost,
  PROXY_USER_AGENT,
  sendProxyError,
  waitDrain
} from '../stream-proxy'

// 投屏（cast-playlist）仍从这里取 UA：播放列表转发与桌面端代理保持同一份
export { PROXY_USER_AGENT }

const IMAGE_TIMEOUT = 30_000
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_ALLOWED_ORIGINS = 400
const MAX_IMAGE_ORIGINS = 1200

export interface MediaProxy {
  /** 播放页打开详情后登记这份视频的播放地址来源，之后才允许代理 */
  allowDetail: (video: LanVideoDetail) => void
  /** 直接登记若干播放地址的来源（投屏会话用：只放行当前这一集所在的域） */
  allowUrls: (urls: string[]) => void
  /** 列表 / 检索 / 详情返回后登记封面来源，网页端的封面代理只放行这些域 */
  allowImages: (payload: unknown) => void
  handlePlaylist: (req: IncomingMessage, res: ServerResponse, target: URL) => Promise<void>
  handleStream: (req: IncomingMessage, res: ServerResponse, target: URL) => Promise<void>
  handleImage: (req: IncomingMessage, res: ServerResponse, target: URL) => Promise<void>
}

function proxyPath(kind: 'play' | 'stream', url: string): string {
  // 播放列表故意带 .m3u8 后缀：iOS Safari 原生 HLS 对扩展名更友好
  return `/${kind === 'play' ? 'api/play.m3u8' : 'api/stream'}?u=${encodeURIComponent(url)}`
}

/**
 * HLS / 视频字节代理（局域网网页端）。
 *
 * 网页端和桌面端不同：浏览器会受 CORS、Referer 防盗链、混合内容限制，第三方播放地址
 * 直连不一定能播。这里由主进程用 Chromium 的网络栈去取，再把播放列表里的相对地址
 * 全部改写成走本服务的绝对路径。为了不变成任人使唤的公网代理，只代理「播放页详情里
 * 出现过的来源域」以及这些播放列表里引用到的域。
 *
 * 拉流 / 改写 / Range / CORS / 超时 / 大小上限都由 `createUpstreamProxy` 负责；
 * 本模块只保留局域网特有的「来源域白名单」和「网页端地址形态」。
 */
export function createMediaProxy(fetch: LanFetch): MediaProxy {
  const allowedOrigins = new Set<string>()

  const rememberOrigin = (url: string): void => {
    try {
      const parsed = new URL(url)
      if (!isHttpUrl(parsed.href)) return
      if (allowedOrigins.size >= MAX_ALLOWED_ORIGINS) {
        const first = allowedOrigins.values().next().value
        if (first) allowedOrigins.delete(first)
      }
      allowedOrigins.add(parsed.origin)
    } catch {
      // 相对地址 / data: 地址不用登记
    }
  }

  const isAllowed = (target: URL): boolean =>
    isHttpUrl(target.href) && allowedOrigins.has(target.origin)

  /* ── 封面代理 ──
   * 网页端跑在别人的浏览器里，直连封面既不受桌面端代理控制，也常被防盗链拦住。
   * 列表 / 检索 / 详情都返回封面地址，这里顺手登记来源域，网页端的 /api/image
   * 只放行登记过的域，避免这个接口变成公网图片代理。 */
  const imageOrigins = new Set<string>()

  const rememberImageOrigin = (value: unknown): void => {
    if (typeof value !== 'string' || !value.trim()) return
    try {
      const parsed = new URL(value)
      if (!isHttpUrl(parsed.href)) return
      if (imageOrigins.size >= MAX_IMAGE_ORIGINS) {
        const first = imageOrigins.values().next().value
        if (first) imageOrigins.delete(first)
      }
      imageOrigins.add(parsed.origin)
    } catch {
      // data: / 相对地址不用登记
    }
  }

  const rememberImageValues = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 500)) rememberImageValues(item, depth + 1)
      return
    }
    const record = value as Record<string, unknown>
    rememberImageOrigin(record.pic)
    if (Array.isArray(record.picCandidates)) {
      for (const item of record.picCandidates.slice(0, 50)) rememberImageOrigin(item)
    }
    for (const child of Object.values(record)) {
      if (child && typeof child === 'object') rememberImageValues(child, depth + 1)
    }
  }

  const allowImages: MediaProxy['allowImages'] = (payload) => {
    rememberImageValues(payload, 0)
  }

  const isAllowedImage = (target: URL): boolean =>
    isHttpUrl(target.href) && imageOrigins.has(target.origin)

  /** 播放列表里的 URI：登记来源域后改写成网页端的 /api/play.m3u8 或 /api/stream */
  const upstream = createUpstreamProxy({
    fetch,
    isAllowed,
    mapUrl: (target, kind) => {
      rememberOrigin(target.href)
      return proxyPath(kind === 'playlist' ? 'play' : 'stream', target.href)
    }
  })

  const allowDetail: MediaProxy['allowDetail'] = (video) => {
    allowImages(video)
    for (const source of video.sources) {
      for (const line of source.lines) {
        for (const episode of line.episodes) rememberOrigin(episode.url)
      }
    }
  }

  const allowUrls: MediaProxy['allowUrls'] = (urls) => {
    for (const url of urls) rememberOrigin(url)
  }

  /**
   * 封面：由主进程取字节再下发，网页端的远程封面因此也走桌面端代理。
   * 只放行列表 / 检索 / 详情里出现过的来源域，且目标不能是本机 / 内网地址。
   */
  const handleImage: MediaProxy['handleImage'] = async (req, res, target) => {
    if (!isAllowedImage(target)) {
      sendProxyError(res, 403, 'FORBIDDEN')
      return
    }
    if (isLocalOrPrivateHost(target.hostname)) {
      sendProxyError(res, 403, 'PRIVATE_HOST')
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT)
    try {
      const response = await fetch(target.href, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: {
          'User-Agent': PROXY_USER_AGENT,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9'
        },
        redirect: 'follow',
        signal: controller.signal
      })
      if (!response.ok) {
        sendProxyError(res, 502, `UPSTREAM_HTTP_${response.status}`)
        return
      }
      const declared = Number(response.headers.get('content-length') ?? 0)
      if (declared > MAX_IMAGE_BYTES) {
        sendProxyError(res, 413, 'IMAGE_TOO_LARGE')
        return
      }
      const contentType = (response.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase()
      const looksLikeImage =
        contentType.startsWith('image/') ||
        contentType === '' ||
        contentType === 'application/octet-stream' ||
        contentType === 'binary/octet-stream'
      if (!looksLikeImage) {
        sendProxyError(res, 415, 'NOT_IMAGE')
        return
      }
      const headers: Record<string, string | number> = {
        'Content-Type': contentType || 'application/octet-stream',
        // 封面基本不变，放浏览器缓存一会儿，减少每次翻页都回源
        'Cache-Control': 'public, max-age=600',
        'Referrer-Policy': 'no-referrer'
      }
      // net.fetch 会自动解压：此时上游的 content-length 是压缩后的长度，不能原样转发
      if (declared > 0 && !response.headers.get('content-encoding')) {
        headers['Content-Length'] = declared
      }
      // 声明为图片时禁止嗅探；octet-stream 交给浏览器嗅探，否则 <img> 不认
      if (contentType.startsWith('image/')) headers['X-Content-Type-Options'] = 'nosniff'
      res.writeHead(200, headers)
      res.on('close', () => controller.abort())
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
          if (received > MAX_IMAGE_BYTES) {
            res.destroy()
            controller.abort()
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
          // reader 已经 cancel
        }
      }
    } catch {
      if (!res.headersSent) sendProxyError(res, 502, 'UPSTREAM_FAILED')
      else res.destroy()
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    allowDetail,
    allowUrls,
    allowImages,
    handlePlaylist: upstream.handlePlaylist,
    handleStream: upstream.handleStream,
    handleImage
  }
}
