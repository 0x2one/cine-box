import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addColumnIfMissing,
  columnExists,
  readUserVersion,
  runMigrations,
  tableExists,
  type Migration
} from '../migrations'
import { migrateBusinessDatabase } from '../migrations/business'

/** 一套最小的演示迁移：建表 + 补列，写法和业务库基线一样（都幂等、可重入） */
function demoMigrations(): Migration[] {
  return [
    {
      version: 1,
      name: '建表',
      up: (db): void => {
        db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)')
      }
    },
    {
      version: 2,
      name: '补列',
      up: (db): void => {
        addColumnIfMissing(db, 'notes', 'body', "TEXT NOT NULL DEFAULT ''")
      }
    }
  ]
}

function memoryDatabase(): DatabaseSync {
  return new DatabaseSync(':memory:')
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return db
    .prepare('SELECT name FROM pragma_table_info(?)')
    .all(table)
    .map((row) => String((row as Record<string, unknown>).name ?? ''))
}

afterEach((): void => {
  vi.restoreAllMocks()
})

describe('runMigrations', (): void => {
  it('新库从 0 升到最新版本，只跑一次', (): void => {
    const db = memoryDatabase()
    const result = runMigrations(db, demoMigrations(), 'test')

    expect(result).toEqual({ from: 0, to: 2, applied: [1, 2] })
    expect(readUserVersion(db)).toBe(2)
    expect(tableExists(db, 'notes')).toBe(true)
    expect(columnExists(db, 'notes', 'body')).toBe(true)
    db.close()
  })

  it('再跑一次是 no-op（applied 为空，版本不变）', (): void => {
    const db = memoryDatabase()
    runMigrations(db, demoMigrations(), 'test')

    const again = runMigrations(db, demoMigrations(), 'test')
    expect(again).toEqual({ from: 2, to: 2, applied: [] })
    expect(readUserVersion(db)).toBe(2)
    db.close()
  })

  it('半迁移库（版本 0、部分列已存在）能补齐缺的列且不重复报错', (): void => {
    const db = memoryDatabase()
    // 半迁移库：表已经建了、body 也手工补过，但 user_version 还是 0
    db.exec(`
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT ''
)`)

    const result = runMigrations(db, demoMigrations(), 'test')
    expect(result).toEqual({ from: 0, to: 2, applied: [1, 2] })
    expect(columnExists(db, 'notes', 'body')).toBe(true)
    expect(columnNames(db, 'notes').filter((name) => name === 'body')).toHaveLength(1)
    expect(readUserVersion(db)).toBe(2)
    db.close()
  })

  it('某个迁移抛错时整体回滚、版本不前进，修好后重跑能成功', (): void => {
    const db = memoryDatabase()
    const broken: Migration[] = [
      {
        version: 1,
        name: '建表',
        up: (connection): void => {
          connection.exec('CREATE TABLE flags (id INTEGER PRIMARY KEY)')
        }
      },
      {
        version: 2,
        name: '补列（故意失败）',
        up: (connection): void => {
          connection.exec("ALTER TABLE flags ADD COLUMN label TEXT NOT NULL DEFAULT ''")
          connection.exec('CREATE TABLE should_rollback (id INTEGER PRIMARY KEY)')
          // 同一列再加一次会抛错：版本 2 里的加列 / 建表都要被回滚
          connection.exec("ALTER TABLE flags ADD COLUMN label TEXT NOT NULL DEFAULT ''")
        }
      }
    ]

    expect(() => runMigrations(db, broken, 'test')).toThrow()
    // 版本 1 已提交，保留；版本 2 的表 / 列变化与版本号全部回滚
    expect(readUserVersion(db)).toBe(1)
    expect(tableExists(db, 'flags')).toBe(true)
    expect(columnExists(db, 'flags', 'label')).toBe(false)
    expect(tableExists(db, 'should_rollback')).toBe(false)

    const fixed: Migration[] = [
      broken[0],
      {
        version: 2,
        name: '补列',
        up: (connection): void => {
          addColumnIfMissing(connection, 'flags', 'label', "TEXT NOT NULL DEFAULT ''")
        }
      }
    ]
    expect(runMigrations(db, fixed, 'test')).toEqual({ from: 1, to: 2, applied: [2] })
    expect(columnExists(db, 'flags', 'label')).toBe(true)
    expect(readUserVersion(db)).toBe(2)
    db.close()
  })

  it('库版本高于代码时不执行任何迁移，只打一条警告', (): void => {
    const db = memoryDatabase()
    db.exec('CREATE TABLE legacy (id INTEGER PRIMARY KEY)')
    db.exec('PRAGMA user_version = 9')
    const warn = vi.spyOn(console, 'warn').mockImplementation((): void => {})

    const result = runMigrations(db, demoMigrations(), 'demo')
    expect(result).toEqual({ from: 9, to: 9, applied: [] })
    expect(readUserVersion(db)).toBe(9)
    // 一条都没跑：演示迁移建的表不存在
    expect(tableExists(db, 'notes')).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('demo')
    expect(String(warn.mock.calls[0][0])).toContain('9')
    db.close()
  })
})

describe('migrateBusinessDatabase', (): void => {
  it('新库冒烟：六张业务表与关键后补列都在，重跑是 no-op', (): void => {
    const db = memoryDatabase()
    const result = migrateBusinessDatabase(db)
    expect(result).toEqual({ from: 0, to: 1, applied: [1] })
    expect(readUserVersion(db)).toBe(1)

    const tables = [
      'sites',
      'site_categories',
      'video_categories',
      'category_bindings',
      'playback_progress',
      'favorites',
      'collect_schedules'
    ]
    for (const table of tables) expect(tableExists(db, table)).toBe(true)

    for (const column of ['online_search', 'disabled', 'adult']) {
      expect(columnExists(db, 'sites', column)).toBe(true)
    }
    for (const column of ['visible', 'adult']) {
      expect(columnExists(db, 'video_categories', column)).toBe(true)
    }
    for (const column of [
      'cache_detail',
      'timing',
      'daily_time',
      'resume_on_startup',
      'page_size'
    ]) {
      expect(columnExists(db, 'collect_schedules', column)).toBe(true)
    }

    expect(migrateBusinessDatabase(db)).toEqual({ from: 1, to: 1, applied: [] })
    expect(readUserVersion(db)).toBe(1)
    db.close()
  })

  it('老业务库缺后补列时能补齐，且已有数据不丢', (): void => {
    const db = memoryDatabase()
    // 旧版站点表：没有 online_search / disabled / adult
    db.exec(`
CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  display TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'xml',
  remark TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`)
    db.exec(
      "INSERT INTO sites (id, name, address, created_at, updated_at) VALUES ('s1', '站点', 'https://a.example', 't', 't')"
    )

    migrateBusinessDatabase(db)
    for (const column of ['online_search', 'disabled', 'adult']) {
      expect(columnExists(db, 'sites', column)).toBe(true)
    }
    const row = db
      .prepare('SELECT name, online_search, disabled, adult FROM sites WHERE id = ?')
      .get('s1') as Record<string, unknown>
    expect(row.name).toBe('站点')
    expect(row.online_search).toBe(0)
    expect(row.disabled).toBe(0)
    expect(row.adult).toBe(0)
    db.close()
  })
})
