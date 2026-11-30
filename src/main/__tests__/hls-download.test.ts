import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { downloadHlsPackage } from '../hls-download'
import { PARTIAL_PLAYLIST_NAME } from '../hls-playlist'

/**
 * F-06 边下边看：下载过程中真的会写出「逐步变长的 partial playlist」。
 * 这里不加载 Electron：downloadHlsPackage 只依赖 fs 与注入的 fetch，配一个慢速本机
 * HLS 源就能在下载途中读 partial，验证连续前缀 / 没有 ENDLIST / master 指向子 partial，
 * 以及下载完成后 partial 被清掉、正式 playlist 带 ENDLIST。
 */

const cleanups: (() => void)[] = []

afterEach((): void => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(address && typeof address === 'object' ? address.port : 0)
    })
  })
}

const SEGMENTS = 8
const SEGMENT_DELAY = 90

/** 慢速 HLS 源：每个分片延迟返回，下载会在途中停留足够久 */
async function startSource(withMaster: boolean): Promise<{ origin: string; entry: string }> {
  const segment = (index: number): Buffer => Buffer.alloc(512, 0x47 + index)
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    ...Array.from({ length: SEGMENTS }, (_, index) => `#EXTINF:2.000000,\nseg-${index}.ts`),
    '#EXT-X-ENDLIST'
  ].join('\n')
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    if (url === '/media.m3u8' || url === '/variant/index.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
      res.end(media)
      return
    }
    if (url === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
      res.end(['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=800000', 'variant/index.m3u8'].join('\n'))
      return
    }
    const match = /^\/variant\/seg-(\d+)\.ts$/.exec(url) ?? /^\/seg-(\d+)\.ts$/.exec(url)
    if (match) {
      const index = Number(match[1])
      setTimeout(() => {
        const body = segment(index)
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': body.length })
        res.end(body)
      }, SEGMENT_DELAY)
      return
    }
    res.writeHead(404)
    res.end()
  })
  cleanups.push(() => {
    server.close()
    server.closeAllConnections?.()
  })
  const port = await listen(server)
  const origin = `http://127.0.0.1:${port}`
  return { origin, entry: withMaster ? `${origin}/master.m3u8` : `${origin}/media.m3u8` }
}

/** 下载途中反复读 partial playlist，返回读到的每一份内容（去重后按时间顺序） */
async function downloadWatchingPartials(
  entry: string,
  dir: string,
  file: string
): Promise<string[]> {
  const snapshots: string[] = []
  const timer = setInterval(() => {
    try {
      const text = readFileSync(file, 'utf8')
      if (snapshots[snapshots.length - 1] !== text) snapshots.push(text)
    } catch {
      // 还没写出来
    }
  }, 15)
  try {
    await downloadHlsPackage({
      url: entry,
      dir,
      signal: new AbortController().signal,
      fetchImpl: (url, init) => fetch(url, init),
      concurrency: 1
    })
  } finally {
    clearInterval(timer)
  }
  // 收尾那次可能刚好错过，补读一次（此时文件应已被删掉）
  try {
    const text = readFileSync(file, 'utf8')
    if (snapshots[snapshots.length - 1] !== text) snapshots.push(text)
  } catch {
    // 已删除，正常
  }
  return snapshots
}

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cinebox-partial-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('downloadHlsPackage 边下边看', (): void => {
  it('下载途中写出逐步变长的 partial，结束后删掉并留下带 ENDLIST 的正式清单', async (): Promise<void> => {
    const { entry } = await startSource(false)
    const dir = makeDir()
    const partial = join(dir, PARTIAL_PLAYLIST_NAME)

    const snapshots = await downloadWatchingPartials(entry, dir, partial)

    expect(snapshots.length).toBeGreaterThan(0)
    const segmentCounts = snapshots.map(
      (text) => text.split('\n').filter((line) => line.startsWith('seg-')).length
    )
    // 每份 partial 都至少有两个连续分片，且分片数只增不减
    expect(segmentCounts[0]).toBeGreaterThanOrEqual(2)
    expect(segmentCounts).toEqual([...segmentCounts].sort((a, b) => a - b))
    for (const text of snapshots) {
      expect(text).toContain('#EXT-X-START:TIME-OFFSET=0')
      expect(text).not.toContain('#EXT-X-ENDLIST')
      // 只列连续前缀：分片序号必须从 1 开始连续
      const indexes = text
        .split('\n')
        .filter((line) => line.startsWith('seg-'))
        .map((line) => Number(/seg-(\d+)\.ts/.exec(line)?.[1] ?? 0))
      expect(indexes).toEqual(indexes.map((_, index) => index + 1))
    }

    // 下载完成后 partial 必须消失，正式清单带 ENDLIST
    expect(existsSync(partial)).toBe(false)
    const finalLines = readFileSync(join(dir, 'index.m3u8'), 'utf8')
    expect(finalLines).toContain('#EXT-X-ENDLIST')
    expect(finalLines.split('\n').filter((line) => line.startsWith('seg-'))).toHaveLength(
      SEGMENTS
    )
  }, 30000)

  it('取消（暂停 / 失败走同一条清理路径）时 partial 被删掉', async (): Promise<void> => {
    const { entry } = await startSource(false)
    const dir = makeDir()
    const partial = join(dir, PARTIAL_PLAYLIST_NAME)
    const controller = new AbortController()
    const task = downloadHlsPackage({
      url: entry,
      dir,
      signal: controller.signal,
      fetchImpl: (url, init) => fetch(url, init),
      concurrency: 1
    })
    // 等 partial 真的写出来再取消，否则测不到清理
    const deadline = Date.now() + 5000
    while (!existsSync(partial)) {
      if (Date.now() > deadline) throw new Error('partial 一直没出现')
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    controller.abort()
    await expect(task).rejects.toThrow()
    expect(existsSync(partial)).toBe(false)
  }, 30000)

  it('master 入口的 partial 是一个指向子 partial 的 master', async (): Promise<void> => {
    const { entry } = await startSource(true)
    const dir = makeDir()
    const rootPartial = join(dir, PARTIAL_PLAYLIST_NAME)
    const variantPartial = join(dir, 'variant', PARTIAL_PLAYLIST_NAME)

    const rootSnapshots: string[] = []
    const variantSnapshots: string[] = []
    const read = (file: string, into: string[]): void => {
      try {
        const text = readFileSync(file, 'utf8')
        if (into[into.length - 1] !== text) into.push(text)
      } catch {
        // 还没写出来
      }
    }
    const timer = setInterval(() => {
      read(rootPartial, rootSnapshots)
      read(variantPartial, variantSnapshots)
    }, 15)
    try {
      await downloadHlsPackage({
        url: entry,
        dir,
        signal: new AbortController().signal,
        fetchImpl: (url, init) => fetch(url, init),
        concurrency: 1
      })
    } finally {
      clearInterval(timer)
    }

    expect(rootSnapshots.length).toBeGreaterThan(0)
    expect(variantSnapshots.length).toBeGreaterThan(0)
    // 根目录的 partial 是 master：只指向 variant 的 partial，没有分片行
    const root = rootSnapshots[rootSnapshots.length - 1]
    expect(root).toContain('variant/index.partial.m3u8')
    expect(root.split('\n').filter((line) => line.startsWith('seg-'))).toHaveLength(0)
    // 子 partial 是 media：只列连续完成的分片，不带 ENDLIST
    const variant = variantSnapshots[variantSnapshots.length - 1]
    expect(variant).toContain('#EXT-X-START:TIME-OFFSET=0')
    expect(variant).not.toContain('#EXT-X-ENDLIST')

    expect(existsSync(rootPartial)).toBe(false)
    expect(existsSync(variantPartial)).toBe(false)
    expect(readFileSync(join(dir, 'index.m3u8'), 'utf8')).toContain(
      'variant/index.m3u8'
    )
    expect(readFileSync(join(dir, 'variant', 'index.m3u8'), 'utf8')).toContain('#EXT-X-ENDLIST')
  }, 30000)
})
