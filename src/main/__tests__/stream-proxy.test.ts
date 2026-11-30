import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { request } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createStreamProxy,
  isLocalOrPrivateHost,
  isProxyableTarget,
  parseProxyTarget,
  rewriteStreamPlaylist,
  type StreamProxy
} from '../stream-proxy'

/* ── 目标校验 ── */

describe('代理目标校验', (): void => {
  it('本机 / 内网 / 链路本地地址一律识别为私有', (): void => {
    for (const host of [
      'localhost',
      'player.localhost',
      'nas.local',
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.10',
      '169.254.1.1',
      '0.0.0.0',
      '100.64.0.1',
      '198.18.0.1',
      '224.0.0.1',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1'
    ]) {
      expect(isLocalOrPrivateHost(host), host).toBe(true)
    }
  })

  it('公网域名 / 公网 IP 放行', (): void => {
    for (const host of [
      'cdn.example.com',
      '8.8.8.8',
      '172.32.0.1',
      '192.169.1.1',
      '2606:4700::1'
    ]) {
      expect(isLocalOrPrivateHost(host), host).toBe(false)
    }
  })

  it('parseProxyTarget 只接受长度合理的 http(s) 绝对地址', (): void => {
    expect(parseProxyTarget('https://cdn.example.com/a.m3u8')?.hostname).toBe('cdn.example.com')
    expect(parseProxyTarget('cdn.example.com/a.m3u8')).toBeNull()
    expect(parseProxyTarget('ftp://cdn.example.com/a.m3u8')).toBeNull()
    expect(parseProxyTarget('/relative/a.m3u8')).toBeNull()
    expect(parseProxyTarget(`https://cdn.example.com/${'a'.repeat(9000)}`)).toBeNull()
    expect(parseProxyTarget(123)).toBeNull()
  })

  it('isProxyableTarget 默认拒绝回环地址，allowLoopback 只给测试打开', (): void => {
    const local = new URL('http://127.0.0.1:8080/a.m3u8')
    const remote = new URL('https://cdn.example.com/a.m3u8')
    expect(isProxyableTarget(local)).toBe(false)
    expect(isProxyableTarget(local, { allowLoopback: true })).toBe(true)
    expect(isProxyableTarget(remote)).toBe(true)
  })
})

/* ── 播放列表改写 ── */

const MAP = (target: URL, kind: 'playlist' | 'resource'): string =>
  `${kind === 'playlist' ? '/play' : '/stream'}?u=${encodeURIComponent(target.href)}`

describe('播放列表 URI 改写', (): void => {
  it('master 的变体 / 音轨 / I-FRAME 都改写，相对地址按 base 解析', (): void => {
    const text = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",URI="audio/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="aud"',
      'low/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2400000',
      'https://cdn2.example.com/high/index.m3u8',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100,URI="iframe/index.m3u8"',
      '#EXT-X-ENDLIST'
    ].join('\n')
    const result = rewriteStreamPlaylist(text, {
      base: 'https://cdn.example.com/hls/master.m3u8',
      mapUrl: MAP
    })
    expect(result.text).toContain(
      'URI="/play?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Faudio%2Findex.m3u8"'
    )
    expect(result.text).toContain('/play?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Flow%2Findex.m3u8')
    expect(result.text).toContain('/play?u=https%3A%2F%2Fcdn2.example.com%2Fhigh%2Findex.m3u8')
    expect(result.text).toContain(
      'URI="/play?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fiframe%2Findex.m3u8"'
    )
    expect(result.targets.map((item) => item.kind)).toEqual([
      'playlist',
      'playlist',
      'playlist',
      'playlist'
    ])
  })

  it('media 的分片 / AES 密钥 / EXT-X-MAP 都改写；跨域分片按绝对地址处理', (): void => {
    const text = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k1.bin",IV=0x00000000000000000000000000000001',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:2,',
      'seg-0.ts',
      '#EXTINF:2,',
      'https://cdn2.example.com/seg-1.ts',
      '#EXT-X-ENDLIST'
    ].join('\n')
    const result = rewriteStreamPlaylist(text, {
      base: 'https://cdn.example.com/hls/media/index.m3u8',
      mapUrl: MAP
    })
    expect(result.text).toContain(
      '#EXT-X-KEY:METHOD=AES-128,URI="/stream?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fkeys%2Fk1.bin"'
    )
    expect(result.text).toContain(
      '#EXT-X-MAP:URI="/stream?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fmedia%2Finit.mp4"'
    )
    expect(result.text).toContain(
      '/stream?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fmedia%2Fseg-0.ts'
    )
    expect(result.text).toContain('/stream?u=https%3A%2F%2Fcdn2.example.com%2Fseg-1.ts')
    expect(result.targets.map((item) => item.kind)).toEqual([
      'resource',
      'resource',
      'resource',
      'resource'
    ])
  })

  it('不认识的 URI / data: 地址保持原样，不登记成代理目标', (): void => {
    const text = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1',
      'variant.m3u8'
    ].join('\n')
    const result = rewriteStreamPlaylist(text, {
      base: 'https://cdn.example.com/a/master.m3u8',
      mapUrl: MAP
    })
    expect(result.text).toContain('URI="data:text/plain;base64,AAAA"')
    expect(result.targets).toHaveLength(1)
  })

  it('一行里多个 URI 全部改写', (): void => {
    const line =
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",URI="sub/a.m3u8",NAME="中",URI="sub/b.m3u8"'
    const result = rewriteStreamPlaylist(`#EXTM3U\n${line}\n`, {
      base: 'https://cdn.example.com/x/master.m3u8',
      mapUrl: MAP
    })
    expect(result.targets).toHaveLength(2)
    expect(result.text).not.toContain('URI="sub/a.m3u8"')
    expect(result.text).not.toContain('URI="sub/b.m3u8"')
  })
})

/* ── 本机服务：Host 校验 / token / Range ── */

const cleanups: (() => void)[] = []

afterEach(async (): Promise<void> => {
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
      if (req.headers.range === 'bytes=1-2') {
        res.writeHead(206, {
          'Content-Type': 'video/mp2t',
          'Content-Length': '2',
          'Content-Range': 'bytes 1-2/4',
          'Accept-Ranges': 'bytes'
        })
        res.end(Buffer.from([0x11, 0x22]))
        return
      }
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': '4' })
      res.end(Buffer.from([0x47, 0x11, 0x22, 0x33]))
      return
    }
    if (req.url === '/key.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '16' })
      res.end(Buffer.alloc(16, 7))
      return
    }
    if (req.url === '/master-sub.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
      res.end(
        [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="中文",DEFAULT=YES,AUTOSELECT=YES,URI="subs.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=800000,SUBTITLES="subs"',
          'media.m3u8'
        ].join('\n')
      )
      return
    }
    if (req.url === '/subs.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
      res.end(['#EXTM3U', '#EXTINF:2,', 'sub-0.vtt', '#EXT-X-ENDLIST'].join('\n'))
      return
    }
    if (req.url === '/sub-0.vtt') {
      res.writeHead(200, { 'Content-Type': 'text/vtt' })
      res.end('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n测试字幕\n')
      return
    }
    if (req.url === '/slow.m3u8') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
        res.end('#EXTM3U\n#EXT-X-ENDLIST\n')
      }, 300)
      return
    }
    if (req.url === '/big.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
      res.end(`#EXTM3U\n# ${'x'.repeat(2048)}\n`)
      return
    }
    if (req.url === '/big.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': '1024' })
      res.end(Buffer.alloc(1024, 1))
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

function rawGet(
  url: string,
  headers: Record<string, string>
): Promise<{ status: number; body: string }> {
  const parsed = new URL(url)
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        headers
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      }
    )
    req.on('error', reject)
    req.end()
  })
}

describe('本机流代理服务', (): void => {
  async function setup(): Promise<{ proxy: StreamProxy; fixturePort: number; entry: string }> {
    const fixturePort = await startFixture()
    const proxy = createStreamProxy({
      fetch: (input, init) => fetch(input, init),
      allowLoopback: true,
      token: 'test-token'
    })
    cleanups.push(() => proxy.dispose())
    const entry = await proxy.urlFor(`http://127.0.0.1:${fixturePort}/media.m3u8`)
    expect(entry).toBeTruthy()
    return { proxy, fixturePort, entry: entry ?? '' }
  }

  it('入口只给 http(s)，本机地址默认拒绝', async (): Promise<void> => {
    const proxy = createStreamProxy({ fetch: (input, init) => fetch(input, init) })
    cleanups.push(() => proxy.dispose())
    expect(await proxy.urlFor('ftp://cdn.example.com/a.m3u8')).toBeNull()
    expect(await proxy.urlFor('http://127.0.0.1:9/a.m3u8')).toBeNull()
    expect(proxy.canProxy('http://127.0.0.1:9/a.m3u8')).toBe(false)
    expect(proxy.canProxy('https://cdn.example.com/a.m3u8')).toBe(true)
    expect(proxy.port()).toBe(0)
  })

  it('播放列表与分片经过代理，并补 CORS 头', async (): Promise<void> => {
    const { entry } = await setup()
    const playlist = await fetch(entry)
    expect(playlist.status).toBe(200)
    expect(playlist.headers.get('access-control-allow-origin')).toBe('*')
    const text = await playlist.text()
    expect(text).toContain('#EXT-X-KEY:')
    const segmentUrl = text
      .split('\n')
      .find((line) => /^http:\/\/127\.0\.0\.1:\d+\/s\/test-token\/stream\?u=/.test(line))
    const keyUrl = /URI="([^"]+)"/.exec(text)?.[1]
    expect(segmentUrl).toBeTruthy()
    expect(keyUrl).toBeTruthy()
    const segment = await fetch(segmentUrl ?? '')
    expect(segment.status).toBe(200)
    expect(segment.headers.get('access-control-allow-origin')).toBe('*')
    expect(Array.from(new Uint8Array(await segment.arrayBuffer()))).toEqual([
      0x47, 0x11, 0x22, 0x33
    ])
    // Range 原样转给上游，206 的 Content-Range 也原样带回
    const ranged = await fetch(segmentUrl ?? '', { headers: { Range: 'bytes=1-2' } })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get('content-range')).toBe('bytes 1-2/4')
    expect(Array.from(new Uint8Array(await ranged.arrayBuffer()))).toEqual([0x11, 0x22])
    const key = await fetch(keyUrl ?? '')
    expect(key.status).toBe(200)
    expect((await key.arrayBuffer()).byteLength).toBe(16)
  })

  it('字幕播放列表与 VTT 分片同样经过代理（EXT-X-MEDIA / 字幕分片）', async (): Promise<void> => {
    const { entry } = await setup()
    const proxyBase = new URL(entry).origin
    const master = await fetch(entry.replace('media.m3u8', 'master-sub.m3u8'))
    expect(master.status).toBe(200)
    const masterText = await master.text()
    const subtitleUrl = /URI="([^"]+)"/.exec(masterText)?.[1]
    expect(subtitleUrl).toContain('/play.m3u8?u=')
    const subtitlePlaylist = await fetch(subtitleUrl ?? '')
    expect(subtitlePlaylist.status).toBe(200)
    const subtitleText = await subtitlePlaylist.text()
    const segmentPath = subtitleText.split('\n').find((line) => line.includes('/stream?u='))
    expect(segmentPath).toBeTruthy()
    const vtt = await fetch(segmentPath ?? '')
    expect(vtt.status).toBe(200)
    expect(vtt.headers.get('access-control-allow-origin')).toBe('*')
    expect(await vtt.text()).toContain('WEBVTT')
    expect(proxyBase).toContain('127.0.0.1')
  })

  it('Host 不对 / token 不对都拒绝', async (): Promise<void> => {
    const { entry } = await setup()
    const wrongHost = await rawGet(entry, { Host: 'evil.example.com' })
    expect(wrongHost.status).toBe(403)
    expect(wrongHost.body).toContain('FORBIDDEN_HOST')
    const wrongToken = entry.replace('test-token', 'guessed')
    const denied = await fetch(wrongToken)
    expect(denied.status).toBe(404)
  })

  it('私网目标即使被塞进 ?u= 也会被拒绝', async (): Promise<void> => {
    const fixturePort = await startFixture()
    const proxy = createStreamProxy({ fetch: (input, init) => fetch(input, init), token: 't' })
    cleanups.push(() => proxy.dispose())
    // 用一个公网地址把服务启动起来，再请求一个私网目标
    const entry = await proxy.urlFor('https://cdn.example.com/a.m3u8')
    expect(entry).toBeTruthy()
    const origin = new URL(entry ?? 'http://127.0.0.1').origin
    const target = encodeURIComponent(`http://127.0.0.1:${fixturePort}/media.m3u8`)
    const denied = await fetch(`${origin}/s/t/stream?u=${target}`)
    expect(denied.status).toBe(403)
    expect(await proxy.urlFor(`http://127.0.0.1:${fixturePort}/media.m3u8`)).toBeNull()
  })

  it('上游超时 / 播放列表过大 / 分片过大都返回明确错误', async (): Promise<void> => {
    const fixturePort = await startFixture()
    const proxy = createStreamProxy({
      fetch: (input, init) => fetch(input, init),
      allowLoopback: true,
      token: 'limits',
      timeoutMs: 50,
      maxPlaylistBytes: 64,
      maxStreamBytes: 128
    })
    cleanups.push(() => proxy.dispose())
    const origin = (target: string): Promise<string> =>
      proxy.urlFor(target).then((entry) => new URL(entry ?? 'http://127.0.0.1').origin)
    const base = `http://127.0.0.1:${fixturePort}`

    const slow = await fetch(
      `${await origin(`${base}/slow.m3u8`)}/s/limits/play.m3u8?u=${encodeURIComponent(`${base}/slow.m3u8`)}`
    )
    expect(slow.status).toBe(502)
    expect(await slow.text()).toContain('UPSTREAM_FAILED')

    const bigPlaylist = await fetch(
      `${await origin(`${base}/big.m3u8`)}/s/limits/play.m3u8?u=${encodeURIComponent(`${base}/big.m3u8`)}`
    )
    expect(bigPlaylist.status).toBe(502)
    expect(await bigPlaylist.text()).toContain('PLAYLIST_TOO_LARGE')

    const bigSegment = await fetch(
      `${await origin(`${base}/big.ts`)}/s/limits/stream?u=${encodeURIComponent(`${base}/big.ts`)}`
    )
    expect(bigSegment.status).toBe(413)
    expect(await bigSegment.text()).toContain('STREAM_TOO_LARGE')
  })

  it('dispose 之后端口立即关闭', async (): Promise<void> => {
    const fixturePort = await startFixture()
    const proxy = createStreamProxy({
      fetch: (input, init) => fetch(input, init),
      allowLoopback: true,
      token: 'dispose'
    })
    const entry = await proxy.urlFor(`http://127.0.0.1:${fixturePort}/media.m3u8`)
    expect(entry).toBeTruthy()
    proxy.dispose()
    await expect(fetch(entry ?? '')).rejects.toThrow()
  })
})
