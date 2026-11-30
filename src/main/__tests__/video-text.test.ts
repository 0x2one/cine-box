import { describe, expect, it } from 'vitest'
import {
  makeExcerpt,
  makeFtsQuery,
  makeNameKey,
  makeSearchText,
  nameMatchRank,
  parseSourceTs,
  stripHtml,
  truncate
} from '../video-text'

describe('makeNameKey', (): void => {
  it('归一化大小写、全半角、空白与零宽字符', (): void => {
    expect(makeNameKey('  ＡＢＣ　１２３  ')).toBe('abc123')
    expect(makeNameKey('名\u200b侦\u200d探')).toBe('名侦探')
    expect(makeNameKey('Spider Man')).toBe('spiderman')
  })

  it('空串仍然是空串', (): void => {
    expect(makeNameKey('   ')).toBe('')
  })
})

describe('makeSearchText', (): void => {
  it('中文逐字切分，拉丁词整体保留', (): void => {
    expect(makeSearchText('名侦探柯南')).toBe('名 侦 探 柯 南')
    expect(makeSearchText('Spider-Man')).toBe('spider man')
    expect(makeSearchText('数码宝贝 第2季')).toBe('数 码 宝 贝 第 2 季')
  })

  it('只有标点时得到空串', (): void => {
    expect(makeSearchText('  !!!  ')).toBe('')
  })
})

describe('makeFtsQuery', (): void => {
  it('连续中文是短语，拉丁词是前缀匹配', (): void => {
    expect(makeFtsQuery('柯南')).toBe('"柯 南"')
    expect(makeFtsQuery('spider')).toBe('spider*')
    expect(makeFtsQuery('柯南 spider')).toBe('"柯 南" spider*')
  })

  it('空输入 / 纯标点返回空串，调用方不会去扫全表', (): void => {
    expect(makeFtsQuery('')).toBe('')
    expect(makeFtsQuery('　！？')).toBe('')
  })
})

describe('nameMatchRank', (): void => {
  it('完全相等 / 开头 / 包含 / 无关分别落到 0-3 档', (): void => {
    expect(nameMatchRank('名侦探柯南', '名侦探柯南')).toBe(0)
    expect(nameMatchRank('名侦探柯南', '名侦探')).toBe(1)
    expect(nameMatchRank('名侦探柯南', '侦探')).toBe(2)
    expect(nameMatchRank('名侦探柯南', '海贼王')).toBe(3)
  })

  it('大小写与全半角差异不影响分档', (): void => {
    expect(nameMatchRank('ＡＢＣ 剧场版', 'abc')).toBe(1)
  })

  it('空关键词排最后', (): void => {
    expect(nameMatchRank('名侦探柯南', '  ')).toBe(3)
  })
})

describe('stripHtml', (): void => {
  it('去标签、解实体、把换行收拾干净', (): void => {
    expect(stripHtml('<p>第一行<br/>第二行</p>')).toBe('第一行\n第二行')
    expect(stripHtml('&lt;b&gt;&amp;')).toBe('<b>&')
  })

  it('没有内容时返回空串', (): void => {
    expect(stripHtml('   ')).toBe('')
  })
})

describe('makeExcerpt / truncate', (): void => {
  it('超过上限时截断并标记', (): void => {
    expect(makeExcerpt('abcdef', 3)).toEqual({ text: 'abc', truncated: true })
    expect(makeExcerpt('abc', 3)).toEqual({ text: 'abc', truncated: false })
  })

  it('默认上限是 160 字', (): void => {
    expect(makeExcerpt('一'.repeat(161))).toEqual({ text: '一'.repeat(160), truncated: true })
    expect(truncate('abcdef', 3)).toBe('abc')
    expect(truncate('abc', 3)).toBe('abc')
  })
})

describe('parseSourceTs', (): void => {
  it('认 10 位秒、13 位毫秒与常见日期格式', (): void => {
    expect(parseSourceTs('1750000000')).toBe(1750000000000)
    expect(parseSourceTs('1750000000000')).toBe(1750000000000)
    expect(parseSourceTs('2026-11-16 12:00:00')).toBe(Date.parse('2026-11-16T12:00:00'))
    expect(parseSourceTs('2026-11-16T12:00:00.000Z')).toBe(Date.parse('2026-11-16T12:00:00.000Z'))
  })

  it('空值 / 非法值返回 0，由调用方兜底', (): void => {
    expect(parseSourceTs('')).toBe(0)
    expect(parseSourceTs('   ')).toBe(0)
    expect(parseSourceTs('不是时间')).toBe(0)
  })
})
