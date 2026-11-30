import { describe, expect, it } from 'vitest'
import { parseBackup, type BackupDocument } from '../backup-parse'

interface BackupFixture {
  format: string
  version: number
  appVersion: string
  createdAt: string
  data: {
    sites: Record<string, unknown>[]
    siteCategories: Record<string, unknown>[]
    categories: Record<string, unknown>[]
    bindings: Record<string, unknown>[]
    schedules?: Record<string, unknown>[]
    favorites?: Record<string, unknown>[]
  }
}

const CREATED_AT = '2026-11-30T09:00:00.000Z'

function makeBackup(): BackupFixture {
  return {
    format: 'cine-box-backup',
    version: 3,
    appVersion: '1.2.0',
    createdAt: CREATED_AT,
    data: {
      sites: [
        {
          id: 'site-1',
          name: '示例站点',
          display: '示例',
          address: 'https://example.com/api.php',
          format: 'xml',
          remark: '',
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT
        }
      ],
      siteCategories: [
        {
          id: 'sc-1',
          siteId: 'site-1',
          sourceId: '1',
          name: '电影',
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT
        }
      ],
      categories: [{ id: 'cat-1', name: '电影', createdAt: CREATED_AT, updatedAt: CREATED_AT }],
      bindings: [
        {
          id: 'bind-1',
          siteId: 'site-1',
          siteCategoryId: 'sc-1',
          videoCategoryId: 'cat-1',
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT
        }
      ],
      schedules: [],
      favorites: []
    }
  }
}

function parseOk(fixture: BackupFixture): BackupDocument {
  const parsed = parseBackup(fixture)
  if (!parsed.ok) throw new Error(`这份备份应当合法：${parsed.error}`)
  return parsed.document
}

describe('parseBackup', (): void => {
  it('接受合法备份，并给旧字段补默认值', (): void => {
    const document = parseOk(makeBackup())
    expect(document.version).toBe(3)
    expect(document.counts).toEqual({
      sites: 1,
      siteCategories: 1,
      categories: 1,
      bindings: 1,
      schedules: 0,
      favorites: 0
    })
    expect(document.data.sites[0]).toMatchObject({
      onlineSearch: false,
      disabled: false,
      adult: false
    })
    expect(document.data.categories[0]).toMatchObject({
      parentId: null,
      sortOrder: 0,
      visible: true,
      adult: false
    })
  })

  it('版本号比当前格式新时拒绝并给出 UNSUPPORTED', (): void => {
    const fixture = makeBackup()
    fixture.version = 4
    expect(parseBackup(fixture)).toEqual({ ok: false, error: 'UNSUPPORTED' })
  })

  it('格式标记 / 版本号 / data 非法都算 INVALID', (): void => {
    const wrongFormat = makeBackup()
    wrongFormat.format = 'other-app'
    expect(parseBackup(wrongFormat)).toEqual({ ok: false, error: 'INVALID' })

    const wrongVersion = makeBackup()
    wrongVersion.version = 0
    expect(parseBackup(wrongVersion)).toEqual({ ok: false, error: 'INVALID' })

    const notObject = makeBackup()
    notObject.data = null as unknown as BackupFixture['data']
    expect(parseBackup(notObject)).toEqual({ ok: false, error: 'INVALID' })
  })

  it('站点 id 重复 / 格式非法都整份拒绝', (): void => {
    const duplicate = makeBackup()
    duplicate.data.sites.push({ ...duplicate.data.sites[0], name: '重复站点' })
    expect(parseBackup(duplicate)).toEqual({ ok: false, error: 'INVALID' })

    const badFormat = makeBackup()
    badFormat.data.sites[0].format = 'rss'
    expect(parseBackup(badFormat)).toEqual({ ok: false, error: 'INVALID' })
  })

  it('绑定必须指向存在的站点分类与本地分类', (): void => {
    const fixture = makeBackup()
    fixture.data.bindings[0].videoCategoryId = 'missing'
    expect(parseBackup(fixture)).toEqual({ ok: false, error: 'INVALID' })

    const wrongOwner = makeBackup()
    wrongOwner.data.bindings[0].siteCategoryId = 'sc-other'
    expect(parseBackup(wrongOwner)).toEqual({ ok: false, error: 'INVALID' })
  })

  it('分类父链成环或父分类不存在都拒绝', (): void => {
    const cycle = makeBackup()
    cycle.data.categories = [
      { id: 'cat-a', name: 'A', parentId: 'cat-b', createdAt: CREATED_AT },
      { id: 'cat-b', name: 'B', parentId: 'cat-a', createdAt: CREATED_AT }
    ]
    cycle.data.siteCategories = []
    cycle.data.bindings = []
    expect(parseBackup(cycle)).toEqual({ ok: false, error: 'INVALID' })

    const missingParent = makeBackup()
    missingParent.data.categories = [
      { id: 'cat-a', name: 'A', parentId: 'cat-missing', createdAt: CREATED_AT }
    ]
    missingParent.data.siteCategories = []
    missingParent.data.bindings = []
    expect(parseBackup(missingParent)).toEqual({ ok: false, error: 'INVALID' })
  })

  it('visible / adult 有值但不是布尔时拒绝，避免文件被改坏', (): void => {
    const fixture = makeBackup()
    fixture.data.categories[0].visible = 'yes'
    expect(parseBackup(fixture)).toEqual({ ok: false, error: 'INVALID' })

    const adult = makeBackup()
    adult.data.categories[0].adult = 1
    expect(parseBackup(adult)).toEqual({ ok: false, error: 'INVALID' })
  })

  it('定时计划校验每日时间、模式组合，并收敛数值范围', (): void => {
    const invalidDaily = makeBackup()
    invalidDaily.data.schedules = [
      {
        siteId: 'site-1',
        mode: 'incremental',
        fetchRange: 'all',
        timing: 'daily',
        intervalMinutes: 60,
        dailyTime: '25:00',
        enabled: true
      }
    ]
    expect(parseBackup(invalidDaily)).toEqual({ ok: false, error: 'INVALID' })

    const fullWithoutAll = makeBackup()
    fullWithoutAll.data.schedules = [
      {
        siteId: 'site-1',
        mode: 'full',
        fetchRange: '24h',
        intervalMinutes: 60,
        enabled: true
      }
    ]
    expect(parseBackup(fullWithoutAll)).toEqual({ ok: false, error: 'INVALID' })

    const clamped = makeBackup()
    clamped.data.schedules = [
      {
        siteId: 'site-1',
        mode: 'incremental',
        fetchRange: 'all',
        timing: 'daily',
        dailyTime: '08:30',
        intervalMinutes: 20000,
        enabled: true,
        pageSize: 500
      }
    ]
    const document = parseOk(clamped)
    expect(document.data.schedules[0]).toMatchObject({
      dailyTime: '08:30',
      intervalMinutes: 10080,
      pageSize: 100,
      cacheDetail: false,
      resumeOnStartup: true
    })
  })

  it('旧版本备份缺 schedules / favorites 时按空数组恢复', (): void => {
    const fixture = makeBackup()
    fixture.version = 1
    delete fixture.data.schedules
    delete fixture.data.favorites
    const document = parseOk(fixture)
    expect(document.data.schedules).toEqual([])
    expect(document.data.favorites).toEqual([])
  })

  it('收藏按 videoKey 去重，videoId 必须是正整数', (): void => {
    const fixture = makeBackup()
    fixture.data.favorites = [
      {
        videoKey: '剧名-key',
        videoId: 12,
        name: '某剧',
        seenEpisodeCount: 3.9,
        createdAt: CREATED_AT
      }
    ]
    const document = parseOk(fixture)
    expect(document.counts.favorites).toBe(1)
    expect(document.data.favorites[0]).toMatchObject({
      seenEpisodeCount: 3,
      seenSourceCount: 0,
      hasUpdate: false
    })

    const duplicate = makeBackup()
    duplicate.data.favorites = [
      { videoKey: 'k', videoId: 1, name: 'A' },
      { videoKey: 'k', videoId: 2, name: 'B' }
    ]
    expect(parseBackup(duplicate)).toEqual({ ok: false, error: 'INVALID' })

    const badId = makeBackup()
    badId.data.favorites = [{ videoKey: 'k', videoId: 0, name: 'A' }]
    expect(parseBackup(badId)).toEqual({ ok: false, error: 'INVALID' })
  })
})
