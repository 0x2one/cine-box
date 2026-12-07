import { describe, expect, it } from 'vitest'
import { resolveDownloadDetailTarget, type DownloadPlayRecord } from '../download-play-detail'

/** 一条「能走详情页」的缓存记录：测试只改需要变的字段 */
function record(patch: Partial<DownloadPlayRecord> = {}): DownloadPlayRecord {
  return {
    kind: 'hls',
    videoId: 1201,
    sourceId: 55,
    lineIndex: 1,
    episodeIndex: 3,
    ...patch
  }
}

describe('resolveDownloadDetailTarget', (): void => {
  it('设置打开、缓存包定位完整、视频还在库里：返回详情页起播位置', (): void => {
    expect(
      resolveDownloadDetailTarget({
        record: record(),
        enabled: true,
        live: false,
        videoAvailable: true
      })
    ).toEqual({ videoId: 1201, sourceId: 55, lineIndex: 1, episodeIndex: 3 })
  })

  it('默认关闭：按原来的最小播放页处理', (): void => {
    expect(
      resolveDownloadDetailTarget({
        record: record(),
        enabled: false,
        live: false,
        videoAvailable: true
      })
    ).toBeNull()
  })

  it('边下边看：只播本机 partial 清单，不进详情页', (): void => {
    expect(
      resolveDownloadDetailTarget({
        record: record(),
        enabled: true,
        live: true,
        videoAvailable: true
      })
    ).toBeNull()
  })

  it('老的单文件记录没有线路信息：留在最小播放页', (): void => {
    expect(
      resolveDownloadDetailTarget({
        record: record({ kind: 'file' }),
        enabled: true,
        live: false,
        videoAvailable: true
      })
    ).toBeNull()
  })

  it('视频已被清出缓存库：退回最小播放页，下载的文件照样能看', (): void => {
    expect(
      resolveDownloadDetailTarget({
        record: record(),
        enabled: true,
        live: false,
        videoAvailable: false
      })
    ).toBeNull()
  })

  it.each([
    ['缺 videoId', { videoId: undefined }],
    ['缺 sourceId', { sourceId: undefined }],
    ['缺 lineIndex', { lineIndex: undefined }],
    ['缺 episodeIndex', { episodeIndex: undefined }],
    ['videoId 为 0', { videoId: 0 }],
    ['videoId 不是整数', { videoId: 1.5 }],
    ['sourceId 为负', { sourceId: -1 }],
    ['lineIndex 为负', { lineIndex: -1 }],
    ['episodeIndex 不是数字', { episodeIndex: Number.NaN }]
  ] as [string, Partial<DownloadPlayRecord>][])('定位不完整（%s）：留最小播放页', (_, patch) => {
    expect(
      resolveDownloadDetailTarget({
        record: record(patch),
        enabled: true,
        live: false,
        videoAvailable: true
      })
    ).toBeNull()
  })

  it('第 0 条线路、第 0 集是合法下标，不该被当成缺失', (): void => {
    expect(
      resolveDownloadDetailTarget({
        record: record({ lineIndex: 0, episodeIndex: 0 }),
        enabled: true,
        live: false,
        videoAvailable: true
      })
    ).toEqual({ videoId: 1201, sourceId: 55, lineIndex: 0, episodeIndex: 0 })
  })
})
