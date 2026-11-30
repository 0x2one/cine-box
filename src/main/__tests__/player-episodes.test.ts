import { describe, expect, it } from 'vitest'
import {
  analyzeNaming,
  buildLines,
  buildSourceSlots,
  circledNumber,
  describeEpisode,
  episodeCountLabel,
  episodeTitle,
  firstEpisodeIndex,
  groupBySource,
  isM3u8,
  lineName,
  lineOrdinal,
  type PlayerEpisode,
  type PlayerLine
} from '../../renderer/src/player/player-episodes'

/** 造一个只带播放线路的来源，其余字段不影响这些纯函数 */
function makeSource(
  id: number,
  siteName: string,
  playLines: { flag: string; episodes: { name: string; url: string }[] }[]
): VideoDetailSource {
  return {
    id,
    siteId: `site-${id}`,
    siteName,
    sourceVideoId: String(id),
    name: '示例视频',
    pic: '',
    note: '',
    sourceTime: '',
    sourceTs: 0,
    categoryId: '',
    categoryName: '',
    vodActor: '',
    vodClass: '',
    detailAvailable: true,
    detailStale: false,
    detailCachedAt: '',
    detailSize: 0,
    detailAccessedAt: '',
    detailError: '',
    detail: {
      format: 'json',
      version: 1,
      siteId: `site-${id}`,
      sourceVideoId: String(id),
      fetchedAt: '',
      sourceTime: '',
      sourceTs: 0,
      name: '示例视频',
      pic: '',
      note: '',
      intro: '',
      state: '',
      year: '',
      area: '',
      lang: '',
      actor: '',
      vodClass: '',
      director: '',
      category: { id: '', name: '' },
      playLines
    }
  }
}

function makeLine(sourceId: number, index: number, sourceName: string): PlayerLine {
  return {
    key: `${sourceId}-${index}`,
    sourceId,
    sourceName,
    flag: 'm3u8',
    index,
    episodes: [
      { index: 0, name: '第1集', url: `https://cdn.example.com/${sourceId}/${index}.m3u8` }
    ]
  }
}

describe('isM3u8', (): void => {
  it('只认 http(s) 的 m3u8 地址', (): void => {
    expect(isM3u8('https://cdn.example.com/a/index.m3u8')).toBe(true)
    expect(isM3u8('https://cdn.example.com/a/index.M3U8?token=1')).toBe(true)
    expect(isM3u8('https://cdn.example.com/a/index.mp4')).toBe(false)
    expect(isM3u8('ftp://cdn.example.com/a/index.m3u8')).toBe(false)
    expect(isM3u8('')).toBe(false)
  })

  it('不是标准 URL 时退回扩展名判断', (): void => {
    expect(isM3u8('relative/path/index.m3u8')).toBe(true)
    expect(isM3u8('relative/path/index.mp4')).toBe(false)
  })
})

describe('buildLines / groupBySource', (): void => {
  it('过滤掉非 m3u8 分集，保留原始下标，空线路整条丢掉', (): void => {
    const lines = buildLines([
      makeSource(7, '站点甲', [
        {
          flag: ' m3u8 ',
          episodes: [
            { name: ' 第1集 ', url: ' https://cdn.example.com/1.m3u8 ' },
            { name: '第2集', url: 'https://cdn.example.com/2.mp4' },
            { name: '第3集', url: 'https://cdn.example.com/3.m3u8?token=1' }
          ]
        },
        { flag: 'mp4', episodes: [{ name: '正片', url: 'https://cdn.example.com/full.mp4' }] }
      ]),
      makeSource(8, '站点乙', [
        { flag: 'm3u8', episodes: [{ name: '第1集', url: 'https://cdn.example.com/8/1.m3u8' }] }
      ])
    ])

    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ key: '7-0', sourceId: 7, sourceName: '站点甲', flag: 'm3u8' })
    expect(lines[0].episodes).toEqual([
      { index: 0, name: '第1集', url: 'https://cdn.example.com/1.m3u8' },
      { index: 2, name: '第3集', url: 'https://cdn.example.com/3.m3u8?token=1' }
    ])
    expect(groupBySource(lines).map((group) => group.sourceId)).toEqual([7, 8])
  })

  it('同一来源的多条线路归到一组，线路名补圆圈数字', (): void => {
    const lines = [makeLine(1, 0, '站点甲'), makeLine(1, 1, '站点甲'), makeLine(2, 0, '站点乙')]
    const groups = groupBySource(lines)
    expect(groups).toHaveLength(2)
    expect(groups[0].lines).toHaveLength(2)
    expect(lineOrdinal(lines[0], groups)).toBe(1)
    expect(lineOrdinal(lines[1], groups)).toBe(2)
    expect(lineName(lines[1], groups)).toBe('站点甲 · ②')
    expect(lineOrdinal(lines[2], groups)).toBe(0)
    expect(lineName(lines[2], groups)).toBe('站点乙')
  })

  it('圆圈数字超过 20 后退回括号写法', (): void => {
    expect(circledNumber(1)).toBe('①')
    expect(circledNumber(20)).toBe('⑳')
    expect(circledNumber(21)).toBe('(21)')
  })
})

describe('buildSourceSlots', (): void => {
  it('按详情来源顺序排槽位，补完的来源变成可点线路', (): void => {
    const lines = [makeLine(1, 0, '站点甲')]
    const slots = buildSourceSlots(
      [makeSource(1, '站点甲', []), makeSource(2, '站点乙', []), makeSource(3, '站点丙', [])],
      lines,
      [{ id: 2, name: '站点乙', state: 'loading' }]
    )
    expect(slots.map((slot) => `${slot.sourceId}:${slot.state}`)).toEqual(['1:ready', '2:loading'])
  })

  it('详情来源列表里找不到的线路也照常上屏', (): void => {
    const slots = buildSourceSlots([], [makeLine(9, 0, '站点丁')], [])
    expect(slots).toEqual([
      {
        sourceId: 9,
        sourceName: '站点丁',
        lines: [expect.objectContaining({ key: '9-0' })],
        state: 'ready'
      }
    ])
  })
})

describe('analyzeNaming', (): void => {
  it('普通剧集：量词取集名里的「集」', (): void => {
    const naming = analyzeNaming(['第01集', '第02集'])
    expect(naming).toMatchObject({
      unit: '集',
      dated: false,
      multiYear: false,
      sorted: true,
      single: false,
      textOnly: false
    })
  })

  it('综艺按日期更新时标记 dated，并沿用量词「期」', (): void => {
    const naming = analyzeNaming(['20261010第1期上', '20261011第2期下'], '综艺')
    expect(naming).toMatchObject({ unit: '期', dated: true, multiYear: false, sorted: true })
  })

  it('电影只有文字版本时标记 textOnly', (): void => {
    const naming = analyzeNaming(['国语', '粤语'])
    expect(naming).toMatchObject({ textOnly: true, dated: false, single: false, unit: '集' })
  })

  it('单集与空列表的边界', (): void => {
    expect(analyzeNaming(['正片']).single).toBe(true)
    expect(analyzeNaming([]).textOnly).toBe(false)
  })
})

describe('describeEpisode', (): void => {
  it('普通集号：主行补位，朗读用自然数字', (): void => {
    const naming = analyzeNaming(['第12集'])
    expect(describeEpisode('第12集', naming)).toMatchObject({
      main: '12',
      caption: '',
      text: false,
      spoken: '第 12 集'
    })
    expect(describeEpisode('第05-06集', naming)).toMatchObject({
      main: '05-06',
      spoken: '第 5-6 集'
    })
  })

  it('综艺：按日期排时主行用 MM.DD，修饰词进次行', (): void => {
    const naming = analyzeNaming(['20261010第1期上', '20261011第2期下'], '综艺')
    expect(describeEpisode('20261010第1期上', naming)).toMatchObject({
      main: '10.10',
      caption: '上',
      spoken: '2026-10-10 · 上',
      date: '10.10',
      at: 20261010
    })
    expect(describeEpisode('20261010', naming)).toMatchObject({
      main: '10.10',
      caption: '',
      spoken: '2026-10-10'
    })
  })

  it('E 号与「第+8 位日期」的期号按日期显示', (): void => {
    const naming = analyzeNaming(['E306.251221'])
    expect(describeEpisode('E306.251221', naming)).toMatchObject({
      main: '306',
      caption: '12.21',
      spoken: '第 306 集',
      date: '12.21',
      at: 20251221
    })
    expect(describeEpisode('第20250205期', naming)).toMatchObject({
      main: '02.05',
      spoken: '2025-02-05'
    })
  })

  it('纯文字集名：主行是文字，去掉书括号并拆修饰词', (): void => {
    const naming = analyzeNaming(['国语', '粤语'])
    expect(describeEpisode('国语', naming)).toMatchObject({
      main: '国语',
      caption: '',
      text: true,
      spoken: '国语'
    })
    expect(describeEpisode('HD中字上', naming)).toMatchObject({
      main: 'HD中字',
      caption: '上',
      text: true
    })
  })

  it('空集名不崩，退回空文字', (): void => {
    const naming = analyzeNaming([])
    expect(describeEpisode('   ', naming)).toMatchObject({ main: '', text: true })
  })
})

describe('episodeCountLabel / episodeTitle', (): void => {
  it('单集 / 纯版本 / 普通集数三种说法', (): void => {
    const normal = analyzeNaming(['第1集', '第2集'])
    expect(episodeCountLabel(normal, 0)).toBe('')
    expect(episodeCountLabel(normal, 1)).toBe('单集')
    expect(episodeCountLabel(normal, 12)).toBe('共 12 集')
    expect(episodeCountLabel(analyzeNaming(['国语', '粤语']), 2)).toBe('共 2 个版本')
  })

  it('集名为空时按序号补标题', (): void => {
    expect(episodeTitle(' 第3集 ', 0)).toBe('第3集')
    expect(episodeTitle('   ', 4)).toBe('第 5 集')
  })
})

describe('firstEpisodeIndex', (): void => {
  const episodes = ['第1集', '第2集', '第3集'].map((name, index): PlayerEpisode => ({
    index,
    name,
    url: `https://cdn.example.com/${index}.m3u8`
  }))

  it('没指定集数时：倒序取最后一集，正序取第一集', (): void => {
    expect(firstEpisodeIndex(episodes, 'desc')).toBe(2)
    expect(firstEpisodeIndex(episodes, 'asc')).toBe(0)
    expect(firstEpisodeIndex([], 'desc')).toBe(0)
    expect(firstEpisodeIndex([episodes[0]], 'desc')).toBe(0)
  })

  it('集名日期乱序时按日期挑最晚 / 最早的一集', (): void => {
    const names = ['20261010第1期', '20261001第2期', '20261005第3期']
    const naming = analyzeNaming(names, '综艺')
    const dated = names.map((name, index): PlayerEpisode => ({
      index,
      name,
      url: `https://cdn.example.com/${index}.m3u8`
    }))
    expect(naming.dated).toBe(true)
    expect(naming.sorted).toBe(false)
    expect(firstEpisodeIndex(dated, 'desc', naming)).toBe(0)
    expect(firstEpisodeIndex(dated, 'asc', naming)).toBe(1)
  })
})
