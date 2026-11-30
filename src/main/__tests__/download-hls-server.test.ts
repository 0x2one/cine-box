import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDownloadHlsServer } from '../download-hls-server'
import type { DownloadRecord } from '../download-store'

/**
 * F-06 边下边看：本机 HLS 服务的行为。
 * 用真实 http 请求打一遍「下载中记录返回 live 地址 / partial 缺失回落 / 404」，
 * 以及原有的 Host 校验与防穿越不能被放宽。
 */

const cleanups: (() => void)[] = []

afterEach((): void => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

const FINAL_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:4',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXTINF:4.000000,',
  'seg-0.ts',
  '#EXT-X-ENDLIST'
].join('\n')

const PARTIAL_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:4',
  '#EXT-X-PLAYLIST-TYPE:EVENT',
  '#EXT-X-START:TIME-OFFSET=0',
  '#EXTINF:4.000000,',
  'seg-0.ts'
].join('\n')

/** 造一个临时缓存包 + 一条 hls 记录（只填服务用到的字段） */
function makeRecord(status: DownloadRecord['status'] = 'downloading'): DownloadRecord {
  const dir = mkdtempSync(join(tmpdir(), 'cinebox-hls-server-'))
  writeFileSync(join(dir, 'index.m3u8'), `${FINAL_PLAYLIST}\n`)
  writeFileSync(join(dir, 'index.partial.m3u8'), `${PARTIAL_PLAYLIST}\n`)
  writeFileSync(join(dir, 'seg-0.ts'), Buffer.from([0x47, 0x11, 0x22, 0x33]))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return {
    id: 'record-1',
    kind: 'hls',
    title: '测试',
    episodeName: '',
    fileName: '测试',
    path: join(dir, 'index.m3u8'),
    packageDir: dir,
    sourceName: '',
    url: 'http://example.com/index.m3u8',
    status,
    progress: 10,
    receivedBytes: 4,
    speed: 0,
    totalBytes: 0,
    error: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '',
    mp4Path: '',
    mp4Size: 0,
    mp4Status: 'idle',
    mp4Progress: 0,
    mp4Error: '',
    mp4Note: '',
    mp4UpdatedAt: ''
  }
}

function startServer(record: DownloadRecord): ReturnType<typeof createDownloadHlsServer> {
  const server = createDownloadHlsServer({
    findRecord: (id) => (id === record.id ? record : null)
  })
  cleanups.push(() => server.dispose())
  return server
}

/** 带自定义 Host 的 GET：Node 的 fetch 会自己写 Host，这里绕过它 */
function getRaw(url: string, host?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: host ? { host } : undefined
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

describe('download-hls-server 边下边看', (): void => {
  it('下载中的记录返回 live 地址，partial 内容原样可取', async (): Promise<void> => {
    const record = makeRecord('downloading')
    const server = startServer(record)

    const live = await server.liveUrlFor(record.id)
    expect(live).toContain('/pkg/record-1/index.partial.m3u8')

    const response = await fetch(live as string)
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(response.headers.get('content-type')).toContain('mpegurl')
    const text = await response.text()
    expect(text).toContain('#EXT-X-START:TIME-OFFSET=0')
    expect(text).not.toContain('#EXT-X-ENDLIST')

    // 分片也照常取
    const segment = await fetch(`http://${new URL(live as string).host}/pkg/record-1/seg-0.ts`)
    expect(segment.status).toBe(200)
    expect(Array.from(new Uint8Array(await segment.arrayBuffer()))).toEqual([
      0x47, 0x11, 0x22, 0x33
    ])

    // 正式 playlist 仍然走 urlFor
    const done = await server.urlFor(record.id)
    expect(done).toContain('/pkg/record-1/index.m3u8')
    expect(await (await fetch(done as string)).text()).toContain('#EXT-X-ENDLIST')
  })

  it('partial 缺失时 live 地址不给，旧地址回落到正式 playlist，再缺就 404', async (): Promise<void> => {
    const record = makeRecord('downloading')
    const server = startServer(record)
    const live = await server.liveUrlFor(record.id)
    expect(live).toBeTruthy()

    unlinkSync(join(record.packageDir, 'index.partial.m3u8'))
    expect(await server.liveUrlFor(record.id)).toBeNull()

    // 已经发出去的地址（播放器正在用）回落成正式 playlist：不 404，hls.js 能自然收尾
    const fallback = await fetch(live as string)
    expect(fallback.status).toBe(200)
    expect(await fallback.text()).toContain('#EXT-X-ENDLIST')

    unlinkSync(record.path)
    expect((await fetch(live as string)).status).toBe(404)
  })

  it('只有 downloading 才给 live 地址', async (): Promise<void> => {
    const record = makeRecord('waiting')
    const server = startServer(record)
    expect(await server.liveUrlFor(record.id)).toBeNull()

    record.status = 'paused'
    expect(await server.liveUrlFor(record.id)).toBeNull()

    record.status = 'done'
    expect(await server.liveUrlFor(record.id)).toBeNull()
    // 已完成的记录照样能拿正式地址
    expect(await server.urlFor(record.id)).toContain('/pkg/record-1/index.m3u8')
  })

  it('仍然只服务登记过的 hls 记录，Host 校验与防穿越不变', async (): Promise<void> => {
    const record = makeRecord('downloading')
    const server = startServer(record)
    const url = await server.liveUrlFor(record.id)
    const origin = `http://${new URL(url as string).host}`

    // Host 不是 127.0.0.1:<port> 一律 403（防 DNS rebinding）
    const wrongHost = await getRaw(url as string, 'evil.example.com')
    expect(wrongHost.status).toBe(403)

    // 没登记的记录 / 路径穿越 / 目录本身都 404
    expect((await fetch(`${origin}/pkg/other/index.partial.m3u8`)).status).toBe(404)
    expect((await fetch(`${origin}/pkg/record-1/%2e%2e%2fevil.txt`)).status).toBe(404)
    expect((await getRaw(`${origin}/pkg/record-1/`)).status).toBe(404)

    // file 记录不归这个服务管
    const fileRecord = { ...record, kind: 'file' as const, packageDir: '' }
    const fileServer = startServer(fileRecord)
    expect(await fileServer.liveUrlFor(record.id)).toBeNull()
  })
})
