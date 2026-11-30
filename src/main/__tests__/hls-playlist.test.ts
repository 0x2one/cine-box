import { describe, expect, it } from 'vitest'
import {
  HlsDownloadError,
  isMasterPlaylist,
  joinRel,
  parseAttributes,
  parseByteRange,
  parseVariants,
  pickVariant,
  relativeFrom,
  resolveUrl,
  rewriteMasterPlaylist,
  rewriteMediaPlaylist
} from '../hls-playlist'

const BASE = 'https://cdn.example.com/hls/media/index.m3u8'

function mediaPlaylist(): string[] {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:10',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="100@0"',
    '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k1.bin"',
    '#EXTINF:10,',
    '#EXT-X-BYTERANGE:500@100',
    'seg-1.ts',
    '#EXTINF:10,',
    '#EXT-X-BYTERANGE:300',
    'seg-1.ts',
    '#EXTINF:10,',
    'sub/seg 2.m4s',
    '#EXT-X-ENDLIST'
  ]
}

describe('playlist 基础解析', (): void => {
  it('parseAttributes 支持带引号的逗号与裸值', (): void => {
    expect(parseAttributes('METHOD=AES-128,URI="key.bin",IV=0x1')).toEqual({
      METHOD: 'AES-128',
      URI: 'key.bin',
      IV: '0x1'
    })
    expect(parseAttributes('NAME="a,b",TYPE=AUDIO')).toEqual({
      NAME: 'a,b',
      TYPE: 'AUDIO'
    })
  })

  it('isMasterPlaylist / parseVariants 按 STREAM-INF 识别码率', (): void => {
    expect(isMasterPlaylist(['#EXTM3U', '#EXTINF:4,', 'a.ts'])).toBe(false)
    const lines = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000',
      'low/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000',
      'high/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=100'
    ]
    expect(isMasterPlaylist(lines)).toBe(true)
    const variants = parseVariants(lines)
    expect(variants).toHaveLength(2)
    expect(variants.map((item) => item.uri)).toEqual(['low/index.m3u8', 'high/index.m3u8'])
    // 末尾没有地址的 STREAM-INF 直接忽略
    expect(parseVariants(['#EXT-X-STREAM-INF:BANDWIDTH=100'])).toEqual([])
  })

  it('pickVariant 取码率最高的那个，没有变体时返回 null', (): void => {
    const variants = parseVariants([
      '#EXT-X-STREAM-INF:BANDWIDTH=800000',
      'low.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000',
      'high.m3u8'
    ])
    expect(pickVariant(variants)?.uri).toBe('high.m3u8')
    expect(pickVariant([])).toBeNull()
  })

  it('parseByteRange 解析长度与可选偏移', (): void => {
    expect(parseByteRange('500@100')).toEqual({ length: 500, offset: 100 })
    expect(parseByteRange('300')).toEqual({ length: 300, offset: undefined })
    expect(parseByteRange(' 10@bad ')).toEqual({ length: 10, offset: undefined })
    expect(parseByteRange('0')).toBeNull()
    expect(parseByteRange('abc')).toBeNull()
  })
})

describe('包内相对路径', (): void => {
  it('joinRel 只在有目录时补斜杠', (): void => {
    expect(joinRel('', 'seg.ts')).toBe('seg.ts')
    expect(joinRel('variant', 'seg.ts')).toBe('variant/seg.ts')
  })

  it('relativeFrom 只去掉公共前缀，跨目录时退回包根路径', (): void => {
    expect(relativeFrom('', 'variant/index.m3u8')).toBe('variant/index.m3u8')
    expect(relativeFrom('sub', 'sub/variant/index.m3u8')).toBe('variant/index.m3u8')
    expect(relativeFrom('a/b', 'a/c/index.m3u8')).toBe('a/c/index.m3u8')
    expect(relativeFrom('a', 'b/index.m3u8')).toBe('b/index.m3u8')
  })

  it('resolveUrl 解析相对 / 绝对地址，非法地址抛 PLAYLIST', (): void => {
    expect(resolveUrl(BASE, '../keys/k1.bin')).toBe('https://cdn.example.com/hls/keys/k1.bin')
    expect(resolveUrl(BASE, '//other.example.com/a.ts')).toBe('https://other.example.com/a.ts')
    try {
      resolveUrl('not-a-url', 'a.ts')
      throw new Error('应当抛错')
    } catch (error) {
      expect(error).toBeInstanceOf(HlsDownloadError)
      expect((error as HlsDownloadError).code).toBe('PLAYLIST')
    }
  })
})

describe('rewriteMediaPlaylist', (): void => {
  it('分片 / 密钥 / init 换成本地文件名，BYTERANGE 拆成 range', async (): Promise<void> => {
    const calls: string[] = []
    const result = await rewriteMediaPlaylist({
      lines: mediaPlaylist(),
      baseUrl: BASE,
      dirRel: '',
      byteRangeEnds: new Map<string, number>(),
      localizeAux: async (kind: 'key' | 'init', url: string): Promise<string> => {
        calls.push(`${kind} ${url}`)
        return kind === 'key' ? 'key-000001.bin' : 'init-000001.mp4'
      }
    })

    expect(calls).toEqual([
      'init https://cdn.example.com/hls/media/init.mp4',
      'key https://cdn.example.com/hls/keys/k1.bin'
    ])
    expect(result.endList).toBe(true)
    expect(result.lines).toEqual([
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:10',
      '#EXT-X-MAP:URI="init-000001.mp4"',
      '#EXT-X-KEY:METHOD=AES-128,URI="key-000001.bin"',
      '#EXTINF:10,',
      'seg-000001.ts',
      '#EXTINF:10,',
      'seg-000002.ts',
      '#EXTINF:10,',
      'seg-000003.m4s',
      '#EXT-X-ENDLIST'
    ])
    expect(result.segments).toHaveLength(3)
    expect(result.segments[0]).toMatchObject({
      url: 'https://cdn.example.com/hls/media/seg-1.ts',
      rel: 'seg-000001.ts',
      range: '100-599',
      byteRange: { start: 100, length: 500 }
    })
    // 同一个资源只写长度不带偏移：接着上一段继续
    expect(result.segments[1].range).toBe('600-899')
    expect(result.segments[2]).toMatchObject({
      url: 'https://cdn.example.com/hls/media/sub/seg%202.m4s',
      rel: 'seg-000003.m4s'
    })
  })

  it('子目录里的 playlist 分片写到自己的目录下', async (): Promise<void> => {
    const result = await rewriteMediaPlaylist({
      lines: ['#EXTM3U', '#EXTINF:4,', 'a.ts', '#EXT-X-ENDLIST'],
      baseUrl: 'https://cdn.example.com/v/index.m3u8',
      dirRel: 'variant',
      byteRangeEnds: new Map<string, number>(),
      localizeAux: async (): Promise<string> => 'unused.bin'
    })
    expect(result.segments[0].rel).toBe('variant/seg-000001.ts')
    expect(result.lines).toContain('seg-000001.ts')
  })

  it('METHOD=NONE 原样保留，不下载密钥', async (): Promise<void> => {
    const calls: string[] = []
    const result = await rewriteMediaPlaylist({
      lines: ['#EXTM3U', '#EXT-X-KEY:METHOD=NONE', '#EXTINF:4,', 'a.ts', '#EXT-X-ENDLIST'],
      baseUrl: BASE,
      dirRel: '',
      byteRangeEnds: new Map<string, number>(),
      localizeAux: async (kind: string, url: string): Promise<string> => {
        calls.push(`${kind} ${url}`)
        return 'unused.bin'
      }
    })
    expect(result.lines).toContain('#EXT-X-KEY:METHOD=NONE')
    expect(calls).toEqual([])
  })

  it('直播（没有 ENDLIST）返回 endList=false，空播放列表没有分片', async (): Promise<void> => {
    const live = await rewriteMediaPlaylist({
      lines: ['#EXTM3U', '#EXTINF:4,', 'a.ts'],
      baseUrl: BASE,
      dirRel: '',
      byteRangeEnds: new Map<string, number>(),
      localizeAux: async (): Promise<string> => 'unused.bin'
    })
    expect(live.endList).toBe(false)
    expect(live.segments).toHaveLength(1)

    const empty = await rewriteMediaPlaylist({
      lines: ['#EXTM3U', '#EXT-X-ENDLIST'],
      baseUrl: BASE,
      dirRel: '',
      byteRangeEnds: new Map<string, number>(),
      localizeAux: async (): Promise<string> => 'unused.bin'
    })
    expect(empty.segments).toEqual([])
  })

  it('不支持的加密方式 / 缺 URI / 分片地址非法都抛错', async (): Promise<void> => {
    const base = {
      baseUrl: BASE,
      dirRel: '',
      byteRangeEnds: new Map<string, number>()
    }
    await expect(
      rewriteMediaPlaylist({
        ...base,
        lines: ['#EXTM3U', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k.bin"'],
        localizeAux: async (): Promise<string> => 'k.bin'
      })
    ).rejects.toMatchObject({ code: 'ENCRYPTED' })

    await expect(
      rewriteMediaPlaylist({
        ...base,
        lines: ['#EXTM3U', '#EXT-X-MAP:BYTERANGE="10@0"'],
        localizeAux: async (): Promise<string> => 'init.mp4'
      })
    ).rejects.toMatchObject({ code: 'PLAYLIST' })

    await expect(
      rewriteMediaPlaylist({
        ...base,
        lines: ['#EXTM3U', '#EXTINF:4,', 'http://[bad', '#EXT-X-ENDLIST'],
        localizeAux: async (): Promise<string> => 'unused.bin'
      })
    ).rejects.toMatchObject({ code: 'PLAYLIST' })
  })
})

describe('rewriteMasterPlaylist', (): void => {
  const masterLines = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",URI="audio/zh.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000',
    'low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000',
    'high/index.m3u8',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframe.m3u8"',
    '#EXT-X-ENDLIST'
  ]

  it('只保留最高码率变体，去掉其它变体与 I-FRAME', (): void => {
    const variants = parseVariants(masterLines)
    const chosen = pickVariant(variants)
    if (!chosen) throw new Error('fixture 应当有码率变体')
    const out = rewriteMasterPlaylist({
      lines: masterLines,
      variants,
      chosen,
      variantRel: 'variant/index.m3u8',
      dirRel: '',
      renditionRewrites: new Map([
        [1, '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",URI="audio/index.m3u8"']
      ])
    })
    expect(out).toEqual([
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",URI="audio/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000',
      'variant/index.m3u8',
      '#EXT-X-ENDLIST'
    ])
  })

  it('子目录里的 master 用相对路径引用自己的变体', (): void => {
    const variants = parseVariants(masterLines)
    const chosen = pickVariant(variants)
    if (!chosen) throw new Error('fixture 应当有码率变体')
    const out = rewriteMasterPlaylist({
      lines: masterLines,
      variants,
      chosen,
      variantRel: 'sub/variant/index.m3u8',
      dirRel: 'sub',
      renditionRewrites: new Map()
    })
    expect(out).toContain('variant/index.m3u8')
    expect(out.some((line) => line.includes('low/index.m3u8'))).toBe(false)
  })
})
