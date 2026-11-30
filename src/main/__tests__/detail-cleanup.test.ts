import { describe, expect, it, vi } from 'vitest'
import {
  createDetailCleanup,
  planDetailCleanup,
  type DetailCleanupEntry,
  type DetailCleanupLimits
} from '../detail-cleanup'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-11-30T12:00:00.000Z')

function entry(
  key: string,
  daysAgo: number,
  extra: Partial<DetailCleanupEntry> = {}
): DetailCleanupEntry {
  return {
    key,
    videoId: Number(key.replace(/\D/g, '')) || 1,
    bytes: 100,
    accessedAt: new Date(NOW - daysAgo * DAY).toISOString(),
    ...extra
  }
}

describe('planDetailCleanup', () => {
  it('开关关闭时一条都不删', (): void => {
    const plan = planDetailCleanup(
      [entry('a', 400)],
      { enabled: false, maxAgeDays: 7, maxBytes: 1 },
      NOW
    )
    expect(plan.keys).toEqual([])
    expect(plan.freedBytes).toBe(0)
    expect(plan.skippedProtected).toBe(0)
  })

  it('超过保留天数的详情会被删掉', (): void => {
    const plan = planDetailCleanup(
      [entry('old', 40), entry('new', 10)],
      { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      NOW
    )
    expect(plan.keys).toEqual(['old'])
    expect(plan.freedBytes).toBe(100)
  })

  it('超过总量上限时从最久没读的条目开始删到上限以下', (): void => {
    const plan = planDetailCleanup(
      [entry('a', 3), entry('b', 2), entry('c', 1)],
      { enabled: true, maxAgeDays: 0, maxBytes: 150 },
      NOW
    )
    expect(plan.keys).toEqual(['a', 'b'])
    expect(plan.freedBytes).toBe(200)
  })

  it('正在播放 / 最近播放的条目跳过并计数', (): void => {
    const plan = planDetailCleanup(
      [entry('playing', 10, { protected: true }), entry('idle', 9)],
      { enabled: true, maxAgeDays: 0, maxBytes: 100 },
      NOW
    )
    expect(plan.keys).toEqual(['idle'])
    expect(plan.skippedProtected).toBe(1)
  })

  it('两项阈值都是 0（不限）时什么都不删', (): void => {
    const plan = planDetailCleanup(
      [entry('a', 900)],
      { enabled: true, maxAgeDays: 0, maxBytes: 0 },
      NOW
    )
    expect(plan.keys).toEqual([])
  })

  it('访问时间缺失时按过期处理', (): void => {
    const plan = planDetailCleanup(
      [entry('bad', 1, { accessedAt: '' })],
      { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      NOW
    )
    expect(plan.keys).toEqual(['bad'])
  })

  it('两项都开时先删过期，再按 LRU 删到上限以下', (): void => {
    const plan = planDetailCleanup(
      [
        entry('expired', 40),
        entry('a', 5),
        entry('b', 4),
        entry('c', 3),
        entry('d', 2),
        entry('e', 1),
        entry('f', 0.5),
        entry('g', 0.2)
      ],
      { enabled: true, maxAgeDays: 10, maxBytes: 400 },
      NOW
    )
    // 先删 expired（剩 700），再按访问时间从旧到新删 a、b、c，正好降到 400
    expect(plan.keys).toEqual(['expired', 'a', 'b', 'c'])
    expect(plan.freedBytes).toBe(400)
  })

  it('受保护条目仍计入总量，但删光可删条目后就停下', (): void => {
    const plan = planDetailCleanup(
      [entry('playing', 1, { protected: true, bytes: 500 }), entry('idle', 2, { bytes: 400 })],
      { enabled: true, maxAgeDays: 0, maxBytes: 500 },
      NOW
    )
    // 总量 900，删掉 idle 后仍有 500（等于上限），不再继续
    expect(plan.keys).toEqual(['idle'])
    expect(plan.skippedProtected).toBe(1)
  })
})

describe('createDetailCleanup', () => {
  const enabled: DetailCleanupLimits = { enabled: true, maxAgeDays: 0, maxBytes: 100 }

  it('开关关闭时不读取列表、不删任何文件', async (): Promise<void> => {
    const list = vi.fn(async (): Promise<DetailCleanupEntry[]> => [entry('a', 1)])
    const remove = vi.fn(async (): Promise<number> => 100)
    const reset = vi.fn()
    const cleanup = createDetailCleanup({
      list,
      remove,
      reset,
      getSettings: () => ({ ...enabled, enabled: false }),
      isProtected: () => false
    })
    const result = await cleanup.run('manual')
    expect(result.skipped).toBe(true)
    expect(result.removed).toBe(0)
    expect(list).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(reset).not.toHaveBeenCalled()
    expect(cleanup.status().last?.skipped).toBe(true)
  })

  it('先 rename（remove）再重置索引（reset），并把实际释放的字节数记下来', async (): Promise<void> => {
    const calls: string[] = []
    const cleanup = createDetailCleanup({
      list: () => [entry('a', 1), entry('b', 2), entry('c', 3)],
      remove: async (batch) => {
        calls.push(`remove:${batch.map((item) => item.key).join(',')}`)
        return batch.reduce((sum, item) => sum + item.bytes, 0)
      },
      reset: (batch) => {
        calls.push(`reset:${batch.map((item) => item.key).join(',')}`)
      },
      getSettings: () => enabled,
      isProtected: () => false
    })
    const result = await cleanup.run('manual')
    // 总量 300、上限 100：从最久没读的 c / b 开始删
    expect(calls).toEqual(['remove:c,b', 'reset:c,b'])
    expect(result.removed).toBe(2)
    expect(result.freedBytes).toBe(200)
    expect(result.skippedProtected).toBe(0)
    expect(result.skipped).toBeUndefined()
    expect(cleanup.status().running).toBe(false)
    expect(cleanup.status().last?.removed).toBe(2)
  })

  it('正在播放的视频不会被删，但会计入跳过数', async (): Promise<void> => {
    const removed: string[][] = []
    const cleanup = createDetailCleanup({
      list: () => [entry('playing', 1, { videoId: 7 }), entry('idle', 2, { videoId: 8 })],
      remove: async (batch) => {
        removed.push(batch.map((item) => item.key))
        return batch.reduce((sum, item) => sum + item.bytes, 0)
      },
      reset: () => {},
      getSettings: () => enabled,
      isProtected: (videoId) => videoId === 7
    })
    const result = await cleanup.run('manual')
    expect(removed).toEqual([['idle']])
    expect(result.removed).toBe(1)
    expect(result.skippedProtected).toBe(1)
  })

  it('删除失败时仍然重置索引，不让一条坏文件卡住整轮清理', async (): Promise<void> => {
    const reset: string[][] = []
    const cleanup = createDetailCleanup({
      list: () => [entry('a', 1)],
      remove: async () => {
        throw new Error('EBUSY')
      },
      reset: (batch) => {
        reset.push(batch.map((item) => item.key))
      },
      getSettings: () => ({ ...enabled, maxBytes: 50 }),
      isProtected: () => false
    })
    const result = await cleanup.run('manual')
    expect(reset).toEqual([['a']])
    expect(result.removed).toBe(1)
    expect(result.freedBytes).toBe(0)
  })

  it('scheduleStartup 到点后自动跑一轮', async (): Promise<void> => {
    const removed: string[][] = []
    const cleanup = createDetailCleanup({
      list: () => [entry('a', 1)],
      remove: async (batch) => {
        removed.push(batch.map((item) => item.key))
        return batch.reduce((sum, item) => sum + item.bytes, 0)
      },
      reset: () => {},
      getSettings: () => ({ ...enabled, maxBytes: 50 }),
      isProtected: () => false
    })
    cleanup.scheduleStartup(1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(removed).toEqual([['a']])
    cleanup.dispose()
  })
})
