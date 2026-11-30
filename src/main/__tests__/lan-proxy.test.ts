import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createMediaProxy } from '../lan/lan-proxy'

/**
 * lan-proxy 回归：E-06 把拉流 / 改写 / Range 抽到 stream-proxy 之后，
 * 局域网网页端的 `/api/play.m3u8` + `/api/stream` 行为必须保持原样。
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

function startFixture(): Promise<number> {
  const server = createServer((req, res) => {
    if (req.url === '/media.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
      res.end(
        [
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:2',
          '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
          '#EXTINF:2,',
          'seg-0.ts',
          '#EXT-X-ENDLIST'
        ].join('\n')
      )
      return
    }
    if (req.url === '/seg-0.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': '4' })
      res.end(Buffer.from([0x47, 0x11, 0x22, 0x33]))
      return
    }
    if (req.url === '/key.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '16' })
      res.end(Buffer.alloc(16, 7))
      return
    }
    res.writeHead(404)
    res.end()
  })
  cleanups.push(() => {
    server.close()
    server.closeAllConnections?.()
  })
  return listen(server)
}

describe('lan-proxy 继续走同一套流代理', (): void => {
  it('播放列表改写成本地 /api 路径，分片可以按 Range 取到', async (): Promise<void> => {
    const fixturePort = await startFixture()
    const fixtureOrigin = `http://127.0.0.1:${fixturePort}`
    const proxy = createMediaProxy((input, init) => fetch(input, init))
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const target = new URL(url.searchParams.get('u') ?? 'http://127.0.0.1/')
      if (url.pathname === '/api/play.m3u8') void proxy.handlePlaylist(req, res, target)
      else if (url.pathname === '/api/stream') void proxy.handleStream(req, res, target)
      else {
        res.writeHead(404)
        res.end()
      }
    })
    cleanups.push(() => {
      server.close()
      server.closeAllConnections?.()
    })
    const proxyPort = await listen(server)
    proxy.allowUrls([`${fixtureOrigin}/media.m3u8`])

    const entry = `http://127.0.0.1:${proxyPort}/api/play.m3u8?u=${encodeURIComponent(
      `${fixtureOrigin}/media.m3u8`
    )}`
    const playlist = await fetch(entry)
    expect(playlist.status).toBe(200)
    expect(playlist.headers.get('access-control-allow-origin')).toBe('*')
    const text = await playlist.text()
    expect(text).toContain('#EXT-X-KEY:METHOD=AES-128,URI="/api/stream?u=')
    const segmentPath = text.split('\n').find((line) => line.startsWith('/api/stream?u='))
    expect(segmentPath).toBeTruthy()

    const segment = await fetch(`http://127.0.0.1:${proxyPort}${segmentPath}`)
    expect(segment.status).toBe(200)
    expect(segment.headers.get('access-control-allow-origin')).toBe('*')
    expect(Array.from(new Uint8Array(await segment.arrayBuffer()))).toEqual([
      0x47, 0x11, 0x22, 0x33
    ])

    // 没登记过的来源域仍然被拒绝（白名单没有因为重构而放宽）
    const denied = await fetch(
      `http://127.0.0.1:${proxyPort}/api/play.m3u8?u=${encodeURIComponent(
        'https://evil.example.com/a.m3u8'
      )}`
    )
    expect(denied.status).toBe(403)
    expect(await denied.text()).toContain('FORBIDDEN')
  })

  it('封面代理仍拒绝本机 / 内网地址', async (): Promise<void> => {
    const fixturePort = await startFixture()
    const proxy = createMediaProxy((input, init) => fetch(input, init))
    proxy.allowImages({ pic: `http://127.0.0.1:${fixturePort}/key.bin` })
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const target = new URL(url.searchParams.get('u') ?? 'http://127.0.0.1/')
      void proxy.handleImage(req, res, target)
    })
    cleanups.push(() => {
      server.close()
      server.closeAllConnections?.()
    })
    const port = await listen(server)
    const denied = await fetch(
      `http://127.0.0.1:${port}/api/image?u=${encodeURIComponent(
        `http://127.0.0.1:${fixturePort}/key.bin`
      )}`
    )
    expect(denied.status).toBe(403)
    expect(await denied.text()).toContain('PRIVATE_HOST')
  })
})
