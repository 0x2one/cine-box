/**
 * HLS playlist 的解析与本地化改写：纯函数，不碰 fs / net。
 * 密钥 / init 分片的实际下载通过 `localizeAux` 回调注入，单测里可以直接给假实现。
 * 所有路径都是相对包根目录的正斜杠路径。
 */

import { extname } from 'path'

/** 下载失败原因：引擎负责映射成中文提示 */
export class HlsDownloadError extends Error {
  code: string

  constructor(code: string, message?: string) {
    super(message ?? code)
    this.name = 'HlsDownloadError'
    this.code = code
  }
}

/** master playlist 里的一个码率变体 */
export interface PlaylistVariant {
  /** `#EXT-X-STREAM-INF` 所在行 */
  tagIndex: number
  /** 变体地址所在行 */
  uriIndex: number
  bandwidth: number
  uri: string
}

/** 一个待下载的分片 */
export interface MediaSegmentJob {
  url: string
  /** `bytes=start-end` 里的值；没有 Range 时为 undefined */
  range?: string
  /** 服务器忽略 Range、返回整段时在本地切片 */
  byteRange?: { start: number; length: number }
  /** 相对包根目录的输出路径 */
  rel: string
  /** playlist 里写下的本地文件名（相对当前 playlist 所在目录） */
  name: string
}

export interface MediaPlaylistRewrite {
  /** 改写后的 playlist 行（空行已去掉） */
  lines: string[]
  segments: MediaSegmentJob[]
  /** 原 playlist 是否有 `#EXT-X-ENDLIST`（没有就是直播流） */
  endList: boolean
}

/**
 * 下载过程中的「边下边看」playlist 文件名（F-06）。
 * 它和正式 playlist 放在同一个目录：正式 playlist 里引用分片的相对文件名不用重写，
 * 本机播放服务按 `/pkg/<id>/index.partial.m3u8` 直接取。
 */
export const PARTIAL_PLAYLIST_NAME = 'index.partial.m3u8'

/** 正式 playlist 的文件名：master / media 都叫这个 */
export const PLAYLIST_NAME = 'index.m3u8'

export function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

/** 从当前 playlist 所在目录引用包内目标时的相对路径 */
export function relativeFrom(dirRel: string, targetRel: string): string {
  const from = dirRel ? dirRel.split('/') : []
  const target = targetRel.split('/')
  for (let index = 0; index < from.length; index += 1) {
    if (target[index] !== from[index]) return targetRel
  }
  return target.slice(from.length).join('/')
}

export function resolveUrl(base: string, uri: string): string {
  try {
    return new URL(uri, base).toString()
  } catch {
    throw new HlsDownloadError('PLAYLIST', `播放地址不合法：${uri.slice(0, 200)}`)
  }
}

const SEGMENT_EXTENSIONS = new Set(['.ts', '.m4s', '.mp4', '.aac', '.m4a', '.vtt'])

export function extensionOf(url: string, fallback: string): string {
  try {
    const ext = extname(new URL(url).pathname).toLowerCase()
    if (SEGMENT_EXTENSIONS.has(ext)) return ext
  } catch {
    // 不是标准 URL：用兜底扩展名
  }
  return fallback
}

export function segmentExtension(url: string): string {
  return extensionOf(url, '.ts')
}

/** 解析 `KEY=VALUE,KEY="VALUE,WITH,COMMAS"` 形式的标签属性 */
export function parseAttributes(input: string): Record<string, string> {
  const result: Record<string, string> = {}
  let index = 0
  while (index < input.length) {
    while (input[index] === ',' || input[index] === ' ') index += 1
    const eq = input.indexOf('=', index)
    if (eq < 0) break
    const key = input.slice(index, eq).trim().toUpperCase()
    let value: string
    let cursor = eq + 1
    if (input[cursor] === '"') {
      cursor += 1
      const start = cursor
      while (cursor < input.length && input[cursor] !== '"') cursor += 1
      value = input.slice(start, cursor)
      cursor += 1
    } else {
      const start = cursor
      while (cursor < input.length && input[cursor] !== ',') cursor += 1
      value = input.slice(start, cursor).trim()
    }
    if (key) result[key] = value
    while (cursor < input.length && input[cursor] !== ',') cursor += 1
    index = cursor + 1
  }
  return result
}

export function replaceUri(line: string, local: string): string {
  return line.replace(/URI="[^"]*"/i, `URI="${local}"`)
}

export function dropAttribute(line: string, name: string): string {
  return line.replace(new RegExp(`,\\s*${name}="[^"]*"`, 'i'), '')
}

export function isMasterPlaylist(lines: string[]): boolean {
  return lines.some((line) => line.trim().toUpperCase().startsWith('#EXT-X-STREAM-INF'))
}

export function parseVariants(lines: string[]): PlaylistVariant[] {
  const variants: PlaylistVariant[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trim().toUpperCase().startsWith('#EXT-X-STREAM-INF')) continue
    let uriIndex = index + 1
    while (
      uriIndex < lines.length &&
      (!lines[uriIndex].trim() || lines[uriIndex].trim().startsWith('#'))
    ) {
      uriIndex += 1
    }
    if (uriIndex >= lines.length) continue
    const bandwidth = Number(
      parseAttributes(lines[index].slice(lines[index].indexOf(':') + 1)).BANDWIDTH
    )
    variants.push({
      tagIndex: index,
      uriIndex,
      bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
      uri: lines[uriIndex].trim()
    })
  }
  return variants
}

/** 取码率最高的变体；没有变体时返回 null */
export function pickVariant(variants: PlaylistVariant[]): PlaylistVariant | null {
  return variants.reduce<PlaylistVariant | null>(
    (best, item) => (!best || item.bandwidth > best.bandwidth ? item : best),
    null
  )
}

/** 解析 `#EXT-X-BYTERANGE` 的取值（不含标签名）；非法时返回 null */
export function parseByteRange(value: string): { length: number; offset?: number } | null {
  const [lengthText, offsetText] = value.trim().split('@')
  const length = Number(lengthText)
  if (!Number.isFinite(length) || length <= 0) return null
  const offset = offsetText !== undefined ? Number(offsetText) : undefined
  return { length, offset: Number.isFinite(offset) ? offset : undefined }
}

function padSegment(index: number): string {
  return String(index).padStart(6, '0')
}

/**
 * 改写一个 media playlist：分片 / 密钥 / init 全部换成本地文件名，
 * BYTERANGE 拆成独立分片并去掉标签。`localizeAux` 负责真正下载密钥 / init，
 * 返回该文件相对当前 playlist 所在目录的文件名。
 */
export async function rewriteMediaPlaylist(options: {
  lines: string[]
  /** 解析相对地址用的 playlist 最终地址 */
  baseUrl: string
  /** 当前 playlist 相对包根目录的目录 */
  dirRel: string
  /** 同一个资源连续 EXT-X-BYTERANGE 时，缺省 offset 接着上一段走 */
  byteRangeEnds: Map<string, number>
  localizeAux: (kind: 'key' | 'init', url: string) => Promise<string>
}): Promise<MediaPlaylistRewrite> {
  const { lines, baseUrl, dirRel, byteRangeEnds, localizeAux } = options
  const out: string[] = []
  const segments: MediaSegmentJob[] = []
  let endList = false
  let segmentIndex = 0
  let pendingRange: { length: number; offset?: number } | null = null

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (!line.startsWith('#')) {
      segmentIndex += 1
      const absolute = resolveUrl(baseUrl, line)
      const name = `seg-${padSegment(segmentIndex)}${segmentExtension(absolute)}`
      const job: MediaSegmentJob = { url: absolute, rel: joinRel(dirRel, name), name }
      if (pendingRange) {
        const start = pendingRange.offset ?? byteRangeEnds.get(absolute) ?? 0
        const end = start + pendingRange.length - 1
        job.range = `${start}-${end}`
        job.byteRange = { start, length: pendingRange.length }
        byteRangeEnds.set(absolute, end + 1)
        pendingRange = null
      }
      segments.push(job)
      out.push(name)
      continue
    }

    if (line.toUpperCase().startsWith('#EXT-X-ENDLIST')) {
      endList = true
      out.push(line)
      continue
    }
    if (line.toUpperCase().startsWith('#EXT-X-BYTERANGE:')) {
      const parsed = parseByteRange(line.slice(line.indexOf(':') + 1))
      if (parsed) pendingRange = parsed
      continue
    }
    if (line.toUpperCase().startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice(line.indexOf(':') + 1))
      const method = (attrs.METHOD ?? '').toUpperCase()
      if (method === '' || method === 'NONE') {
        out.push(line)
        continue
      }
      if (method !== 'AES-128') {
        throw new HlsDownloadError('ENCRYPTED', `不支持的加密方式：${method}`)
      }
      if (!attrs.URI) throw new HlsDownloadError('PLAYLIST', '密钥地址缺失')
      const local = await localizeAux('key', resolveUrl(baseUrl, attrs.URI))
      out.push(replaceUri(line, local))
      continue
    }
    if (line.toUpperCase().startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice(line.indexOf(':') + 1))
      if (!attrs.URI) throw new HlsDownloadError('PLAYLIST', 'init 分片地址缺失')
      const local = await localizeAux('init', resolveUrl(baseUrl, attrs.URI))
      out.push(dropAttribute(replaceUri(line, local), 'BYTERANGE'))
      continue
    }
    out.push(line)
  }

  return { lines: out, segments, endList }
}

/**
 * 改写 master playlist：只保留选中的码率变体（本地路径），
 * 其它变体与 `#EXT-X-I-FRAME-STREAM-INF` 整段去掉，音轨 / 字幕换成调用方给的本地行。
 */
export function rewriteMasterPlaylist(options: {
  lines: string[]
  variants: PlaylistVariant[]
  chosen: PlaylistVariant
  /** 选中的变体 playlist 相对包根目录的路径 */
  variantRel: string
  /** master 自己相对包根目录的目录 */
  dirRel: string
  /** 行号 → 已改写好的音轨 / 字幕行 */
  renditionRewrites: Map<number, string>
}): string[] {
  const { lines, variants, chosen, variantRel, dirRel, renditionRewrites } = options
  const skip = new Set<number>()
  for (const variant of variants) {
    if (variant === chosen) continue
    skip.add(variant.tagIndex)
    skip.add(variant.uriIndex)
  }
  const out: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line) continue
    if (line.toUpperCase().startsWith('#EXT-X-I-FRAME-STREAM-INF')) continue
    if (skip.has(index)) continue
    if (index === chosen.uriIndex) {
      out.push(relativeFrom(dirRel, variantRel))
      continue
    }
    const rewrite = renditionRewrites.get(index)
    out.push(rewrite ?? line)
  }
  return out
}

/* ── 边下边看（F-06）：partial playlist 的纯逻辑 ── */

/**
 * 从第 0 个开始连续完成的分片数。
 * 分片是并发下载的，完成顺序不固定：只有连续前缀才能写成稳定序号的清单，
 * 中间缺一个的话后面的分片即使下完了也不能出现在 partial 里。
 */
export function contiguousSegmentPrefix(completed: Iterable<number>): number {
  const done = new Set(completed)
  let prefix = 0
  while (done.has(prefix)) prefix += 1
  return prefix
}

/** 把一条已经本地化的 playlist 地址换成同目录的 partial playlist 地址 */
export function toPartialUri(uri: string): string {
  return /(^|\/)index\.m3u8$/i.test(uri) ? uri.replace(/index\.m3u8$/i, PARTIAL_PLAYLIST_NAME) : uri
}

/**
 * 生成 media playlist 的 partial 版本：只保留「从第 0 个开始连续完成」的分片。
 *
 * - 并发下载完成顺序不固定，只输出连续前缀，MEDIA-SEQUENCE / 分片序号才稳定，
 *   播放器按 sn 拿到的分片不会错位；
 * - header（TARGETDURATION / MEDIA-SEQUENCE …）与密钥 / init / 其它标签照原样带上，
 *   但**不写 ENDLIST** —— 播放器把它当直播流，按 TARGETDURATION 刷新，播到末尾会等新分片；
 * - 源的 PLAYLIST-TYPE:VOD 改成 EVENT（只增不减的事件型），Safari 原生播放器也不会
 *   当成「已经播完的点播」直接收尾；
 * - 写入 EXT-X-START:TIME-OFFSET=0：hls.js 对没有 ENDLIST 的清单默认从「直播边缘」
 *   （末尾前 3 个 TARGETDURATION）起播，边下边看会直接跳到下载进度处（spike 结论）。
 */
export function buildPartialMediaPlaylist(options: {
  /** rewriteMediaPlaylist 改写后的完整行（空行已去掉） */
  lines: string[]
  /** 从第 0 个开始连续完成的分片数 */
  completed: number
}): string[] {
  const total = Math.max(0, Math.floor(options.completed))
  if (total === 0) return []
  const out: string[] = []
  /** 第一条分片之前的标签：header + KEY / MAP */
  const header: string[] = []
  /** 上一条分片之后攒下的标签：只有下一条分片也被收进来时才提交 */
  const pending: string[] = []
  let started = false
  let segments = 0
  for (const rawLine of options.lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#')) {
      const upper = line.toUpperCase()
      if (upper.startsWith('#EXT-X-ENDLIST')) continue
      const tags = started ? pending : header
      // 源的 PLAYLIST-TYPE:VOD 换成 EVENT：partial 是只增不减的事件型清单
      tags.push(upper.startsWith('#EXT-X-PLAYLIST-TYPE:VOD') ? '#EXT-X-PLAYLIST-TYPE:EVENT' : line)
      continue
    }
    // 分片行：连续前缀之外的分片到此为止，后面的标签（EXTINF / DISCONTINUITY…）一并丢掉
    if (segments >= total) break
    if (!started) {
      // START 是整条清单的属性，紧跟 #EXTM3U 最稳（放进 header 里、EXTINF 之前的位置）
      const headerOut = [...header]
      const at = headerOut[0]?.toUpperCase().startsWith('#EXTM3U') ? 1 : 0
      headerOut.splice(at, 0, '#EXT-X-START:TIME-OFFSET=0')
      out.push(...headerOut)
      started = true
    }
    out.push(...pending)
    pending.length = 0
    out.push(line)
    segments += 1
  }
  return segments > 0 ? out : []
}

/**
 * 生成 master playlist 的 partial 版本：把所有子 playlist 地址换成本目录的
 * `index.partial.m3u8`，这样正片 / 音轨 / 字幕各自边下边长。
 * 源里的 EXT-X-START（通常是「从直播边缘起播」）去掉，交给 media partial 自己的 TIME-OFFSET=0。
 */
export function buildPartialMasterPlaylist(lines: string[]): string[] {
  const out: string[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const upper = line.toUpperCase()
    if (upper.startsWith('#EXT-X-ENDLIST')) continue
    if (upper.startsWith('#EXT-X-START')) continue
    if (line.startsWith('#')) {
      out.push(
        line.replace(
          /URI="([^"]*)"/gi,
          (_match: string, uri: string) => `URI="${toPartialUri(uri)}"`
        )
      )
      continue
    }
    out.push(toPartialUri(line))
  }
  return out
}

/** partial playlist 的节流决策：间隔不足时不写，返回下一次该写的时间 */
export function nextPartialFlush(
  now: number,
  lastWriteAt: number,
  intervalMs = 250
): { write: boolean; at: number } {
  if (now - lastWriteAt >= intervalMs) return { write: true, at: now }
  return { write: false, at: lastWriteAt + intervalMs }
}
