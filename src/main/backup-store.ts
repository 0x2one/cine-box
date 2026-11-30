import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats
} from 'fs'
import { basename, dirname, join, resolve } from 'path'
import type { DatabaseSync } from 'node:sqlite'
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  countsOf,
  parseBackup,
  timestamp,
  totalOf,
  type BackupCounts,
  type BackupData,
  type BackupDocument,
  type BackupError,
  type BindingRow,
  type FavoriteRow,
  type ScheduleRow,
  type SiteCategoryRow,
  type SiteRow,
  type VideoCategoryRow
} from './backup-parse'
import { inTransaction, openDatabase } from './database'

export type { BackupCounts, BackupError } from './backup-parse'

/** 备份目录（与数据库同级），文件是明文 JSON，方便分享与跨版本恢复 */
const BACKUP_DIR = 'Backups'
const FILE_PREFIX = 'cine-box-backup-'
const FILE_SUFFIX = '.json'
/** 单个备份文件上限，避免误选超大文件把主进程读爆 */
const MAX_FILE_SIZE = 8 * 1024 * 1024
/** 备份文件名只允许这些字符，恢复 / 删除时挡住路径穿越 */
const SAFE_ID = /^[A-Za-z0-9._-]+\.json$/

/** 一条备份记录：磁盘上的一个 JSON 文件 */
export interface BackupRecord {
  /** 备份文件名，同时作为记录 ID */
  id: string
  /** 生成备份的时间，ISO 8601 */
  createdAt: string
  /** 生成备份时的应用版本 */
  appVersion: string
  /** 文件大小（字节） */
  size: number
  counts: BackupCounts
  /** 恢复前自动生成的安全备份 */
  auto: boolean
}

export interface BackupListResult {
  /** 备份目录绝对路径 */
  directory: string
  records: BackupRecord[]
}

export interface BackupCreateResult {
  ok: boolean
  error?: BackupError
  record?: BackupRecord
}

export interface BackupRemoveResult {
  ok: boolean
}

export interface BackupExportResult {
  ok: boolean
  canceled?: boolean
  error?: BackupError
  /** 用户选择的目标路径 */
  path?: string
}

export interface BackupPickResult {
  ok: boolean
  canceled?: boolean
  error?: BackupError
  /** 用户选中的文件绝对路径，确认恢复时原样传回 */
  path?: string
  record?: BackupRecord
}

export interface BackupRestoreResult {
  ok: boolean
  error?: BackupError
  /** 备份里的数据量，用于恢复成功的提示 */
  counts?: BackupCounts
  /** 恢复前自动备份的当前数据；当前库为空时没有 */
  safety?: BackupRecord
}

export interface RestoreSource {
  /** 库内备份记录 ID */
  id?: string
  /** 自定义备份文件的绝对路径 */
  path?: string
}

export interface BackupStore {
  init: () => Promise<void>
  directory: () => string
  list: () => BackupListResult
  /** 把当前库里的站点、在线分类、本地分类与绑定关系写成一份备份 */
  create: () => BackupCreateResult
  remove: (id: string) => BackupRemoveResult
  /** 另存到用户选择的位置，便于分享 */
  exportTo: (id: string, target: string) => BackupExportResult
  /** 解析自定义文件，只读取不写库，供恢复前确认 */
  inspect: (file: string) => BackupPickResult
  /** 用备份覆盖当前数据，恢复前自动备份现状 */
  restore: (source: RestoreSource) => BackupRestoreResult
  /** 备份文件的绝对路径，不存在时返回 null */
  filePath: (id: string) => string | null
}

const SELECT_SITES = `
SELECT id, name, display, address, format, remark, online_search, disabled, adult, created_at, updated_at
FROM sites
ORDER BY created_at ASC, rowid ASC
`

const SELECT_SITE_CATEGORIES = `
SELECT id, site_id, source_id, name, created_at, updated_at
FROM site_categories
ORDER BY rowid
`

const SELECT_VIDEO_CATEGORIES = `
SELECT id, parent_id, name, sort_order, visible, adult, created_at, updated_at
FROM video_categories
ORDER BY sort_order ASC, rowid ASC
`

const SELECT_BINDINGS = `
SELECT id, site_id, site_category_id, video_category_id, created_at, updated_at
FROM category_bindings
ORDER BY rowid
`

const SELECT_SCHEDULES = `
SELECT site_id, mode, fetch_range, timing, interval_minutes, daily_time, enabled, cache_detail,
       resume_on_startup, page_size, next_run_at, last_run_at, created_at, updated_at
FROM collect_schedules
ORDER BY created_at ASC, rowid ASC
`

const SELECT_FAVORITES = `
SELECT video_key, video_id, name, created_at, seen_episode_count, seen_source_count,
       has_update, last_update_at
FROM favorites
ORDER BY created_at ASC, rowid ASC
`

const INSERT_SITE = `
INSERT INTO sites
  (id, name, display, address, format, remark, online_search, disabled, adult, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`

const INSERT_SITE_CATEGORY = `
INSERT INTO site_categories (id, site_id, source_id, name, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?)
`

const INSERT_VIDEO_CATEGORY = `
INSERT INTO video_categories (id, parent_id, name, sort_order, visible, adult, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`

const INSERT_BINDING = `
INSERT INTO category_bindings
  (id, site_id, site_category_id, video_category_id, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?)
`

const INSERT_SCHEDULE = `
INSERT INTO collect_schedules
  (site_id, mode, fetch_range, timing, interval_minutes, daily_time, enabled, cache_detail,
   resume_on_startup, page_size, next_run_at, last_run_at, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`

const INSERT_FAVORITE = `
INSERT INTO favorites
  (video_key, video_id, name, created_at, seen_episode_count, seen_source_count,
   has_update, last_update_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`

/** 导出当前库里的全部数据，列名转成 camelCase，方便分享与人工查看 */
function readState(database: DatabaseSync): BackupData {
  const sites: SiteRow[] = database
    .prepare(SELECT_SITES)
    .all()
    .map((row) => {
      const raw = row as Record<string, unknown>
      const createdAt = timestamp(raw.created_at, new Date().toISOString())
      return {
        id: String(raw.id ?? ''),
        name: String(raw.name ?? ''),
        display: String(raw.display ?? ''),
        address: String(raw.address ?? ''),
        format: raw.format === 'json' ? ('json' as const) : ('xml' as const),
        remark: String(raw.remark ?? ''),
        onlineSearch: Number(raw.online_search ?? 0) !== 0,
        disabled: Number(raw.disabled ?? 0) !== 0,
        adult: Number(raw.adult ?? 0) !== 0,
        createdAt,
        updatedAt: timestamp(raw.updated_at, createdAt)
      }
    })

  const siteCategories: SiteCategoryRow[] = database
    .prepare(SELECT_SITE_CATEGORIES)
    .all()
    .map((row) => {
      const raw = row as Record<string, unknown>
      const createdAt = timestamp(raw.created_at, new Date().toISOString())
      return {
        id: String(raw.id ?? ''),
        siteId: String(raw.site_id ?? ''),
        sourceId: String(raw.source_id ?? ''),
        name: String(raw.name ?? ''),
        createdAt,
        updatedAt: timestamp(raw.updated_at, createdAt)
      }
    })

  const categories: VideoCategoryRow[] = database
    .prepare(SELECT_VIDEO_CATEGORIES)
    .all()
    .map((row) => {
      const raw = row as Record<string, unknown>
      const createdAt = timestamp(raw.created_at, new Date().toISOString())
      return {
        id: String(raw.id ?? ''),
        parentId: typeof raw.parent_id === 'string' && raw.parent_id ? raw.parent_id : null,
        name: String(raw.name ?? ''),
        sortOrder: Number(raw.sort_order ?? 0),
        visible: Number(raw.visible ?? 1) !== 0,
        adult: Number(raw.adult ?? 0) !== 0,
        createdAt,
        updatedAt: timestamp(raw.updated_at, createdAt)
      }
    })

  const bindings: BindingRow[] = database
    .prepare(SELECT_BINDINGS)
    .all()
    .map((row) => {
      const raw = row as Record<string, unknown>
      const createdAt = timestamp(raw.created_at, new Date().toISOString())
      return {
        id: String(raw.id ?? ''),
        siteId: String(raw.site_id ?? ''),
        siteCategoryId: String(raw.site_category_id ?? ''),
        videoCategoryId: String(raw.video_category_id ?? ''),
        createdAt,
        updatedAt: timestamp(raw.updated_at, createdAt)
      }
    })

  const schedules: ScheduleRow[] = database
    .prepare(SELECT_SCHEDULES)
    .all()
    .map((row) => {
      const raw = row as Record<string, unknown>
      const createdAt = timestamp(raw.created_at, new Date().toISOString())
      return {
        siteId: String(raw.site_id ?? ''),
        mode: raw.mode === 'full' ? ('full' as const) : ('incremental' as const),
        fetchRange:
          raw.fetch_range === '24h' || raw.fetch_range === '48h'
            ? raw.fetch_range
            : ('all' as const),
        timing:
          raw.timing === 'daily'
            ? ('daily' as const)
            : raw.timing === 'startup'
              ? ('startup' as const)
              : ('interval' as const),
        intervalMinutes: Number(raw.interval_minutes ?? 360),
        dailyTime: String(raw.daily_time ?? ''),
        enabled: Number(raw.enabled ?? 1) !== 0,
        cacheDetail: Number(raw.cache_detail ?? 0) !== 0,
        resumeOnStartup: Number(raw.resume_on_startup ?? 1) !== 0,
        pageSize: Number(raw.page_size ?? 0) || 0,
        nextRunAt: String(raw.next_run_at ?? ''),
        lastRunAt: String(raw.last_run_at ?? ''),
        createdAt,
        updatedAt: timestamp(raw.updated_at, createdAt)
      }
    })

  // 收藏：表可能还没建（老库第一次打开收藏页之前），建表语句在 favorite-store 里，
  // 这里查不到就按空收藏备份，不让整个备份失败
  const favorites: FavoriteRow[] = (() => {
    try {
      return database
        .prepare(SELECT_FAVORITES)
        .all()
        .map((row) => {
          const raw = row as Record<string, unknown>
          return {
            videoKey: String(raw.video_key ?? ''),
            videoId: Number(raw.video_id ?? 0),
            name: String(raw.name ?? ''),
            createdAt: timestamp(raw.created_at, new Date().toISOString()),
            seenEpisodeCount: Number(raw.seen_episode_count ?? 0),
            seenSourceCount: Number(raw.seen_source_count ?? 0),
            hasUpdate: Number(raw.has_update ?? 0) !== 0,
            lastUpdateAt: String(raw.last_update_at ?? '')
          }
        })
        .filter((row) => row.videoKey !== '')
    } catch {
      return []
    }
  })()

  return { sites, siteCategories, categories, bindings, schedules, favorites }
}

/** 自引用外键要求父分类先插入，按层级从浅到深写入 */
function orderByDepth(rows: VideoCategoryRow[]): VideoCategoryRow[] {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const depths = new Map<string, number>()
  const measure = (id: string): number => {
    const cached = depths.get(id)
    if (cached !== undefined) return cached
    const parentId = byId.get(id)?.parentId ?? null
    const value = parentId && byId.has(parentId) ? measure(parentId) + 1 : 0
    depths.set(id, value)
    return value
  }
  return rows
    .map((row) => ({ row, depth: measure(row.id) }))
    .sort((left, right) => left.depth - right.depth)
    .map((item) => item.row)
}

/** 整体覆盖：先清空五张表，再按外键顺序写回，失败时由事务回滚 */
function applyState(database: DatabaseSync, data: BackupData): void {
  inTransaction(database, (tx) => {
    tx.exec('DELETE FROM collect_schedules')
    tx.exec('DELETE FROM category_bindings')
    tx.exec('DELETE FROM site_categories')
    tx.exec('DELETE FROM video_categories')
    tx.exec('DELETE FROM sites')
    // 收藏只覆盖自己这张表；观看进度是设备本地数据，恢复备份不会动它
    try {
      tx.exec('DELETE FROM favorites')
    } catch {
      // 极老的库还没建这张表：跳过（下面的插入同样会被跳过）
    }

    const insertSite = tx.prepare(INSERT_SITE)
    for (const row of data.sites) {
      insertSite.run(
        row.id,
        row.name,
        row.display,
        row.address,
        row.format,
        row.remark,
        row.onlineSearch ? 1 : 0,
        row.disabled ? 1 : 0,
        row.adult ? 1 : 0,
        row.createdAt,
        row.updatedAt
      )
    }

    const insertSchedule = tx.prepare(INSERT_SCHEDULE)
    for (const row of data.schedules) {
      insertSchedule.run(
        row.siteId,
        row.mode,
        row.fetchRange,
        row.timing,
        row.intervalMinutes,
        row.dailyTime,
        row.enabled ? 1 : 0,
        row.cacheDetail ? 1 : 0,
        row.resumeOnStartup ? 1 : 0,
        row.pageSize,
        row.nextRunAt,
        row.lastRunAt,
        row.createdAt,
        row.updatedAt
      )
    }

    const insertSiteCategory = tx.prepare(INSERT_SITE_CATEGORY)
    for (const row of data.siteCategories) {
      insertSiteCategory.run(
        row.id,
        row.siteId,
        row.sourceId,
        row.name,
        row.createdAt,
        row.updatedAt
      )
    }

    const insertCategory = tx.prepare(INSERT_VIDEO_CATEGORY)
    for (const row of orderByDepth(data.categories)) {
      insertCategory.run(
        row.id,
        row.parentId,
        row.name,
        row.sortOrder,
        row.visible ? 1 : 0,
        row.adult ? 1 : 0,
        row.createdAt,
        row.updatedAt
      )
    }

    const insertBinding = tx.prepare(INSERT_BINDING)
    for (const row of data.bindings) {
      insertBinding.run(
        row.id,
        row.siteId,
        row.siteCategoryId,
        row.videoCategoryId,
        row.createdAt,
        row.updatedAt
      )
    }

    const insertFavorite = tx.prepare(INSERT_FAVORITE)
    for (const row of data.favorites) {
      insertFavorite.run(
        row.videoKey,
        row.videoId,
        row.name,
        row.createdAt,
        row.seenEpisodeCount,
        row.seenSourceCount,
        row.hasUpdate ? 1 : 0,
        row.lastUpdateAt
      )
    }
  })
}

function stamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function recordOf(id: string, document: BackupDocument, size: number): BackupRecord {
  return {
    id,
    createdAt: document.createdAt,
    appVersion: document.appVersion,
    size,
    counts: document.counts,
    auto: id.includes('-auto')
  }
}

type ReadResult =
  { ok: true; document: BackupDocument; size: number } | { ok: false; error: BackupError }

function readDocument(file: string): ReadResult {
  let stats: Stats
  try {
    stats = statSync(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ok: false, error: code === 'ENOENT' ? 'NOT_FOUND' : 'READ_FAILED' }
  }
  if (!stats.isFile() || stats.size > MAX_FILE_SIZE) return { ok: false, error: 'INVALID' }

  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { ok: false, error: 'READ_FAILED' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: 'INVALID' }
  }
  const parsed = parseBackup(raw)
  if (!parsed.ok) return parsed
  return { ok: true, document: parsed.document, size: stats.size }
}

/**
 * 站点 / 分类 / 绑定关系的备份与恢复，文件存放在数据库同级的 Backups 目录。
 * 备份是明文 JSON（格式标记 + 版本 + 四张表的数据），可以复制给别人导入；
 * 恢复是整体覆盖，写库前会自动为当前数据生成一份安全备份。
 */
export function createBackupStore(file: string, appVersion: string): BackupStore {
  const directory = join(dirname(file), BACKUP_DIR)

  function ensureDirectory(): void {
    mkdirSync(directory, { recursive: true })
  }

  function filePath(id: string): string | null {
    const name = typeof id === 'string' ? id : ''
    if (!SAFE_ID.test(name)) return null
    const target = join(directory, name)
    return existsSync(target) ? target : null
  }

  /** 备份文件名带时间戳，同一秒重复备份时补序号 */
  function uniqueId(createdAt: string, auto: boolean): string {
    const base = `${FILE_PREFIX}${stamp(new Date(createdAt))}${auto ? '-auto' : ''}`
    let name = `${base}${FILE_SUFFIX}`
    let index = 2
    while (existsSync(join(directory, name))) {
      name = `${base}-${index}${FILE_SUFFIX}`
      index += 1
    }
    return name
  }

  function writeDocument(document: BackupDocument, auto: boolean): BackupRecord {
    ensureDirectory()
    const id = uniqueId(document.createdAt, auto)
    const target = join(directory, id)
    // 先写临时文件再改名，写入过程中崩溃不会留下半截备份
    const temp = `${target}.tmp`
    writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    renameSync(temp, target)
    return recordOf(id, document, statSync(target).size)
  }

  /** 读取当前库并落盘，数据为空时返回 null（不产生空备份） */
  function snapshot(database: DatabaseSync, auto: boolean): BackupRecord | null {
    const data = readState(database)
    const counts = countsOf(data)
    if (totalOf(counts) === 0) return null
    return writeDocument(
      {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        appVersion,
        createdAt: new Date().toISOString(),
        counts,
        data
      },
      auto
    )
  }

  function list(): BackupListResult {
    let names: string[]
    try {
      ensureDirectory()
      names = readdirSync(directory)
    } catch {
      return { directory, records: [] }
    }
    const records: BackupRecord[] = []
    for (const name of names) {
      if (!SAFE_ID.test(name)) continue
      const parsed = readDocument(join(directory, name))
      if (!parsed.ok) continue
      records.push(recordOf(name, parsed.document, parsed.size))
    }
    records.sort(
      (left, right) =>
        Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id.localeCompare(left.id)
    )
    return { directory, records }
  }

  function create(): BackupCreateResult {
    let database: DatabaseSync
    try {
      database = openDatabase(file)
    } catch {
      return { ok: false, error: 'WRITE_FAILED' }
    }
    try {
      const record = snapshot(database, false)
      if (!record) return { ok: false, error: 'EMPTY' }
      return { ok: true, record }
    } catch {
      return { ok: false, error: 'WRITE_FAILED' }
    }
  }

  function remove(id: string): BackupRemoveResult {
    const target = filePath(id)
    if (!target) return { ok: false }
    try {
      rmSync(target, { force: true })
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  function exportTo(id: string, target: string): BackupExportResult {
    const source = filePath(id)
    if (!source) return { ok: false, error: 'NOT_FOUND' }
    const destination = typeof target === 'string' ? target.trim() : ''
    if (!destination) return { ok: false, error: 'WRITE_FAILED' }
    // 目标就是备份目录里的同一份文件时不必复制
    if (resolve(destination) === resolve(source)) return { ok: true, path: source }
    try {
      mkdirSync(dirname(destination), { recursive: true })
      copyFileSync(source, destination)
      return { ok: true, path: destination }
    } catch {
      return { ok: false, error: 'WRITE_FAILED' }
    }
  }

  function inspect(target: string): BackupPickResult {
    const source = typeof target === 'string' ? target.trim() : ''
    if (!source) return { ok: false, error: 'INVALID' }
    const parsed = readDocument(source)
    if (!parsed.ok) return { ok: false, error: parsed.error }
    return {
      ok: true,
      path: source,
      record: recordOf(basename(source), parsed.document, parsed.size)
    }
  }

  function restore(source: RestoreSource): BackupRestoreResult {
    const custom = typeof source?.path === 'string' ? source.path.trim() : ''
    const target = custom || filePath(String(source?.id ?? ''))
    if (!target) return { ok: false, error: 'NOT_FOUND' }

    const parsed = readDocument(target)
    if (!parsed.ok) return { ok: false, error: parsed.error }

    let database: DatabaseSync
    try {
      database = openDatabase(file)
    } catch {
      return { ok: false, error: 'READ_FAILED' }
    }

    // 恢复是覆盖式写入，先把现状存一份，用户后悔时还能找回
    let safety: BackupRecord | null
    try {
      safety = snapshot(database, true)
    } catch {
      return { ok: false, error: 'WRITE_FAILED' }
    }

    try {
      applyState(database, parsed.document.data)
    } catch {
      return { ok: false, error: 'INVALID' }
    }
    return {
      ok: true,
      counts: parsed.document.counts,
      ...(safety ? { safety } : {})
    }
  }

  return {
    init: async () => {
      try {
        ensureDirectory()
      } catch {
        // 目录不可用时由具体操作报错，初始化不阻塞应用启动
      }
    },
    directory: () => directory,
    list,
    create,
    remove,
    exportTo,
    inspect,
    restore,
    filePath
  }
}
