import { describe, expect, it, vi } from 'vitest'
import {
  cleanupCandidateOf,
  createDownloadCleanup,
  planDownloadCleanup,
  type DownloadCleanupCandidate,
  type DownloadCleanupSettings
} from '../download-cleanup'
import type { DownloadRecordView, DownloadStore } from '../download-store'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-11-30T12:00:00.000Z')

function record(
  id: string,
  daysAgo: number,
  extra: Partial<DownloadCleanupCandidate> = {}
): DownloadCleanupCandidate {
  const at = new Date(NOW - daysAgo * DAY).toISOString()
  return {
    id,
    status: 'done',
    createdAt: at,
    completedAt: at,
    size: 100,
    mp4Size: 0,
    ...extra
  }
}

function view(extra: Partial<DownloadRecordView> = {}): DownloadRecordView {
  return {
    id: 'x',
    kind: 'hls',
    title: '片名',
    episodeName: '',
    fileName: '片名 第01集',
    path: 'C:\\downloads\\a\\index.m3u8',
    packageDir: 'C:\\downloads\\a',
    sourceName: '',
    url: '',
    status: 'done',
    progress: 100,
    receivedBytes: 0,
    speed: 0,
    totalBytes: 0,
    error: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:00.000Z',
    mp4Path: '',
    mp4Size: 0,
    mp4Status: 'idle',
    mp4Progress: 0,
    mp4Error: '',
    mp4Note: '',
    mp4UpdatedAt: '',
    exists: true,
    size: 100,
    mp4Exists: false,
    live: false,
    ...extra
  }
}

describe('planDownloadCleanup', () => {
  it('开关关闭时一条都不删', (): void => {
    const plan = planDownloadCleanup(
      [record('a', 400)],
      { enabled: false, maxAgeDays: 7, maxBytes: 1 },
      NOW
    )
    expect(plan.ids).toEqual([])
    expect(plan.freedBytes).toBe(0)
  })

  it('超过保留天数的已完成记录会被删掉', (): void => {
    const plan = planDownloadCleanup(
      [record('old', 40), record('new', 10)],
      { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      NOW
    )
    expect(plan.ids).toEqual(['old'])
    expect(plan.freedBytes).toBe(100)
  })

  it('超过总容量上限时从最旧开始删到上限以下', (): void => {
    const plan = planDownloadCleanup(
      [record('a', 3), record('b', 2), record('c', 1)],
      { enabled: true, maxAgeDays: 0, maxBytes: 150 },
      NOW
    )
    expect(plan.ids.sort()).toEqual(['a', 'b'])
  })

  it('正在播放的记录跳过并计数', (): void => {
    const plan = planDownloadCleanup(
      [record('playing', 10, { protected: true }), record('idle', 9)],
      { enabled: true, maxAgeDays: 0, maxBytes: 100 },
      NOW
    )
    expect(plan.ids).toEqual(['idle'])
    expect(plan.skippedProtected).toBe(1)
  })

  it('只删已完成，失败 / 暂停 / 进行中的记录不碰', (): void => {
    const plan = planDownloadCleanup(
      [
        record('done', 40),
        record('failed', 50, { status: 'failed' }),
        record('paused', 60, { status: 'paused' }),
        record('waiting', 70, { status: 'waiting' })
      ],
      { enabled: true, maxAgeDays: 10, maxBytes: 0 },
      NOW
    )
    expect(plan.ids).toEqual(['done'])
  })

  it('完成时间 / 创建时间都缺失时按过期处理', (): void => {
    const plan = planDownloadCleanup(
      [record('bad', 1, { createdAt: '', completedAt: '' })],
      { enabled: true, maxAgeDays: 1, maxBytes: 0 },
      NOW
    )
    expect(plan.ids).toEqual(['bad'])
  })

  it('导出的 MP4 体积计入上限', (): void => {
    const plan = planDownloadCleanup(
      [record('a', 1, { size: 100, mp4Size: 900 })],
      { enabled: true, maxAgeDays: 0, maxBytes: 500 },
      NOW
    )
    expect(plan.ids).toEqual(['a'])
    expect(plan.freedBytes).toBe(1000)
  })

  it('两项都不限时什么都不删', (): void => {
    const plan = planDownloadCleanup(
      [record('a', 900)],
      { enabled: true, maxAgeDays: 0, maxBytes: 0 },
      NOW
    )
    expect(plan.ids).toEqual([])
  })
})

describe('cleanupCandidateOf', () => {
  it('MP4 已经不在磁盘上时不再计入体积', (): void => {
    expect(cleanupCandidateOf(view({ mp4Size: 500, mp4Exists: false })).mp4Size).toBe(0)
    expect(cleanupCandidateOf(view({ mp4Size: 500, mp4Exists: true })).mp4Size).toBe(500)
  })
})

describe('createDownloadCleanup', () => {
  const enabled: DownloadCleanupSettings = { enabled: true, maxAgeDays: 0, maxBytes: 100 }

  /** 只实现清理用到的两个方法，其余按类型断言；同时记录被删的 id 与顺序 */
  function fakeStore(records: DownloadRecordView[]): {
    store: DownloadStore
    removed: string[][]
  } {
    const removed: string[][] = []
    const store = {
      list: (): DownloadRecordView[] => records,
      remove: (ids: string[], options?: { deleteFiles?: boolean }): unknown => {
        removed.push([...ids])
        expect(options?.deleteFiles).toBe(true)
        return { records: [], deletedFiles: ids.length, keptFiles: 0 }
      }
    } as unknown as DownloadStore
    return { store, removed }
  }

  it('按计划先取消再删记录与文件，并把结果回出去', async (): Promise<void> => {
    const { store, removed } = fakeStore([
      view({ id: 'a', size: 100, completedAt: '2026-01-01T00:00:00.000Z' }),
      view({ id: 'b', size: 100, completedAt: '2026-01-02T00:00:00.000Z' })
    ])
    const cancelMany = vi.fn(async (): Promise<void> => {})
    const results: number[] = []
    const cleanup = createDownloadCleanup({
      store,
      cancelMany,
      getSettings: () => enabled,
      isProtected: () => false,
      onResult: (result) => results.push(result.removed)
    })
    const result = await cleanup.run('manual')
    expect(cancelMany).toHaveBeenCalledWith(expect.arrayContaining(['a']))
    expect(removed).toEqual([expect.arrayContaining(['a'])])
    expect(result.removed).toBe(1)
    expect(result.skippedPlaying).toBe(0)
    expect(results).toEqual([1])
  })

  it('开关关闭时不删，结果标成 skipped', async (): Promise<void> => {
    const { store, removed } = fakeStore([view({ size: 500 })])
    const cleanup = createDownloadCleanup({
      store,
      cancelMany: async (): Promise<void> => {},
      getSettings: () => ({ ...enabled, enabled: false }),
      isProtected: () => false
    })
    const result = await cleanup.run('download')
    expect(result.skipped).toBe(true)
    expect(result.removed).toBe(0)
    expect(removed).toEqual([])
    expect(cleanup.status().last?.skipped).toBe(true)
  })

  it('正在播放 / 正在导出的记录不会被删', async (): Promise<void> => {
    const { store, removed } = fakeStore([
      view({ id: 'playing', size: 300, completedAt: '2026-01-01T00:00:00.000Z' }),
      view({ id: 'idle', size: 300, completedAt: '2026-01-02T00:00:00.000Z' })
    ])
    const cleanup = createDownloadCleanup({
      store,
      cancelMany: async (): Promise<void> => {},
      getSettings: () => enabled,
      isProtected: (id) => id === 'playing'
    })
    const result = await cleanup.run('manual')
    expect(result.removed).toBe(1)
    expect(removed).toEqual([['idle']])
    expect(result.skippedPlaying).toBe(1)
  })

  it('schedule 到点后自动跑一轮', async (): Promise<void> => {
    const { store, removed } = fakeStore([view({ size: 500 })])
    const cleanup = createDownloadCleanup({
      store,
      cancelMany: async (): Promise<void> => {},
      getSettings: () => enabled,
      isProtected: () => false
    })
    cleanup.schedule('settings', 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(removed).toHaveLength(1)
    cleanup.dispose()
  })
})
