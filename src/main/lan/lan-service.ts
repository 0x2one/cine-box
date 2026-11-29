import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  LAN_SESSION_COOKIE,
  createLanAttempts,
  createLanPinRecord,
  createLanSessions,
  EMPTY_LAN_AUTH,
  hasLanPin,
  isValidLanPin,
  verifyLanPin,
  type LanAuthConfig
} from './lan-auth'
import {
  createLanConfigStore,
  isValidLanHost,
  isValidLanPort,
  listLanAddresses,
  urlsFor
} from './lan-config'
import { createMediaProxy } from './lan-proxy'
import { sendLanFile } from './lan-file'
import { LAN_ASSETS, LAN_HTML, type LanAsset } from './lan-web-assets'
import type {
  LanAuthPayload,
  LanFetch,
  LanProgressInput,
  LanSearchPayload,
  LanServiceDeps,
  LanServiceState,
  LanSetAuthInput,
  LanSetAuthResult,
  LanStartError,
  LanStartResult
} from './lan-types'

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  // `worker-src` 要放行 'self'：hls.js 的 blob worker 之外，service worker（PWA）也从同源加载
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'"
].join('; ')

export interface CreateLanServiceOptions {
  /** userData/Data：配置存在 <dataDir>/Lan/config.json */
  dataDir: string
  /** 由主进程传 net.fetch（Chromium 网络栈，第三方播放地址的兼容性更好） */
  fetch: LanFetch
  deps: LanServiceDeps
}

export interface LanService {
  state: () => LanServiceState
  start: (input: { host: string; port: number }) => Promise<LanStartResult>
  stop: () => Promise<LanServiceState>
  /** 访问保护（D-01）：开关鉴权 / 设新 PIN / 重置 */
  setAuth: (input: LanSetAuthInput) => LanSetAuthResult
  /** 应用退出时同步关掉监听，不等在途请求 */
  dispose: () => void
}

/** 登录请求体上限：只收一个 PIN，给宽一点也够 */
const MAX_LOGIN_BODY = 4096

/** cookie 里取一个值（只用到自己写的十六进制 token，不处理转义） */
function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() !== name) continue
    return part.slice(index + 1).trim()
  }
  return undefined
}

/** IPv4 映射地址（::ffff:192.168.1.5）按同一个 IP 记账，限流才准 */
function clientIp(req: IncomingMessage): string {
  const raw = req.socket.remoteAddress ?? ''
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw
}

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(Math.max(Math.trunc(parsed), min), max)
}

/** 网页端传上来的 videoId：只接受正整数 */
function parseVideoId(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/** 网页播放页上报的进度：字段不合法就整条丢掉，别把脏数据写进观看记录 */
function parseProgressInput(body: unknown): LanProgressInput | null {
  if (!body || typeof body !== 'object') return null
  const raw = body as Record<string, unknown>
  const videoId = parseVideoId(raw.videoId)
  const sourceId = Number(raw.sourceId)
  const lineIndex = Number(raw.lineIndex)
  const episodeIndex = Number(raw.episodeIndex)
  const position = Number(raw.position)
  const duration = Number(raw.duration)
  if (!videoId) return null
  if (!Number.isSafeInteger(sourceId) || sourceId < 0) return null
  if (!Number.isSafeInteger(lineIndex) || lineIndex < 0) return null
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 0) return null
  if (!Number.isFinite(position) || position < 0) return null
  if (!Number.isFinite(duration) || duration < 0) return null
  return {
    videoId,
    sourceId,
    lineIndex,
    episodeIndex,
    episodeName: typeof raw.episodeName === 'string' ? raw.episodeName.slice(0, 120) : '',
    position,
    duration,
    finished: raw.finished === true,
    reset: raw.reset === true
  }
}

function mapListenError(error: unknown): LanStartError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EADDRINUSE') return 'PORT_IN_USE'
  if (code === 'EACCES') return 'PERMISSION'
  if (code === 'EADDRNOTAVAIL' || code === 'ENOTFOUND') return 'ADDRESS_UNAVAILABLE'
  return 'START_FAILED'
}

export function createLanService(options: CreateLanServiceOptions): LanService {
  const { deps } = options
  const configStore = createLanConfigStore(options.dataDir)
  const proxy = createMediaProxy(options.fetch)
  /** 会话是内存态的：服务重启 / 改 PIN / 关掉鉴权都会清空 */
  const sessions = createLanSessions()
  const attempts = createLanAttempts()

  let server: Server | null = null
  let listeningConfig: { host: string; port: number } | null = null
  let startedAt = ''
  let lastError: LanStartError | '' = ''
  let disposed = false
  /** 串行化 start / stop：连点按钮时不会同时 listen 两个端口 */
  let transition: Promise<unknown> = Promise.resolve()

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const next = transition.then(task, task)
    transition = next.catch(() => {})
    return next
  }

  const buildState = (): LanServiceState => {
    const config = listeningConfig ?? configStore.get()
    const addresses = listLanAddresses()
    const auth = configStore.get().auth
    return {
      running: Boolean(server?.listening),
      host: config.host,
      port: config.port,
      urls: urlsFor(config.host, config.port, addresses),
      addresses,
      error: lastError || undefined,
      startedAt,
      authEnabled: auth.enabled && hasLanPin(auth),
      hasPin: hasLanPin(auth)
    }
  }

  const notify = (): void => {
    if (disposed) return
    try {
      deps.onChange?.(buildState())
    } catch {
      // 渲染层已销毁时忽略
    }
  }

  const sendText = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    body: string,
    contentType: string,
    cache: string
  ): void => {
    const buffer = Buffer.from(body, 'utf-8')
    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': buffer.byteLength,
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    })
    res.end(req.method === 'HEAD' ? undefined : buffer)
  }

  const sendHtml = (req: IncomingMessage, res: ServerResponse): void => {
    const buffer = Buffer.from(LAN_HTML, 'utf-8')
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': buffer.byteLength,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    })
    res.end(req.method === 'HEAD' ? undefined : buffer)
  }

  const sendJson = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    payload: unknown
  ): void => {
    sendText(
      req,
      res,
      status,
      JSON.stringify(payload),
      'application/json; charset=utf-8',
      'no-store'
    )
  }

  const sendAsset = (req: IncomingMessage, res: ServerResponse, asset: LanAsset): void => {
    // 图标是 Buffer，文本资源是字符串：统一按字节发，Content-Length 才不会算错
    const body = typeof asset.body === 'string' ? Buffer.from(asset.body, 'utf-8') : asset.body
    res.writeHead(200, {
      'Content-Type': asset.type,
      'Content-Length': body.byteLength,
      'Cache-Control': asset.cache,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    })
    res.end(req.method === 'HEAD' ? undefined : body)
  }

  /* ── PIN 鉴权（D-01） ── */

  /** 开关打开且确实设过 PIN 才算「要登录」 */
  const isAuthOn = (): boolean => {
    const auth = configStore.get().auth
    return auth.enabled && hasLanPin(auth)
  }

  const sessionToken = (req: IncomingMessage): string | undefined =>
    readCookie(req.headers.cookie, LAN_SESSION_COOKIE)

  const isAuthed = (req: IncomingMessage): boolean =>
    !isAuthOn() || sessions.verify(sessionToken(req))

  const readJsonBody = (req: IncomingMessage): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_LOGIN_BODY) {
          reject(new Error('BODY_TOO_LARGE'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8').trim()
        if (!text) {
          resolve(null)
          return
        }
        try {
          resolve(JSON.parse(text))
        } catch {
          reject(new Error('BAD_JSON'))
        }
      })
      req.on('error', reject)
    })

  const handleAuth = (req: IncomingMessage, res: ServerResponse): void => {
    const payload: LanAuthPayload = {
      ok: true,
      authEnabled: isAuthOn(),
      authenticated: isAuthed(req)
    }
    sendJson(req, res, 200, payload)
  }

  const handleLogin = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isAuthOn()) {
      sendJson(req, res, 400, { ok: false, error: 'AUTH_DISABLED' })
      return
    }
    const ip = clientIp(req)
    if (attempts.blocked(ip)) {
      sendJson(req, res, 429, { ok: false, error: 'TOO_MANY_ATTEMPTS' })
      return
    }
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch {
      sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
      return
    }
    const pin = (body as { pin?: unknown } | null)?.pin
    const auth = configStore.get().auth
    if (!isValidLanPin(pin) || !verifyLanPin(pin, auth)) {
      attempts.fail(ip)
      sendJson(req, res, 401, { ok: false, error: 'INVALID_PIN' })
      return
    }
    attempts.succeed(ip)
    const token = sessions.issue()
    // 家庭内网是 http，cookie 不能带 Secure；HttpOnly 挡住脚本读取，SameSite=Lax 挡住跨站提交
    res.setHeader(
      'Set-Cookie',
      `${LAN_SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessions.ttlSeconds}`
    )
    sendJson(req, res, 200, { ok: true })
  }

  const handleSearch = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> => {
    const keyword = (url.searchParams.get('q') ?? '').trim().slice(0, 60)
    if (!keyword) {
      sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
      return
    }
    const mode = url.searchParams.get('mode') === 'online' ? 'online' : 'local'
    try {
      if (mode === 'online') {
        const payload = await deps.searchOnline(keyword)
        proxy.allowImages(payload)
        sendJson(req, res, 200, payload)
        return
      }
      const page = clampInt(url.searchParams.get('page'), 1, 1, 10_000)
      const pageSize = clampInt(url.searchParams.get('pageSize'), 20, 1, 50)
      const payload: LanSearchPayload = deps.searchLocal(keyword, page, pageSize)
      proxy.allowImages(payload)
      sendJson(req, res, 200, payload)
    } catch {
      sendJson(req, res, 500, { ok: false, error: 'SEARCH_FAILED' })
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET'
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      sendJson(req, res, 400, { ok: false, error: 'BAD_REQUEST' })
      return
    }
    const pathname = url.pathname
    // 只有登录和两个写接口接受 POST，其余一律只读
    const isRead = method === 'GET' || method === 'HEAD'
    const isPostPath =
      pathname === '/api/login' ||
      pathname === '/api/progress' ||
      pathname === '/api/favorites'
    if (!isRead && !(method === 'POST' && isPostPath)) {
      sendJson(req, res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return
    }

    if (pathname === '/' || pathname === '/index.html') {
      sendHtml(req, res)
      return
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    const asset = LAN_ASSETS[pathname]
    if (asset) {
      sendAsset(req, res, asset)
      return
    }

    // 登录页本身是静态的，只多这两个「不登录也能问」的接口
    if (pathname === '/api/auth') {
      handleAuth(req, res)
      return
    }
    if (pathname === '/api/login') {
      await handleLogin(req, res)
      return
    }

    // 其余 /api/*（含封面、播放列表、分片、缓存包）都要先过 PIN 这一关
    if (pathname.startsWith('/api/') && !isAuthed(req)) {
      sendJson(req, res, 401, { ok: false, error: 'UNAUTHORIZED' })
      return
    }

    if (pathname === '/api/latest') {
      try {
        const page = clampInt(url.searchParams.get('page'), 1, 1, 10_000)
        const pageSize = clampInt(url.searchParams.get('pageSize'), 12, 1, 30)
        const payload = deps.latest(page, pageSize)
        proxy.allowImages(payload)
        sendJson(req, res, 200, payload)
      } catch {
        sendJson(req, res, 500, { ok: false, error: 'LATEST_FAILED' })
      }
      return
    }
    if (pathname === '/api/categories') {
      try {
        sendJson(req, res, 200, deps.categories())
      } catch {
        sendJson(req, res, 500, { ok: false, error: 'CATEGORIES_FAILED' })
      }
      return
    }
    if (pathname === '/api/browse') {
      // 本地分类 id 是 32 位十六进制；空串 = 全部（服务端自己取可见一级分类的并集）
      const categoryId = (url.searchParams.get('cat') ?? '').trim()
      if (categoryId && !/^[0-9a-f]{32}$/i.test(categoryId)) {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
        return
      }
      const page = clampInt(url.searchParams.get('page'), 1, 1, 10_000)
      const pageSize = clampInt(url.searchParams.get('pageSize'), 30, 1, 50)
      try {
        const payload = deps.browse({ categoryId, page, pageSize })
        proxy.allowImages(payload)
        sendJson(req, res, 200, payload)
      } catch {
        sendJson(req, res, 500, { ok: false, error: 'BROWSE_FAILED' })
      }
      return
    }
    if (pathname === '/api/search') {
      await handleSearch(req, res, url)
      return
    }
    if (pathname === '/api/recent') {
      const limit = clampInt(url.searchParams.get('limit'), 8, 1, 30)
      try {
        sendJson(req, res, 200, deps.recent(limit))
      } catch {
        sendJson(req, res, 500, { ok: false, error: 'RECENT_FAILED' })
      }
      return
    }
    // 续播：GET 取这部片的续播位置，POST 上报（网页播放页每 10 秒 + 暂停 / 播完 / 离开）
    if (pathname === '/api/progress') {
      if (method === 'POST') {
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
          return
        }
        const input = parseProgressInput(body)
        if (!input) {
          sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
          return
        }
        try {
          sendJson(req, res, 200, deps.saveProgress(input))
        } catch {
          sendJson(req, res, 500, { ok: false, error: 'SAVE_FAILED' })
        }
        return
      }
      const videoId = parseVideoId(url.searchParams.get('video'))
      if (!videoId) {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
        return
      }
      try {
        sendJson(req, res, 200, deps.progress(videoId))
      } catch {
        sendJson(req, res, 500, { ok: false, error: 'PROGRESS_FAILED' })
      }
      return
    }
    // 收藏：GET 列表（带 video 时只问这一部在不在收藏里），POST 收藏 / 取消
    if (pathname === '/api/favorites') {
      if (method === 'POST') {
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
          return
        }
        const videoId = parseVideoId((body as { videoId?: unknown } | null)?.videoId)
        if (!videoId) {
          sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
          return
        }
        try {
          sendJson(req, res, 200, deps.toggleFavorite(videoId))
        } catch {
          sendJson(req, res, 500, { ok: false, error: 'FAVORITE_FAILED' })
        }
        return
      }
      const videoId = parseVideoId(url.searchParams.get('video'))
      if (videoId) {
        try {
          const list = deps.favorites()
          const favorited = list.items.some((item) => item.id === videoId)
          sendJson(req, res, 200, { ok: true, favorited })
        } catch {
          sendJson(req, res, 500, { ok: false, error: 'FAVORITE_FAILED' })
        }
        return
      }
      try {
        sendJson(req, res, 200, deps.favorites())
      } catch {
        sendJson(req, res, 500, { ok: false, error: 'FAVORITE_FAILED' })
      }
      return
    }
    if (pathname === '/api/image') {
      const raw = url.searchParams.get('u')
      if (!raw) {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
        return
      }
      let target: URL
      try {
        target = new URL(raw)
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_URL' })
        return
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_URL' })
        return
      }
      await proxy.handleImage(req, res, target)
      return
    }
    if (pathname === '/api/downloads') {
      const raw = url.searchParams.get('video')
      let videoId: number | undefined
      if (raw !== null && raw.trim() !== '') {
        const parsed = Number(raw)
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
          return
        }
        videoId = parsed
      }
      try {
        sendJson(req, res, 200, deps.downloads(videoId))
      } catch {
        sendJson(req, res, 500, { ok: false, error: 'DOWNLOADS_FAILED' })
      }
      return
    }
    const cachedMatch = /^\/api\/cached\/([0-9a-f]{32})\/(.+)$/i.exec(pathname)
    if (cachedMatch) {
      let relativePath: string
      try {
        relativePath = decodeURIComponent(cachedMatch[2])
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'BAD_REQUEST' })
        return
      }
      const file = await deps.cachedFile(cachedMatch[1], relativePath)
      if (!file) {
        sendJson(req, res, 404, { ok: false, error: 'NOT_FOUND' })
        return
      }
      sendLanFile(req, res, file)
      return
    }
    const detailMatch = /^\/api\/video\/(\d+)$/.exec(pathname)
    if (detailMatch) {
      const videoId = Number(detailMatch[1])
      if (!Number.isSafeInteger(videoId) || videoId <= 0) {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
        return
      }
      try {
        const payload = await deps.detail(videoId)
        if (payload.ok && payload.video) proxy.allowDetail(payload.video)
        sendJson(req, res, 200, payload)
      } catch {
        sendJson(req, res, 500, { ok: false, error: 'DETAIL_FAILED' })
      }
      return
    }
    if (pathname === '/api/play' || pathname === '/api/play.m3u8' || pathname === '/api/stream') {
      const raw = url.searchParams.get('u')
      if (!raw) {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_INPUT' })
        return
      }
      let target: URL
      try {
        target = new URL(raw)
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_URL' })
        return
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        sendJson(req, res, 400, { ok: false, error: 'INVALID_URL' })
        return
      }
      if (pathname === '/api/play' || pathname === '/api/play.m3u8') {
        await proxy.handlePlaylist(req, res, target)
      } else {
        await proxy.handleStream(req, res, target)
      }
      return
    }
    if (pathname.startsWith('/api/')) {
      sendJson(req, res, 404, { ok: false, error: 'NOT_FOUND' })
      return
    }
    sendJson(req, res, 404, { ok: false, error: 'NOT_FOUND' })
  }

  const closeServer = (active: Server): Promise<void> => {
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 1500)
      timer.unref?.()
      active.close(finish)
      // 在途的视频流可能是长连接，不能等它们自己结束
      active.closeAllConnections?.()
    })
  }

  const stopInternal = async (): Promise<void> => {
    const active = server
    if (!active) return
    server = null
    listeningConfig = null
    startedAt = ''
    // 服务停了，发出去的 cookie 也就没用了（下次启动要重新输 PIN）
    sessions.clear()
    await closeServer(active)
  }

  const start = async (input: { host: string; port: number }): Promise<LanStartResult> => {
    return serialize(async () => {
      const host = typeof input?.host === 'string' ? input.host.trim() : ''
      const port = Number(input?.port)
      if (!isValidLanHost(host)) {
        return { ok: false, error: 'INVALID_HOST', state: buildState() }
      }
      if (!isValidLanPort(port)) {
        return { ok: false, error: 'INVALID_PORT', state: buildState() }
      }
      if (
        server?.listening &&
        listeningConfig &&
        listeningConfig.host === host &&
        listeningConfig.port === port
      ) {
        lastError = ''
        return { ok: true, state: buildState() }
      }
      if (server) await stopInternal()
      lastError = ''

      const candidate = createServer((request, response) => {
        handleRequest(request, response).catch((error) => {
          console.error('局域网服务处理请求失败', error)
          if (!response.headersSent) {
            try {
              sendJson(request, response, 500, { ok: false, error: 'SERVER_ERROR' })
            } catch {
              response.destroy()
            }
          } else {
            response.destroy()
          }
        })
      })
      candidate.keepAliveTimeout = 65_000
      candidate.headersTimeout = 70_000
      candidate.on('clientError', (_error, socket) => {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      })

      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: NodeJS.ErrnoException): void => {
            candidate.off('listening', onListening)
            reject(error)
          }
          const onListening = (): void => {
            candidate.off('error', onError)
            resolve()
          }
          candidate.once('error', onError)
          candidate.once('listening', onListening)
          candidate.listen(port, host)
        })
      } catch (error) {
        lastError = mapListenError(error)
        try {
          candidate.close()
        } catch {
          // 没进入监听状态时 close 会抛 ERR_SERVER_NOT_RUNNING
        }
        notify()
        return { ok: false, error: lastError, state: buildState() }
      }

      server = candidate
      listeningConfig = { host, port }
      startedAt = new Date().toISOString()
      configStore.saveAddress(host, port)
      // 新起一轮监听：上一轮发出去的会话一律作废（「服务重启后需要重新登录」）
      sessions.clear()
      attempts.reset()
      // listen 之后的错误（例如网卡被拔掉）：关掉服务并通知控制台，不要留一个假运行状态
      candidate.on('error', (error) => {
        if (server !== candidate) return
        lastError = mapListenError(error)
        server = null
        listeningConfig = null
        startedAt = ''
        try {
          candidate.close()
          candidate.closeAllConnections?.()
        } catch {
          // 已经关闭
        }
        notify()
      })
      notify()
      return { ok: true, state: buildState() }
    })
  }

  const stop = async (): Promise<LanServiceState> => {
    return serialize(async () => {
      lastError = ''
      if (!server) return buildState()
      await stopInternal()
      notify()
      return buildState()
    })
  }

  /**
   * 控制台的「访问保护」（D-01）：
   * - 只有开关：启用 / 停用（PIN 留着，下次直接打开）；
   * - 带 `pin`：设新 PIN（顺带按 `enabled` 决定是否启用），旧会话全部作废；
   * - `clearPin`：重置成「没有 PIN + 不启用」，忘记 PIN 时只能从这里解决。
   */
  const setAuth = (input: LanSetAuthInput): LanSetAuthResult => {
    const current = configStore.get().auth
    let next: LanAuthConfig
    if (input?.clearPin) {
      next = { ...EMPTY_LAN_AUTH }
    } else if (typeof input?.pin === 'string' && input.pin.trim() !== '') {
      if (!isValidLanPin(input.pin)) {
        return { ok: false, error: 'INVALID_PIN', state: buildState() }
      }
      next = {
        ...createLanPinRecord(input.pin),
        enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled
      }
    } else {
      next = { ...current, enabled: input?.enabled === true }
    }
    if (next.enabled && !hasLanPin(next)) {
      return { ok: false, error: 'PIN_REQUIRED', state: buildState() }
    }
    configStore.saveAuth(next)
    // 开关 / PIN 一变，之前发出去的 cookie 立刻失效
    sessions.clear()
    attempts.reset()
    notify()
    return { ok: true, state: buildState() }
  }

  const dispose = (): void => {
    disposed = true
    sessions.clear()
    const active = server
    server = null
    listeningConfig = null
    startedAt = ''
    if (active) {
      try {
        active.close()
      } catch {
        // 已经关闭
      }
      active.closeAllConnections?.()
    }
  }

  return { state: buildState, start, stop, setAuth, dispose }
}
