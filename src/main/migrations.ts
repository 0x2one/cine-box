import type { DatabaseSync } from 'node:sqlite'

/**
 * 业务库 / 缓存库共用的版本化数据库迁移框架（E-05）。
 *
 * 版本号存在每个库文件自己的 `PRAGMA user_version` 里。每个迁移只跑一次：在独立事务里执行
 * `up` 并把版本号写进去，任何一步抛错都回滚，版本号不前进，下次启动重跑。
 * 迁移本身必须幂等（用 `tableExists` / `columnExists` / `addColumnIfMissing` 判断后再改），
 * 这样新库、老库、上次迁移到一半的库都能启动。
 */
export interface Migration {
  /** 从 1 开始递增，只按升序应用 `version > 当前版本` 的迁移 */
  version: number
  /** 迁移说明，只用于日志 / 排查 */
  name: string
  /** 只做结构变更，事务与版本号由 runMigrations 负责 */
  up: (db: DatabaseSync) => void
}

export interface MigrationResult {
  /** 迁移前的 user_version */
  from: number
  /** 迁移后的 user_version（没有可跑的迁移时与 from 相同） */
  to: number
  /** 本次实际应用的版本号，升序；为空表示什么都没做 */
  applied: number[]
}

/** 读 `PRAGMA user_version`；没建过的库按 0 处理 */
export function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined
  const version = Number(row?.user_version ?? 0)
  return Number.isInteger(version) && version > 0 ? version : 0
}

/** 表 / 索引 / 视图名拼进 SQL 时统一加引号，避免特殊字符拼坏语句 */
function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/** 表是否存在（只认普通表 / 虚拟表，不含视图） */
export function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table)
  return row !== undefined
}

/** 列是否存在；表不存在时也返回 false */
export function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  const row = db
    .prepare('SELECT 1 AS found FROM pragma_table_info(?) WHERE name = ?')
    .get(table, column)
  return row !== undefined
}

/**
 * 补列：表 / 列存在时直接跳过，`ddl` 是不带列名的后半段，
 * 例如 `"INTEGER NOT NULL DEFAULT 0"` → `ALTER TABLE t ADD COLUMN c INTEGER ...`。
 * 返回是否真的执行了 ALTER。
 */
export function addColumnIfMissing(
  db: DatabaseSync,
  table: string,
  column: string,
  ddl: string
): boolean {
  if (!tableExists(db, table) || columnExists(db, table, column)) return false
  db.exec(`ALTER TABLE ${quoteIdentifier(table)} ADD COLUMN ${quoteIdentifier(column)} ${ddl}`)
  return true
}

/**
 * 按 `PRAGMA user_version` 依次应用迁移。
 *
 * - 每个迁移单独一个事务：`BEGIN` → `up` → `PRAGMA user_version = 版本` → `COMMIT`；
 *   任何一步抛错就 `ROLLBACK` 并继续抛出，版本号停留在上一个成功的迁移，下次启动重跑。
 * - 库版本比代码里的最新版本还新（用户装过新版又降级）时不动库，只打一条警告。
 * - 没有可跑的迁移时只读一次版本号，不写库。
 */
export function runMigrations(
  db: DatabaseSync,
  migrations: Migration[],
  label: string
): MigrationResult {
  const versions = new Set<number>()
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`[迁移] ${label} 的版本号非法：${migration.version}`)
    }
    if (versions.has(migration.version)) {
      throw new Error(`[迁移] ${label} 的版本号重复：${migration.version}`)
    }
    versions.add(migration.version)
  }

  const from = readUserVersion(db)
  const latest = migrations.reduce((max, migration) => Math.max(max, migration.version), 0)
  if (from > latest) {
    // 用户先装过更高版本再降级：结构比代码新，不动它，交给新版本代码处理
    console.warn(`[迁移] ${label} 数据库版本 ${from} 高于代码最新版本 ${latest}，跳过迁移`)
    return { from, to: from, applied: [] }
  }

  const pending = migrations
    .filter((migration) => migration.version > from)
    .sort((left, right) => left.version - right.version)
  if (pending.length === 0) return { from, to: from, applied: [] }

  const applied: number[] = []
  for (const migration of pending) {
    db.exec('BEGIN')
    try {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 有些错误会让 SQLite 自己先结束事务，这里再回滚一次只是兜底，不能盖掉原始错误
      }
      throw error
    }
    applied.push(migration.version)
  }

  return { from, to: applied[applied.length - 1] ?? from, applied }
}
