import { describe, expect, it } from 'vitest'
import { resolveResumeStart } from '../player-resume'

describe('resolveResumeStart', (): void => {
  const progress = { startTime: 1234, sourceId: 55, lineIndex: 1, episodeIndex: 3 }

  it('没有进度：从头播', (): void => {
    expect(resolveResumeStart(null, null)).toBeUndefined()
    expect(resolveResumeStart({ episodeIndex: 3 }, undefined)).toBeUndefined()
  })

  it('载荷没指定定位（普通卡片）：直接用进度的位置', (): void => {
    expect(resolveResumeStart(null, progress)).toBe(1234)
    expect(resolveResumeStart({}, progress)).toBe(1234)
  })

  it('定位完全一致：续播', (): void => {
    expect(resolveResumeStart({ sourceId: 55, lineIndex: 1, episodeIndex: 3 }, progress)).toBe(1234)
  })

  it('换了一集 / 一条线路 / 一个来源：不拿另一集的进度', (): void => {
    expect(resolveResumeStart({ episodeIndex: 4 }, progress)).toBeUndefined()
    expect(resolveResumeStart({ lineIndex: 0 }, progress)).toBeUndefined()
    expect(resolveResumeStart({ sourceId: 56 }, progress)).toBeUndefined()
  })

  it('只指定了部分定位：只比指定的那几个字段', (): void => {
    expect(resolveResumeStart({ sourceId: 55 }, progress)).toBe(1234)
    expect(resolveResumeStart({ sourceId: 55, episodeIndex: 3 }, progress)).toBe(1234)
  })

  it('进度里的定位缺失：载荷指定了就算对不上', (): void => {
    expect(resolveResumeStart({ episodeIndex: 3 }, { startTime: 60 })).toBeUndefined()
    expect(resolveResumeStart(null, { startTime: 60 })).toBe(60)
  })

  it('非法的起播位置（0 / 负数 / 非数字）：当作没有进度', (): void => {
    expect(resolveResumeStart(null, { startTime: 0 })).toBeUndefined()
    expect(resolveResumeStart(null, { startTime: -5 })).toBeUndefined()
    expect(resolveResumeStart(null, { startTime: Number.NaN })).toBeUndefined()
  })
})
