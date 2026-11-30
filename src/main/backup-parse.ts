/**
 * 备份文件的解析与校验：纯函数，不碰 fs / sqlite / electron，便于单独验证。
 * 备份格式与 `backup-store.ts` 里写盘的那一份完全一致（格式标记 + 版本 + 数据表）。
 */

import { isValidDailyTime } from './schedule-time'

/** 备份文件的格式标记与版本，恢复时用来识别与兼容 */
export const BACKUP_FORMAT = 'cine-box-backup'
/**
 * 版本 2：增加 collect_schedules；版本 1 备份按空计划恢复。
 * 版本 3：增加 favorites（收藏）；旧备份按空收藏恢复。
 * 观看进度（playback_progress）是设备本地数据，**不进备份**，恢复时也不会动它。
 */
export const BACKUP_VERSION = 3

export interface BackupCounts {
  sites: number
  siteCategories: number
  categories: number
  bindings: number
  schedules: number
  /** 收藏（A-06）；旧备份没有这一项时为 0 */
  favorites: number
}

export interface SiteRow {
  id: string
  name: string
  display: string
  address: string
  format: 'xml' | 'json'
  remark: string
  /** 是否支持在线检索；旧备份没有该字段时按关闭处理 */
  onlineSearch: boolean
  /** 是否禁用；旧备份没有该字段时按启用处理 */
  disabled: boolean
  /** 是否 18+ 站点；旧备份没有该字段时按普通站点处理 */
  adult: boolean
  createdAt: string
  updatedAt: string
}

export interface SiteCategoryRow {
  id: string
  siteId: string
  sourceId: string
  name: string
  createdAt: string
  updatedAt: string
}

export interface VideoCategoryRow {
  id: string
  parentId: string | null
  name: string
  sortOrder: number
  /** 展示端是否显示；旧备份没有该字段时按显示处理 */
  visible: boolean
  /** 是否 18+ 分类；旧备份没有该字段时按普通分类处理 */
  adult: boolean
  createdAt: string
  updatedAt: string
}

export interface BindingRow {
  id: string
  siteId: string
  siteCategoryId: string
  videoCategoryId: string
  createdAt: string
  updatedAt: string
}

export interface ScheduleRow {
  siteId: string
  mode: 'incremental' | 'full'
  fetchRange: 'all' | '24h' | '48h'
  timing: 'interval' | 'daily' | 'startup'
  intervalMinutes: number
  dailyTime: string
  enabled: boolean
  cacheDetail: boolean
  /** 应用启动时继续上次被打断的采集；旧备份缺这个字段按开处理 */
  resumeOnStartup: boolean
  /** 保存计划时探测到的真实每页条数；0 = 未知（旧备份） */
  pageSize: number
  nextRunAt: string
  lastRunAt: string
  createdAt: string
  updatedAt: string
}

export interface BackupData {
  sites: SiteRow[]
  siteCategories: SiteCategoryRow[]
  categories: VideoCategoryRow[]
  bindings: BindingRow[]
  schedules: ScheduleRow[]
  /** 收藏（A-06）：按 video_key 稳定键存，与缓存 id 无关 */
  favorites: FavoriteRow[]
}

export interface FavoriteRow {
  videoKey: string
  videoId: number
  name: string
  createdAt: string
  seenEpisodeCount: number
  seenSourceCount: number
  hasUpdate: boolean
  lastUpdateAt: string
}

export interface BackupDocument {
  format: string
  version: number
  appVersion: string
  createdAt: string
  counts: BackupCounts
  data: BackupData
}

export type BackupError =
  'EMPTY' | 'INVALID' | 'UNSUPPORTED' | 'NOT_FOUND' | 'READ_FAILED' | 'WRITE_FAILED'

export type ParseResult = { ok: true; document: BackupDocument } | { ok: false; error: BackupError }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 必填字符串：空串 / 非字符串 / 超长都按无效处理，备份由本应用生成，正常不会超长 */
function requiredText(value: unknown, max = 256): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > max) return null
  return text
}

/** 可选字符串：缺省与 null 都当空串 */
export function optionalText(value: unknown, max = 1000): string {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

/** 时间戳：解析不了就用兜底值，避免列表出现无效时间 */
export function timestamp(value: unknown, fallback: string): string {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value
  return fallback
}

export function countsOf(data: BackupData): BackupCounts {
  return {
    sites: data.sites.length,
    siteCategories: data.siteCategories.length,
    categories: data.categories.length,
    bindings: data.bindings.length,
    schedules: data.schedules.length,
    favorites: data.favorites.length
  }
}

export function totalOf(counts: BackupCounts): number {
  return (
    counts.sites +
    counts.siteCategories +
    counts.categories +
    counts.bindings +
    counts.schedules +
    counts.favorites
  )
}

function invalid(): { ok: false; error: BackupError } {
  return { ok: false, error: 'INVALID' }
}

function parseSites(value: unknown): SiteRow[] | null {
  if (!Array.isArray(value)) return null
  const rows: SiteRow[] = []
  const ids = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) return null
    const id = requiredText(item.id, 64)
    const name = requiredText(item.name, 200)
    const address = requiredText(item.address, 2048)
    const format = item.format === 'json' ? 'json' : item.format === 'xml' ? 'xml' : null
    if (!id || !name || !address || !format || ids.has(id)) return null
    ids.add(id)
    const createdAt = timestamp(item.createdAt, new Date().toISOString())
    rows.push({
      id,
      name,
      display: optionalText(item.display, 200),
      address,
      format,
      remark: optionalText(item.remark),
      // 旧备份没有这个字段：按「不支持在线检索」恢复
      onlineSearch: item.onlineSearch === true,
      // 旧备份没有这个字段：按「启用」恢复
      disabled: item.disabled === true,
      // 旧备份没有这个字段：按普通站点恢复
      adult: item.adult === true,
      createdAt,
      updatedAt: timestamp(item.updatedAt, createdAt)
    })
  }
  return rows
}

function parseSiteCategories(value: unknown, siteIds: Set<string>): SiteCategoryRow[] | null {
  if (!Array.isArray(value)) return null
  const rows: SiteCategoryRow[] = []
  const ids = new Set<string>()
  const pairs = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) return null
    const id = requiredText(item.id, 64)
    const siteId = requiredText(item.siteId, 64)
    const sourceId = requiredText(item.sourceId, 128)
    const name = requiredText(item.name, 200)
    if (!id || !siteId || !sourceId || !name || ids.has(id) || !siteIds.has(siteId)) return null
    // 同一个站点内来源 ID 唯一，与库里的唯一约束保持一致
    const pair = `${siteId}\u0000${sourceId}`
    if (pairs.has(pair)) return null
    ids.add(id)
    pairs.add(pair)
    const createdAt = timestamp(item.createdAt, new Date().toISOString())
    rows.push({
      id,
      siteId,
      sourceId,
      name,
      createdAt,
      updatedAt: timestamp(item.updatedAt, createdAt)
    })
  }
  return rows
}

function parseVideoCategories(value: unknown): VideoCategoryRow[] | null {
  if (!Array.isArray(value)) return null
  const rows: VideoCategoryRow[] = []
  const parents = new Map<string, string | null>()
  for (const item of value) {
    if (!isRecord(item)) return null
    const id = requiredText(item.id, 64)
    const name = requiredText(item.name, 200)
    const parentId =
      item.parentId === null || item.parentId === undefined ? null : requiredText(item.parentId, 64)
    if (!id || !name || parents.has(id) || parentId === id) return null
    // 旧备份没有 visible（默认显示），有的话必须是布尔值，否则说明文件被改坏了
    if (item.visible !== undefined && typeof item.visible !== 'boolean') return null
    // 18+ 标记同理：老备份没有就按普通分类恢复
    if (item.adult !== undefined && typeof item.adult !== 'boolean') return null
    const createdAt = timestamp(item.createdAt, new Date().toISOString())
    parents.set(id, parentId)
    rows.push({
      id,
      parentId,
      name,
      sortOrder:
        typeof item.sortOrder === 'number' && Number.isFinite(item.sortOrder) ? item.sortOrder : 0,
      visible: item.visible !== false,
      adult: item.adult === true,
      createdAt,
      updatedAt: timestamp(item.updatedAt, createdAt)
    })
  }
  // 父分类必须存在，且任何一条父链都不能成环：一次遍历标记「走到过根」即可
  const resolved = new Set<string>()
  for (const id of parents.keys()) {
    if (resolved.has(id)) continue
    const path: string[] = []
    const visiting = new Set<string>()
    let cursor: string | null = id
    while (cursor) {
      if (resolved.has(cursor)) break
      if (visiting.has(cursor)) return null
      visiting.add(cursor)
      path.push(cursor)
      const parentId = parents.get(cursor)
      if (parentId === undefined) return null
      cursor = parentId
    }
    for (const node of path) resolved.add(node)
  }
  return rows
}

function parseBindings(
  value: unknown,
  siteIds: Set<string>,
  siteCategoryOwners: Map<string, string>,
  categoryIds: Set<string>
): BindingRow[] | null {
  if (!Array.isArray(value)) return null
  const rows: BindingRow[] = []
  const ids = new Set<string>()
  const pairs = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) return null
    const id = requiredText(item.id, 64)
    const siteId = requiredText(item.siteId, 64)
    const siteCategoryId = requiredText(item.siteCategoryId, 64)
    const videoCategoryId = requiredText(item.videoCategoryId, 64)
    if (!id || !siteId || !siteCategoryId || !videoCategoryId || ids.has(id)) return null
    if (!siteIds.has(siteId)) return null
    // 在线分类必须真的属于这个站点，否则恢复后两列对不上
    if (siteCategoryOwners.get(siteCategoryId) !== siteId) return null
    if (!categoryIds.has(videoCategoryId)) return null
    // 一条在线分类最多绑一个本地分类
    const pair = `${siteId}\u0000${siteCategoryId}`
    if (pairs.has(pair)) return null
    ids.add(id)
    pairs.add(pair)
    const createdAt = timestamp(item.createdAt, new Date().toISOString())
    rows.push({
      id,
      siteId,
      siteCategoryId,
      videoCategoryId,
      createdAt,
      updatedAt: timestamp(item.updatedAt, createdAt)
    })
  }
  return rows
}

/** 定时采集计划：站点必须存在；旧备份（版本 1）没有该数组时按空计划处理 */
function parseSchedules(value: unknown, siteIds: Set<string>): ScheduleRow[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const rows: ScheduleRow[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) return null
    const siteId = requiredText(item.siteId, 64)
    if (!siteId || !siteIds.has(siteId) || seen.has(siteId)) return null
    const mode = item.mode === 'incremental' || item.mode === 'full' ? item.mode : null
    const fetchRange =
      item.fetchRange === 'all' || item.fetchRange === '24h' || item.fetchRange === '48h'
        ? item.fetchRange
        : null
    const interval = Number(item.intervalMinutes)
    if (!mode || !fetchRange || !Number.isFinite(interval) || interval < 5) return null
    if (mode === 'full' && fetchRange !== 'all') return null
    if (typeof item.enabled !== 'boolean') return null
    // 旧备份没有 cacheDetail / timing / resumeOnStartup，按关闭、按间隔、按开处理
    const cacheDetail = item.cacheDetail === true
    const timing =
      item.timing === 'daily' ? 'daily' : item.timing === 'startup' ? 'startup' : 'interval'
    const dailyTime = timing === 'daily' ? (requiredText(item.dailyTime, 5) ?? '') : ''
    if (timing === 'daily' && !isValidDailyTime(dailyTime)) return null
    const createdAt = timestamp(item.createdAt, new Date().toISOString())
    // 旧备份没有 pageSize，按未知（0）处理，采集时用默认 100
    const pageSizeRaw = Number(item.pageSize)
    const pageSize =
      Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(Math.floor(pageSizeRaw), 100) : 0
    seen.add(siteId)
    rows.push({
      siteId,
      mode,
      fetchRange,
      timing,
      intervalMinutes: Math.min(Math.floor(interval), 10080),
      dailyTime,
      enabled: item.enabled,
      cacheDetail,
      resumeOnStartup: item.resumeOnStartup !== false,
      pageSize,
      nextRunAt: optionalText(item.nextRunAt, 40),
      lastRunAt: optionalText(item.lastRunAt, 40),
      createdAt,
      updatedAt: timestamp(item.updatedAt, createdAt)
    })
  }
  return rows
}

/** 收藏：旧备份（版本 1 / 2）没有该数组时按空收藏处理 */
function parseFavorites(value: unknown): FavoriteRow[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const rows: FavoriteRow[] = []
  const keys = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) return null
    const videoKey = requiredText(item.videoKey, 400)
    const name = requiredText(item.name, 200)
    if (!videoKey || !name || keys.has(videoKey)) return null
    const videoId = Number(item.videoId)
    if (!Number.isInteger(videoId) || videoId <= 0) return null
    const createdAt = timestamp(item.createdAt, new Date().toISOString())
    keys.add(videoKey)
    rows.push({
      videoKey,
      videoId,
      name,
      createdAt,
      seenEpisodeCount: Math.max(0, Math.floor(Number(item.seenEpisodeCount) || 0)),
      seenSourceCount: Math.max(0, Math.floor(Number(item.seenSourceCount) || 0)),
      hasUpdate: item.hasUpdate === true,
      lastUpdateAt: optionalText(item.lastUpdateAt, 40)
    })
  }
  return rows
}

/** 校验整份备份；任何一行对不上都拒绝，避免只恢复一半数据 */
export function parseBackup(raw: unknown): ParseResult {
  if (!isRecord(raw) || raw.format !== BACKUP_FORMAT) return invalid()
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
    return invalid()
  }
  if (raw.version > BACKUP_VERSION) return { ok: false, error: 'UNSUPPORTED' }
  if (!isRecord(raw.data)) return invalid()

  const sites = parseSites(raw.data.sites)
  if (!sites) return invalid()
  const siteIds = new Set(sites.map((row) => row.id))
  const siteCategories = parseSiteCategories(raw.data.siteCategories, siteIds)
  if (!siteCategories) return invalid()
  const categories = parseVideoCategories(raw.data.categories)
  if (!categories) return invalid()
  const bindings = parseBindings(
    raw.data.bindings,
    siteIds,
    new Map(siteCategories.map((row) => [row.id, row.siteId])),
    new Set(categories.map((row) => row.id))
  )
  if (!bindings) return invalid()
  const schedules = parseSchedules(raw.data.schedules, siteIds)
  if (!schedules) return invalid()
  const favorites = parseFavorites(raw.data.favorites)
  if (!favorites) return invalid()

  const data: BackupData = { sites, siteCategories, categories, bindings, schedules, favorites }
  const createdAt = timestamp(raw.createdAt, new Date().toISOString())
  return {
    ok: true,
    document: {
      format: BACKUP_FORMAT,
      version: raw.version,
      appVersion: optionalText(raw.appVersion, 40),
      createdAt,
      counts: countsOf(data),
      data
    }
  }
}
