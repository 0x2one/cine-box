import { describe, expect, it } from 'vitest'
import {
  PARTIAL_PLAYLIST_NAME,
  buildPartialMasterPlaylist,
  buildPartialMediaPlaylist,
  contiguousSegmentPrefix,
  nextPartialFlush,
  toPartialUri
} from '../hls-playlist'

/**
 * F-06 边下边看：partial playlist 的纯逻辑。
 * 真实播放行为（播到末尾等待新分片）由 tmp/spike 里的 Electron + hls.js 实测覆盖，
 * 这里只钉住「写出来的清单长什么样」。
 */

/** 典型 AES-128 + fMP4 的 media playlist，改写后（本地文件名）的样子 */
const MEDIA_LINES = [
  '#EXTM3U',
  '#EXT-X-VERSION:7',
  '#EXT-X-TARGETDURATION:4',
  '#EXT-X-MEDIA-SEQUENCE:0',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXT-X-KEY:METHOD=AES-128,URI="key-000001.bin"',
  '#EXT-X-MAP:URI="init-000001.mp4"',
  '#EXTINF:4.000000,',
  'seg-000001.ts',
  '#EXTINF:4.000000,',
  'seg-000002.ts',
  '#EXT-X-DISCONTINUITY',
  '#EXTINF:4.000000,',
  'seg-000003.ts',
  '#EXT-X-ENDLIST'
]

describe('buildPartialMediaPlaylist', (): void => {
  it('只列从第 0 个开始连续完成的分片，不带 ENDLIST', (): void => {
    const lines = buildPartialMediaPlaylist({ lines: MEDIA_LINES, completed: 2 })
    expect(lines).toEqual([
      '#EXTM3U',
      // START 是整条清单的属性，紧跟 #EXTM3U：hls.js 对没有 ENDLIST 的清单默认从
      // 「直播边缘」起播，这一行让它从第 0 个分片开始（spike 实测）
      '#EXT-X-START:TIME-OFFSET=0',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-MEDIA-SEQUENCE:0',
      // partial 是只增不减的事件型清单，源里的 VOD 要改掉
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      '#EXT-X-KEY:METHOD=AES-128,URI="key-000001.bin"',
      '#EXT-X-MAP:URI="init-000001.mp4"',
      '#EXTINF:4.000000,',
      'seg-000001.ts',
      '#EXTINF:4.000000,',
      'seg-000002.ts'
    ])
    expect(lines.some((line) => line.startsWith('#EXT-X-ENDLIST'))).toBe(false)
    // 后缀里才出现的 DISCONTINUITY 不能提前挂在清单末尾
    expect(lines).not.toContain('#EXT-X-DISCONTINUITY')
  })

  it('只完成不连续的分片时只吐连续前缀', (): void => {
    // 0、1、3 下完了，2 还在下：只能列 0、1
    expect(contiguousSegmentPrefix([0, 1, 3])).toBe(2)
    expect(contiguousSegmentPrefix([1, 2])).toBe(0)
    expect(contiguousSegmentPrefix([])).toBe(0)
    expect(contiguousSegmentPrefix([2, 0, 1])).toBe(3)

    const lines = buildPartialMediaPlaylist({
      lines: MEDIA_LINES,
      completed: contiguousSegmentPrefix([0, 1, 3])
    })
    expect(lines.filter((line) => line.startsWith('seg-'))).toEqual([
      'seg-000001.ts',
      'seg-000002.ts'
    ])
  })

  it('空完成列表返回空清单（不写只有 header 的 partial）', (): void => {
    expect(buildPartialMediaPlaylist({ lines: MEDIA_LINES, completed: 0 })).toEqual([])
    expect(buildPartialMediaPlaylist({ lines: MEDIA_LINES, completed: -3 })).toEqual([])
  })

  it('全部完成时等同于去掉 ENDLIST 的正式清单（不再追加 START）', (): void => {
    const lines = buildPartialMediaPlaylist({ lines: MEDIA_LINES, completed: 3 })
    expect(lines.filter((line) => line.startsWith('seg-'))).toEqual([
      'seg-000001.ts',
      'seg-000002.ts',
      'seg-000003.ts'
    ])
    expect(lines).toContain('#EXT-X-DISCONTINUITY')
    expect(lines).not.toContain('#EXT-X-ENDLIST')
    // START 只插一次，位置在第一条分片之前
    expect(lines.filter((line) => line === '#EXT-X-START:TIME-OFFSET=0')).toHaveLength(1)
    expect(lines.indexOf('#EXT-X-START:TIME-OFFSET=0')).toBeLessThan(
      lines.indexOf('#EXTINF:4.000000,')
    )
  })

  it('节流只决定什么时候写，不影响写出来的内容', (): void => {
    // 同一个 completed 无论调多少次、隔多久调，内容都一样
    const first = buildPartialMediaPlaylist({ lines: MEDIA_LINES, completed: 2 })
    const later = buildPartialMediaPlaylist({ lines: MEDIA_LINES, completed: 2 })
    expect(later).toEqual(first)

    // 250ms 内再完成一个分片：这次不写，下一次写的时间是上次 + 250ms
    const plan = nextPartialFlush(1000, 1000)
    expect(plan).toEqual({ write: false, at: 1250 })
    // 到点之后立刻写
    expect(nextPartialFlush(1250, 1000)).toEqual({ write: true, at: 1250 })
    // 第一次写不会被节流卡住（lastWriteAt 还是 0）
    expect(nextPartialFlush(5_000, 0)).toEqual({ write: true, at: 5_000 })
  })
})

describe('buildPartialMasterPlaylist', (): void => {
  it('子 playlist 换成本目录的 partial，去掉源的 START', (): void => {
    const lines = buildPartialMasterPlaylist([
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-START:TIME-OFFSET=-12.0',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",URI="audio-1/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,AUDIO="aud"',
      'variant/index.m3u8'
    ])
    expect(lines).toEqual([
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",URI="audio-1/index.partial.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,AUDIO="aud"',
      'variant/index.partial.m3u8'
    ])
  })

  it('toPartialUri 只动 playlist 文件名', (): void => {
    expect(toPartialUri('variant/index.m3u8')).toBe(`variant/${PARTIAL_PLAYLIST_NAME}`)
    expect(toPartialUri('index.m3u8')).toBe(PARTIAL_PLAYLIST_NAME)
    expect(toPartialUri('variant/index.m3u8?v=1')).toBe('variant/index.m3u8?v=1')
    expect(toPartialUri('seg-000001.ts')).toBe('seg-000001.ts')
  })
})
