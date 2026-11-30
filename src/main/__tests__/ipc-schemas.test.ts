import { describe, expect, it } from 'vitest'
import { ipcSchemas } from '../../shared/ipc'

type IpcChannel = keyof typeof ipcSchemas

interface SchemaCase {
  channel: IpcChannel
  /** 合法样例：必须能通过 safeParse */
  valid: unknown
  /** 非法样例：缺字段 / 越界 / 错误类型都至少各来一个 */
  invalid: unknown[]
}

const SITE_INPUT = {
  name: '示例站点',
  display: '示例',
  address: 'https://example.com/api.php',
  format: 'xml',
  remark: '',
  onlineSearch: true,
  disabled: false,
  adult: false
}

const BINDING_ITEM = { siteId: 'site-1', siteCategoryId: 'sc-1' }

const NETWORK_SETTINGS = {
  mode: 'custom',
  type: 'http',
  host: '127.0.0.1',
  port: 7897,
  authEnabled: false,
  username: '',
  password: '',
  testUrl: 'https://www.google.com'
}

const CASES: SchemaCase[] = [
  {
    channel: 'sites:add',
    valid: SITE_INPUT,
    invalid: [
      {},
      { ...SITE_INPUT, name: '' },
      { ...SITE_INPUT, name: 'x'.repeat(61) },
      { ...SITE_INPUT, address: 123 },
      { ...SITE_INPUT, format: 'rss' }
    ]
  },
  {
    channel: 'sites:update',
    valid: { id: 'site-1', input: SITE_INPUT },
    invalid: [{ id: 'site-1' }, { id: '', input: SITE_INPUT }, { id: 'site-1', input: {} }]
  },
  {
    channel: 'sites:remove',
    valid: { id: 'site-1' },
    invalid: [{}, { id: '' }, { id: 1 }]
  },
  {
    channel: 'categories:create',
    valid: { name: '电影', parentId: null, adult: false },
    invalid: [{}, { name: '' }, { name: 'x'.repeat(41) }, { name: '电影', adult: 'yes' }]
  },
  {
    channel: 'categories:update',
    valid: { id: 'cat-1', input: { name: '动作片', parentId: 'cat-0' } },
    invalid: [
      { id: 'cat-1' },
      { id: 'cat-1', input: { name: '' } },
      { id: '', input: { name: '动作片' } }
    ]
  },
  {
    channel: 'categories:remove',
    valid: { id: 'cat-1' },
    invalid: [{}, { id: '' }]
  },
  {
    channel: 'categories:move',
    valid: { id: 'cat-1', targetId: 'cat-2', placement: 'inside' },
    invalid: [
      { id: 'cat-1', targetId: 'cat-2' },
      { id: 'cat-1', targetId: 'cat-2', placement: 'under' },
      { id: 'cat-1', targetId: 2, placement: 'before' }
    ]
  },
  {
    channel: 'categories:setVisible',
    valid: { id: 'cat-1', visible: false },
    invalid: [{ id: 'cat-1' }, { id: 'cat-1', visible: 'no' }]
  },
  {
    channel: 'categories:setAdult',
    valid: { id: 'cat-1', adult: true },
    invalid: [{ id: 'cat-1' }, { id: 'cat-1', adult: 1 }]
  },
  {
    channel: 'bindings:bind',
    valid: { items: [BINDING_ITEM], categoryId: 'cat-1' },
    invalid: [
      { items: [], categoryId: 'cat-1' },
      { items: [BINDING_ITEM] },
      { items: [{ siteId: 'site-1' }], categoryId: 'cat-1' }
    ]
  },
  {
    channel: 'bindings:unbind',
    valid: { items: [BINDING_ITEM] },
    invalid: [{ items: [] }, { items: BINDING_ITEM }, { items: [{ siteId: 'site-1' }] }]
  },
  {
    channel: 'settings:setAllowAdult',
    valid: { value: true },
    invalid: [{}, { value: 'true' }, { value: 1 }]
  },
  {
    channel: 'settings:setNetwork',
    valid: NETWORK_SETTINGS,
    invalid: [
      { ...NETWORK_SETTINGS, mode: 'proxy' },
      { ...NETWORK_SETTINGS, type: 'https' },
      { ...NETWORK_SETTINGS, port: 70000 },
      { ...NETWORK_SETTINGS, port: '7897' },
      { mode: 'off' }
    ]
  },
  {
    channel: 'settings:setDownloadNightOnly',
    valid: { value: true },
    invalid: [{}, { value: 'true' }, { value: 1 }]
  },
  {
    channel: 'settings:setDownloadCleanup',
    valid: { enabled: true, maxAgeDays: 30, maxBytes: 1024 ** 3 },
    invalid: [{ enabled: 'yes' }, { maxAgeDays: -1 }, { maxBytes: -1 }, { maxAgeDays: 3651 }]
  },
  {
    channel: 'settings:setCacheLimits',
    valid: { enabled: false, maxBytes: 5 * 1024 ** 3, maxAgeDays: 180 },
    invalid: [{ enabled: 0 }, { maxBytes: -1 }, { maxAgeDays: 3651 }]
  },
  {
    channel: 'downloads:cache',
    valid: { videoId: 1, sourceId: 2, lineIndex: 0, episodeIndexes: [0, 1, 2] },
    invalid: [
      { videoId: 0, sourceId: 2, lineIndex: 0, episodeIndexes: [0] },
      { videoId: 1, sourceId: 2, lineIndex: -1, episodeIndexes: [0] },
      { videoId: 1, sourceId: 2, lineIndex: 0, episodeIndexes: [] },
      { videoId: 1, sourceId: 2, lineIndex: 0, episodeIndexes: [0.5] }
    ]
  },
  {
    channel: 'downloads:remove',
    valid: { ids: ['rec-1', 'rec-2'], deleteFiles: true },
    invalid: [{ ids: 'rec-1' }, { ids: [123] }, { ids: [''], deleteFiles: 'yes' }]
  },
  {
    channel: 'downloads:setPath',
    valid: { path: 'D:\\Downloads\\映盒影院' },
    invalid: [{ path: '' }, { path: 123 }, {}]
  },
  {
    channel: 'downloads:pause',
    valid: { id: 'rec-1' },
    invalid: [{ id: '' }, { id: 1 }, {}]
  },
  {
    channel: 'downloads:resume',
    valid: { id: 'rec-1' },
    invalid: [{ id: '' }, {}]
  },
  {
    channel: 'videos:update',
    valid: { videoId: 1, patch: { note: '更新至第 2 集', adult: true } },
    invalid: [
      { videoId: 0, patch: {} },
      { videoId: 1, patch: { note: 'x'.repeat(201) } },
      { videoId: 1, patch: { hidden: 'yes' } }
    ]
  },
  {
    channel: 'watch:progress',
    valid: {
      videoId: 1,
      sourceId: 2,
      lineIndex: 0,
      episodeIndex: 0,
      episodeName: '第 1 集',
      position: 12.5,
      duration: 1440,
      token: 3,
      reset: false,
      finished: false
    },
    invalid: [
      { videoId: 1, sourceId: 2, lineIndex: 0, episodeIndex: 0, position: 1 },
      { videoId: 0, sourceId: 2, lineIndex: 0, episodeIndex: 0, position: 1, duration: 2 },
      { videoId: 1, sourceId: 2, lineIndex: 0, episodeIndex: 0, position: -1, duration: 2 },
      { videoId: 1, sourceId: 2, lineIndex: 0, episodeIndex: 0, position: 1, duration: 2, token: 0 }
    ]
  },
  {
    channel: 'favorites:toggle',
    valid: { videoId: 1 },
    invalid: [{}, { videoId: 0 }, { videoId: 1.5 }]
  },
  {
    channel: 'backup:restore',
    valid: { id: 'backup-1.json' },
    invalid: [{}, { id: '' }, { path: '' }, { id: 1 }]
  },
  {
    channel: 'player:open',
    valid: {
      videoId: 1,
      sourceId: 2,
      lineIndex: 0,
      episodeIndex: 0,
      title: '示例视频',
      episodeName: '第 1 集',
      startTime: 12.5
    },
    invalid: [
      {},
      { videoId: 0 },
      { videoId: 1, title: 'x'.repeat(501) },
      { videoId: 1, startTime: -1 }
    ]
  }
]

describe('IPC 入参 schema', () => {
  it('覆盖全部迁移通道', () => {
    expect(new Set(CASES.map((item) => item.channel))).toEqual(new Set(Object.keys(ipcSchemas)))
  })

  for (const { channel, valid, invalid } of CASES) {
    describe(channel, () => {
      it('接受合法入参', () => {
        expect(ipcSchemas[channel].safeParse(valid).success).toBe(true)
      })

      invalid.forEach((sample, index) => {
        it(`拒绝非法入参 #${index + 1}`, () => {
          expect(ipcSchemas[channel].safeParse(sample).success).toBe(false)
        })
      })
    })
  }
})
