import type { DatabaseSync } from 'node:sqlite'
import { addColumnIfMissing, tableExists, type Migration } from '../migrations'

/**
 * 缓存库 `userData/Data/video-cache.db` 的迁移。
 *
 * 建表 DDL 仍留在 `video-cache-store.ts`（新建库先建表、再跑这里的迁移），
 * 这里只负责老库的结构升级，基线版本 1 就是原先 `init()` 末尾那串无条件迁移。
 */

/**
 * `collect_progress.mode` 的 CHECK 是建表时写死的，后来新增的 `search` 模式
 * 在 SQLite 里没法用 ALTER 改，只能重建一次表（行数很少，几毫秒）。
 * 守卫：旧表存在、临时表不存在（半迁移 / 已迁移过都不动），且建表语句里还没有 `search`。
 */
function rebuildProgressForSearch(db: DatabaseSync): void {
  if (!tableExists(db, 'collect_progress')) return
  // 残留的临时表说明上次重建没走完（正常在事务里不会发生）：不拿它覆盖正式表，保守跳过
  if (tableExists(db, 'collect_progress_next')) {
    console.warn('[迁移] video-cache 存在残留的 collect_progress_next，跳过 collect_progress 重建')
    return
  }
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'collect_progress'")
    .get() as Record<string, unknown> | undefined
  const sql = typeof row?.sql === 'string' ? row.sql : ''
  // 建表语句里已经包含 search 模式：新库或已经重建过，不用再动
  if (!sql || sql.includes("'search'")) return

  db.exec(`
CREATE TABLE collect_progress_next (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('incremental', 'full', 'search')),
  fetch_range TEXT NOT NULL DEFAULT 'all' CHECK (fetch_range IN ('all', '24h', '48h')),
  status TEXT NOT NULL DEFAULT 'idle'
    CHECK (status IN ('idle', 'queued', 'running', 'paused', 'replacing', 'done', 'error')),
  page INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER NOT NULL DEFAULT 0,
  record_count INTEGER NOT NULL DEFAULT 0,
  page_size INTEGER NOT NULL DEFAULT 0,
  fetched INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  finished_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  interrupted INTEGER NOT NULL DEFAULT 0,
  UNIQUE (site_id, mode, fetch_range)
)`)
  db.exec(`
INSERT INTO collect_progress_next
  (id, site_id, mode, fetch_range, status, page, page_count, record_count, page_size,
   fetched, inserted, updated, failed, deleted, error, started_at, finished_at, updated_at)
SELECT id, site_id, mode, fetch_range, status, page, page_count, record_count, page_size,
       fetched, inserted, updated, failed, deleted, error, started_at, finished_at, updated_at
FROM collect_progress`)
  db.exec('DROP TABLE collect_progress')
  db.exec('ALTER TABLE collect_progress_next RENAME TO collect_progress')
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_collect_progress_site ON collect_progress (site_id, updated_at DESC)'
  )
}

/** 基线：collect_progress 重建 + 各表后补列，逐条用 tableExists / columnExists 守卫 */
function baseline(db: DatabaseSync): void {
  rebuildProgressForSearch(db)
  addColumnIfMissing(db, 'video_sources', 'detail_hash', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'video_sources', 'note_changed_at', "TEXT NOT NULL DEFAULT ''")
  // 人工 18+ 标记：老库没有这一列，补上（已有视频默认不是 18+）
  addColumnIfMissing(db, 'video_edits', 'adult', 'INTEGER NOT NULL DEFAULT 0')
  // 18+ 判定结果列：老库补上，值全为 0，随后由 setAdultFilters() 在后台按当前定义重建
  addColumnIfMissing(db, 'videos', 'adult', 'INTEGER NOT NULL DEFAULT 0')
  // 集数（A-07 追剧更新）：老库补上，默认 0 = 还没有详情缓存
  addColumnIfMissing(db, 'videos', 'episode_count', 'INTEGER NOT NULL DEFAULT 0')
  // 采集进度的「被应用退出打断」标记：老库补上，已存在的行按 0 处理
  addColumnIfMissing(db, 'collect_progress', 'interrupted', 'INTEGER NOT NULL DEFAULT 0')
}

export const VIDEO_CACHE_MIGRATIONS: Migration[] = [
  { version: 1, name: '基线：collect_progress 支持检索 + 后补列', up: baseline }
]
