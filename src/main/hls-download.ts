/**
 * HLS 点播流下载：把 master / media playlist、分片、密钥和 init 分片落成
 * 一份自包含的本地 HLS 包，playlist 里的地址全部改写成本地相对文件名。
 *
 * 这里不 import electron，`fetch` 由调用方注入：
 * 生产环境用 `net.fetch`（走 Chromium 网络栈，代理 / 证书行为一致），
 * 冒烟测试用全局 fetch。所有路径都是相对包根目录的正斜杠路径。
 * playlist 的解析 / 改写等纯逻辑在 `hls-playlist.ts`，由单测直接覆盖。
 */

import { randomUUID } from 'crypto'
import { promises as fsp } from 'fs'
import { join } from 'path'
import {
  HlsDownloadError,
  PARTIAL_PLAYLIST_NAME,
  PLAYLIST_NAME,
  buildPartialMasterPlaylist,
  buildPartialMediaPlaylist,
  contiguousSegmentPrefix,
  extensionOf,
  isMasterPlaylist,
  joinRel,
  nextPartialFlush,
  parseAttributes,
  parseVariants,
  pickVariant,
  relativeFrom,
  replaceUri,
  resolveUrl,
  rewriteMasterPlaylist,
  rewriteMediaPlaylist
} from './hls-playlist'

export { HlsDownloadError } from './hls-playlist'
export { PARTIAL_PLAYLIST_NAME } from './hls-playlist'

/** 单个 playlist 文本上限 */
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024
/** 单个分片 / init / 密钥上限 */
const MAX_RESOURCE_BYTES = 128 * 1024 * 1024
/** 一条线路最多多少分片（不同码率的变体 / 字幕轨合计） */
const MAX_SEGMENTS = 20000
/** 单个 playlist 内部同时下载多少个分片 */
const SEGMENT_CONCURRENCY = 3
/**
 * 边下边看（F-06）：连续完成多少个分片之后才开始写 partial playlist。
 * 只按「连续前缀」算，所以这两个分片一定是播放器能直接接着播的。
 */
const PARTIAL_MIN_SEGMENTS = 2
/** partial playlist 的写入节流间隔：分片完成得很密时不必每个都重写一次 */
const PARTIAL_THROTTLE_MS = 250
const REQUEST_TIMEOUT = 30_000
const REQUEST_RETRIES = 2
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export type HlsFetch = (url: string, init?: RequestInit) => Promise<Response>

export interface HlsDownloadProgress {
  /** 已下载分片数 */
  downloaded: number
  /** 目前发现的全部 playlist 的分片数（含音轨 / 字幕） */
  total: number
  /** 已落盘字节数 */
  receivedBytes: number
}

export interface HlsDownloadOptions {
  /** 入口 m3u8 地址（master 或 media 都行） */
  url: string
  /** 缓存包目录（本函数会 mkdir） */
  dir: string
  signal: AbortSignal
  fetchImpl: HlsFetch
  onProgress?: (progress: HlsDownloadProgress) => void
  /** 单个 playlist 内部的分片并发数，默认 3 */
  concurrency?: number
  /**
   * 全局限速（F-01）：每读到一段字节就领一次令牌，限速 0 时不调用。
   * 由 `download-engine` 传进来，同一个令牌桶被所有任务共用。
   */
  throttle?: (bytes: number, signal?: AbortSignal) => Promise<void>
}

export interface HlsDownloadResult {
  bytes: number
  segments: number
  /** 最终 playlist 的绝对路径（包根目录的 index.m3u8） */
  playlistFile: string
}

interface DownloadContext {
  dir: string
  fetchImpl: HlsFetch
  signal: AbortSignal
  concurrency: number
  onProgress?: (progress: HlsDownloadProgress) => void
  /** 全局限速（F-01）：没配置就不传，走原来的整段 arrayBuffer */
  throttle?: (bytes: number, signal?: AbortSignal) => Promise<void>
  downloaded: number
  totalSegments: number
  receivedBytes: number
  createdDirs: Set<string>
  /** `${dirRel}\u0000${url}` → 同目录下的本地文件名 */
  auxCache: Map<string, string>
  auxCounters: Map<string, number>
  /** 同一个资源连续 EXT-X-BYTERANGE 时，缺省 offset 接着上一段走 */
  byteRangeEnds: Map<string, number>
  mediaCounters: Map<string, number>
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new HlsDownloadError('ABORT', '下载已取消')
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function originOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return ''
  }
}

function requestHeaders(url: string, range?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: '*/*',
    'Accept-Encoding': 'identity'
  }
  const origin = originOf(url)
  if (origin) headers.Referer = `${origin}/`
  if (range) headers.Range = `bytes=${range}`
  return headers
}

/**
 * 按流读响应体：每读一段先跟令牌桶领令牌，再攒起来。
 * 不这么做的话 `arrayBuffer()` 是一次性把整段拉完，限速只能等到读完之后才知道用了多少，
 * 等于没限。顺手在流里检查大小上限，超大分片能早点断掉，不占满内存。
 */
async function readThrottled(
  response: Response,
  ctx: DownloadContext
): Promise<Uint8Array> {
  const throttle = ctx.throttle
  const body = response.body
  if (!throttle || !body) return new Uint8Array(await response.arrayBuffer())
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      throwIfAborted(ctx.signal)
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > MAX_RESOURCE_BYTES) {
        throw new HlsDownloadError('TOO_LARGE', '单个分片超过大小上限')
      }
      await throttle(value.byteLength, ctx.signal)
      chunks.push(value)
    }
  } finally {
    // 提前退出（超限 / 取消）时把连接放掉，别让 fetch 继续在后台收数据
    reader.releaseLock()
  }
  if (chunks.length === 1) return chunks[0]
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/** 带超时 / 重试 / 取消的 GET；返回字节、状态码和最终地址（跟随重定向后的 base） */
async function fetchResource(  ctx: DownloadContext,
  url: string,
  range?: string
): Promise<{ bytes: Uint8Array; status: number; url: string }> {
  for (let attempt = 0; ; attempt += 1) {
    throwIfAborted(ctx.signal)
    const controller = new AbortController()
    const onAbort = (): void => controller.abort()
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT)
    try {
      const response = await ctx.fetchImpl(url, {
        headers: requestHeaders(url, range),
        signal: controller.signal
      })
      if (!response.ok) {
        const retryable =
          response.status === 408 || response.status === 429 || response.status >= 500
        if (retryable && attempt < REQUEST_RETRIES) {
          await wait(400 * (attempt + 1))
          continue
        }
        throw new HlsDownloadError(`HTTP_${response.status}`, `HTTP ${response.status}`)
      }
      const bytes = ctx.throttle
        ? await readThrottled(response, ctx)
        : new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > MAX_RESOURCE_BYTES) {
        throw new HlsDownloadError('TOO_LARGE', '单个分片超过大小上限')
      }
      return { bytes, status: response.status, url: response.url || url }
    } catch (error) {
      if (ctx.signal.aborted) throw new HlsDownloadError('ABORT', '下载已取消')
      if (error instanceof HlsDownloadError) throw error
      // 超时 / 网络抖动：重试
      if (attempt < REQUEST_RETRIES) {
        await wait(400 * (attempt + 1))
        continue
      }
      throw new HlsDownloadError('NETWORK', (error as Error)?.message ?? '网络错误')
    } finally {
      clearTimeout(timer)
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }
}

async function fetchText(
  ctx: DownloadContext,
  url: string
): Promise<{ text: string; url: string }> {
  const { bytes, url: finalUrl } = await fetchResource(ctx, url)
  if (bytes.byteLength > MAX_PLAYLIST_BYTES) {
    throw new HlsDownloadError('TOO_LARGE', '播放列表超过大小上限')
  }
  return { text: new TextDecoder('utf-8').decode(bytes), url: finalUrl }
}

async function ensureDir(ctx: DownloadContext, dirRel: string): Promise<void> {
  if (!dirRel || ctx.createdDirs.has(dirRel)) return
  await fsp.mkdir(join(ctx.dir, ...dirRel.split('/')), { recursive: true })
  ctx.createdDirs.add(dirRel)
}

function fileRel(ctx: DownloadContext, rel: string): string {
  return join(ctx.dir, ...rel.split('/'))
}

/** 已存在的文件大小；不存在 / 不是文件返回 null（断点续传用） */
async function existingFileSize(ctx: DownloadContext, rel: string): Promise<number | null> {
  try {
    const info = await fsp.stat(fileRel(ctx, rel))
    return info.isFile() ? info.size : null
  } catch {
    return null
  }
}

/** 清掉上次中断留下的临时文件：只有 rename 成功的文件才算完成 */
async function cleanTempFiles(dir: string): Promise<void> {
  let entries: import('fs').Dirent[]
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await cleanTempFiles(full)
      continue
    }
    if (entry.isFile() && /\.tmp(?:-|$)/.test(entry.name)) {
      await fsp.unlink(full).catch(() => {})
      continue
    }
    // 上次运行 / 崩溃留下的 partial playlist 不能当成本次的进度：播放器会读到过期内容
    if (entry.isFile() && entry.name === PARTIAL_PLAYLIST_NAME) {
      await fsp.unlink(full).catch(() => {})
    }
  }
}

/** 删掉包里所有 partial playlist（下载完成 / 失败 / 取消 / 暂停时调用） */
async function removePartialPlaylists(dir: string): Promise<void> {
  let entries: import('fs').Dirent[]
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await removePartialPlaylists(full)
      continue
    }
    if (entry.isFile() && entry.name === PARTIAL_PLAYLIST_NAME) {
      await fsp.unlink(full).catch(() => {})
    }
  }
}

async function writeFileRel(ctx: DownloadContext, rel: string, bytes: Uint8Array): Promise<void> {
  const parts = rel.split('/')
  const dirRel = parts.slice(0, -1).join('/')
  await ensureDir(ctx, dirRel)
  const target = fileRel(ctx, rel)
  // 先写临时文件再 rename：暂停 / 崩溃时不会留下半截文件，重进任务可以按文件是否存在续传
  const temp = `${target}.tmp-${randomUUID()}`
  await fsp.writeFile(temp, bytes)
  try {
    await fsp.rename(temp, target)
  } catch {
    // Windows 上目标已存在 / 被占用时 rename 会失败：先删目标再重试一次
    await fsp.unlink(target).catch(() => {})
    await fsp.rename(temp, target)
  }
}

/**
 * 把若干行写成一个 playlist 文件（先写 `.tmp-<uuid>` 再 rename）。
 * 正式 playlist 与 partial playlist 都走这里：播放器随时可能读到它，
 * 半截文件会被当成「列表里只有几个分片」甚至解析失败。
 */
async function writePlaylistFile(
  ctx: DownloadContext,
  dirRel: string,
  name: string,
  lines: string[]
): Promise<string> {
  await ensureDir(ctx, dirRel)
  const text = `${lines.filter((line) => line !== '').join('\n')}\n`
  const target = join(ctx.dir, ...dirRel.split('/'), name)
  const temp = `${target}.tmp-${randomUUID()}`
  await fsp.writeFile(temp, text, 'utf8')
  try {
    await fsp.rename(temp, target)
  } catch {
    // Windows 上目标已存在 / 被占用时 rename 会失败：先删目标再重试一次
    await fsp.unlink(target).catch(() => {})
    await fsp.rename(temp, target)
  }
  return joinRel(dirRel, name)
}

async function writePlaylist(
  ctx: DownloadContext,
  dirRel: string,
  lines: string[]
): Promise<string> {
  return writePlaylistFile(ctx, dirRel, PLAYLIST_NAME, lines)
}

/** 边下边看：把「连续完成的分片」增量写成 partial playlist，节流写入 */
interface PartialPlaylistWriter {
  /** 某个下标的 分片已经落盘（断点续传里已存在的也算） */
  complete: (index: number) => void
  /** 停掉定时器并等最后一次写入落地，之后才能安全删 partial */
  dispose: () => Promise<void>
}

function createPartialWriter(
  ctx: DownloadContext,
  dirRel: string,
  lines: string[],
  onReady?: () => void
): PartialPlaylistWriter {
  const done = new Set<number>()
  /** 从 0 开始的连续完成前缀长度 */
  let prefix = 0
  let lastWriteAt = 0
  let timer: NodeJS.Timeout | null = null
  /** 串行写：节流定时器与完成回调可能同时触发，后写的不能先落盘 */
  let chain: Promise<void> = Promise.resolve()
  let announced = false

  const flush = (): void => {
    const content = buildPartialMediaPlaylist({ lines, completed: prefix })
    if (content.length === 0) return
    chain = chain
      .then(() => writePlaylistFile(ctx, dirRel, PARTIAL_PLAYLIST_NAME, content))
      .then(() => {
        if (announced) return
        announced = true
        // 第一条可播的 partial 落盘：master 那一层这时候才写自己的 partial
        onReady?.()
      })
      .catch(() => {})
  }

  const clearTimer = (): void => {
    if (!timer) return
    clearTimeout(timer)
    timer = null
  }

  return {
    complete: (index) => {
      done.add(index)
      prefix = contiguousSegmentPrefix(done)
      // 连续前缀还不够：播放器即使拿到也没东西可播，先不落盘
      if (prefix < PARTIAL_MIN_SEGMENTS) return
      const now = Date.now()
      const plan = nextPartialFlush(now, lastWriteAt, PARTIAL_THROTTLE_MS)
      if (plan.write) {
        lastWriteAt = plan.at
        clearTimer()
        flush()
        return
      }
      if (timer) return
      timer = setTimeout(
        () => {
          timer = null
          lastWriteAt = Date.now()
          flush()
        },
        Math.max(0, plan.at - now)
      )
      // 只在下一次分片完成前兜底写一次，不拖住进程退出
      timer.unref?.()
    },
    dispose: async () => {
      clearTimer()
      await chain.catch(() => {})
    }
  }
}

/** 固定并发的任务池：有一个失败就停止领取新任务 */
async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  let next = 0
  let failed: unknown = null
  const run = async (): Promise<void> => {
    while (!failed) {
      const index = next
      next += 1
      if (index >= items.length) return
      try {
        await worker(items[index], index)
      } catch (error) {
        failed = error
        return
      }
    }
  }
  const count = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: count }, () => run()))
  if (failed) throw failed
}

function reportProgress(ctx: DownloadContext): void {
  ctx.onProgress?.({
    downloaded: ctx.downloaded,
    total: ctx.totalSegments,
    receivedBytes: ctx.receivedBytes
  })
}

async function downloadAux(
  ctx: DownloadContext,
  url: string,
  dirRel: string,
  prefix: string,
  fallbackExt: string
): Promise<string> {
  const cacheKey = `${dirRel}\u0000${url}`
  const cached = ctx.auxCache.get(cacheKey)
  if (cached) return cached
  const counter = (ctx.auxCounters.get(prefix) ?? 0) + 1
  ctx.auxCounters.set(prefix, counter)
  const name = `${prefix}-${String(counter).padStart(6, '0')}${extensionOf(url, fallbackExt)}`
  const rel = joinRel(dirRel, name)
  const existing = await existingFileSize(ctx, rel)
  if (existing !== null) {
    // 断点续传：上次已经落盘的密钥 / init 直接用
    ctx.auxCache.set(cacheKey, name)
    ctx.receivedBytes += existing
    return name
  }
  const { bytes } = await fetchResource(ctx, url)
  // 密钥 / init 也算进包体积，下载中心的「实际大小」才对得上
  ctx.receivedBytes += bytes.byteLength
  await writeFileRel(ctx, rel, bytes)
  ctx.auxCache.set(cacheKey, name)
  return name
}

/** 下载 master 里带 URI 的音轨 / 字幕轨，返回 lineIndex → 改写后的行 */
async function localizeRenditions(
  ctx: DownloadContext,
  url: string,
  dirRel: string,
  lines: string[],
  depth: number
): Promise<Map<number, string>> {
  const rewrites = new Map<number, string>()
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line.toUpperCase().startsWith('#EXT-X-MEDIA:')) continue
    const attrs = parseAttributes(line.slice(line.indexOf(':') + 1))
    const uri = attrs.URI
    const type = (attrs.TYPE ?? 'media').toLowerCase()
    if (!uri || type === 'closed-captions') continue
    const counter = (ctx.mediaCounters.get(type) ?? 0) + 1
    ctx.mediaCounters.set(type, counter)
    const childRel = await localizePlaylist(
      ctx,
      resolveUrl(url, uri),
      joinRel(dirRel, `${type}-${counter}`),
      depth + 1
    )
    rewrites.set(index, replaceUri(line, relativeFrom(dirRel, childRel)))
  }
  return rewrites
}

async function localizeMaster(
  ctx: DownloadContext,
  url: string,
  dirRel: string,
  lines: string[],
  depth: number,
  onPartialReady?: () => void
): Promise<string> {
  const variants = parseVariants(lines)
  const chosen = pickVariant(variants)
  if (!chosen) throw new HlsDownloadError('PLAYLIST', 'master 播放列表里没有码率')

  // 先下音轨 / 字幕（量小），再下视频变体：进度总量尽早确定，视频分片占大头
  const renditionRewrites = await localizeRenditions(ctx, url, dirRel, lines, depth)
  const variantDir = joinRel(dirRel, 'variant')

  /**
   * 根目录的 partial master：音轨 / 字幕通常已经下完，正片一出现可播的分片就把它写出来。
   * 时机放在「正片的第一条可播 partial 落盘之后」，否则播放器会先拿到一份指向
   * 还不存在的 variant partial 的清单（404 重试会白等）。
   */
  let masterPartialWritten = false
  /** partial master 的写入 promise：回调里赋值，收尾时等它落地 */
  let masterPartialWrite: Promise<void> = Promise.resolve()
  const writeMasterPartial = (): void => {
    if (masterPartialWritten) return
    masterPartialWritten = true
    const partialLines = buildPartialMasterPlaylist(
      rewriteMasterPlaylist({
        lines,
        variants,
        chosen,
        // 只用来拼 URI：正片 partial 一定落在 variantDir 下
        variantRel: joinRel(variantDir, PLAYLIST_NAME),
        dirRel,
        renditionRewrites
      })
    )
    masterPartialWrite = writePlaylistFile(ctx, dirRel, PARTIAL_PLAYLIST_NAME, partialLines).then(
      () => {
        // 变体本身还是 master（嵌套）时，上一层要等这一层先落盘再写自己的 partial
        onPartialReady?.()
      }
    )
  }

  const variantRel = await localizePlaylist(
    ctx,
    resolveUrl(url, chosen.uri),
    variantDir,
    depth + 1,
    writeMasterPartial
  )
  // 等 partial master 落盘：不然收尾删 partial 之后它才写完，会留下一个过期清单
  await masterPartialWrite.catch(() => {})

  const out = rewriteMasterPlaylist({
    lines,
    variants,
    chosen,
    variantRel,
    dirRel,
    renditionRewrites
  })
  return writePlaylist(ctx, dirRel, out)
}

async function localizeMedia(
  ctx: DownloadContext,
  url: string,
  dirRel: string,
  lines: string[],
  onPartialReady?: () => void
): Promise<string> {
  // 解析 / 改写走纯函数（hls-playlist.ts），密钥 / init 的实际下载仍在这里做
  const rewritten = await rewriteMediaPlaylist({
    lines,
    baseUrl: url,
    dirRel,
    byteRangeEnds: ctx.byteRangeEnds,
    localizeAux: (kind, auxUrl) =>
      downloadAux(ctx, auxUrl, dirRel, kind, kind === 'key' ? '.bin' : '.mp4')
  })

  if (!rewritten.endList) throw new HlsDownloadError('LIVE', '直播流不支持缓存')
  if (rewritten.segments.length === 0) {
    throw new HlsDownloadError('NO_SEGMENTS', '播放列表里没有分片')
  }
  ctx.totalSegments += rewritten.segments.length
  if (ctx.totalSegments > MAX_SEGMENTS) {
    throw new HlsDownloadError('TOO_LARGE', '分片数量超过上限')
  }

  // 边下边看（F-06）：每完成一个分片就把「连续前缀」写进 partial playlist
  const partial = createPartialWriter(ctx, dirRel, rewritten.lines, onPartialReady)
  try {
    await runPool(rewritten.segments, ctx.concurrency, async (job, index) => {
      throwIfAborted(ctx.signal)
      // 断点续传：本地已经有这个文件就跳过（文件是 rename 出来的，存在即完整）
      const existing = await existingFileSize(ctx, job.rel)
      if (existing !== null) {
        ctx.downloaded += 1
        ctx.receivedBytes += existing
        reportProgress(ctx)
        partial.complete(index)
        return
      }
      const { bytes, status } = await fetchResource(ctx, job.url, job.range)
      let body = bytes
      if (job.byteRange && status === 200 && bytes.byteLength > job.byteRange.length) {
        body = bytes.slice(job.byteRange.start, job.byteRange.start + job.byteRange.length)
      }
      await writeFileRel(ctx, job.rel, body)
      ctx.downloaded += 1
      ctx.receivedBytes += body.byteLength
      reportProgress(ctx)
      partial.complete(index)
    })
  } finally {
    // 等最后一次 partial 写入落地：之后再删 partial 才不会被迟到的写入复活
    await partial.dispose()
  }

  return writePlaylist(ctx, dirRel, rewritten.lines)
}

/** 递归本地化一个 playlist；返回值是相对包根目录的 playlist 路径 */
async function localizePlaylist(
  ctx: DownloadContext,
  url: string,
  dirRel: string,
  depth: number,
  onPartialReady?: () => void
): Promise<string> {
  throwIfAborted(ctx.signal)
  if (depth > 3) throw new HlsDownloadError('PLAYLIST', '播放列表嵌套过深')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new HlsDownloadError('PLAYLIST', '播放地址不合法')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HlsDownloadError('PLAYLIST', '只支持 http(s) 播放地址')
  }
  const { text, url: finalUrl } = await fetchText(ctx, url)
  const lines = text.split(/\r?\n/)
  // 相对分片要按重定向后的最终地址解析，否则 http → https / 换域名的站会全部 404
  return isMasterPlaylist(lines)
    ? localizeMaster(ctx, finalUrl, dirRel, lines, depth, onPartialReady)
    : localizeMedia(ctx, finalUrl, dirRel, lines, onPartialReady)
}

/** 下载一整套 HLS 点播流到 dir；失败时抛出 HlsDownloadError（调用方负责清理目录） */
export async function downloadHlsPackage(options: HlsDownloadOptions): Promise<HlsDownloadResult> {
  if (!options.url || !options.dir) {
    throw new HlsDownloadError('PLAYLIST', '缺少播放地址或保存目录')
  }
  await fsp.mkdir(options.dir, { recursive: true })
  // 暂停 / 崩溃留下的临时文件先清掉，剩下的成品文件就是断点
  await cleanTempFiles(options.dir)
  const ctx: DownloadContext = {
    dir: options.dir,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    concurrency: Math.max(1, options.concurrency ?? SEGMENT_CONCURRENCY),
    onProgress: options.onProgress,
    throttle: options.throttle,
    downloaded: 0,
    totalSegments: 0,
    receivedBytes: 0,
    createdDirs: new Set(),
    auxCache: new Map(),
    auxCounters: new Map(),
    byteRangeEnds: new Map(),
    mediaCounters: new Map()
  }
  let playlistRel: string
  try {
    playlistRel = await localizePlaylist(ctx, options.url, '', 0)
  } catch (error) {
    // 失败 / 取消 / 暂停都不留 partial：resume 时从断点分片重新生成，避免播放器读到过期清单
    await removePartialPlaylists(options.dir)
    throw error
  }
  // 正式 playlist 已经全部写好，partial 使命结束；删掉之后本机服务会把
  // index.partial.m3u8 的请求回落到正式 playlist，正在边下边看的播放器不会 404
  await removePartialPlaylists(options.dir)
  return {
    bytes: ctx.receivedBytes,
    segments: ctx.downloaded,
    playlistFile: join(options.dir, ...playlistRel.split('/'))
  }
}
