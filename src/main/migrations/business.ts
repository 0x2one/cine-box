import type { DatabaseSync } from 'node:sqlite'
import {
  addColumnIfMissing,
  runMigrations,
  type Migration,
  type MigrationResult
} from '../migrations'

/**
 * 业务库 `userData/Data/cine-box.db` 的迁移。
 *
 * 基线版本 1 把原先散落在 6 个 store `init()` 里的建表 / 建索引 / 补列 DDL 原样收拢到这里，
 * 表名、列名、默认值、外键与级联都保持不动。以后新增表 / 列请追加新版本，不要再改基线，
 * 也不要在 store 里写 `pragma_table_info` + `ALTER TABLE`。
 */

/** 基线：六张业务表 + 索引，顺序按外键依赖（sites → site_categories / video_categories → …） */
const BASELINE_SCHEMA = `
-- 站点（原 src/main/site-store.ts）
CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  display TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'xml',
  remark TEXT NOT NULL DEFAULT '',
  online_search INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  adult INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sites_created_at ON sites (created_at DESC);

-- 站点的在线分类（原 src/main/site-store.ts）
CREATE TABLE IF NOT EXISTS site_categories (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (site_id, source_id)
);
CREATE INDEX IF NOT EXISTS idx_site_categories_site ON site_categories (site_id);

-- 本地视频分类（原 src/main/category-store.ts）
CREATE TABLE IF NOT EXISTS video_categories (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES video_categories (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  visible INTEGER NOT NULL DEFAULT 1,
  adult INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_video_categories_parent ON video_categories (parent_id, sort_order);

-- 在线分类与本地分类的绑定（原 src/main/binding-store.ts）
CREATE TABLE IF NOT EXISTS category_bindings (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  site_category_id TEXT NOT NULL REFERENCES site_categories (id) ON DELETE CASCADE,
  video_category_id TEXT NOT NULL REFERENCES video_categories (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (site_id, site_category_id)
);
CREATE INDEX IF NOT EXISTS idx_category_bindings_video ON category_bindings (video_category_id);

-- 观看进度（原 src/main/watch-store.ts）
CREATE TABLE IF NOT EXISTS playback_progress (
  video_key TEXT NOT NULL,
  video_id INTEGER NOT NULL,
  source_id INTEGER NOT NULL,
  line_index INTEGER NOT NULL,
  episode_index INTEGER NOT NULL,
  episode_name TEXT NOT NULL DEFAULT '',
  position REAL NOT NULL DEFAULT 0,
  duration REAL NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (video_key, source_id, line_index, episode_index)
);
CREATE INDEX IF NOT EXISTS idx_playback_progress_updated
  ON playback_progress (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_playback_progress_video
  ON playback_progress (video_id, updated_at DESC);

-- 收藏（原 src/main/favorite-store.ts）
CREATE TABLE IF NOT EXISTS favorites (
  video_key TEXT PRIMARY KEY,
  video_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seen_episode_count INTEGER NOT NULL DEFAULT 0,
  seen_source_count INTEGER NOT NULL DEFAULT 0,
  has_update INTEGER NOT NULL DEFAULT 0,
  last_update_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_favorites_created ON favorites (created_at DESC);

-- 定时采集计划（原 src/main/collect-schedule-store.ts）
CREATE TABLE IF NOT EXISTS collect_schedules (
  site_id TEXT PRIMARY KEY REFERENCES sites (id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('incremental', 'full')),
  fetch_range TEXT NOT NULL DEFAULT '24h' CHECK (fetch_range IN ('all', '24h', '48h')),
  timing TEXT NOT NULL DEFAULT 'interval',
  interval_minutes INTEGER NOT NULL DEFAULT 360 CHECK (interval_minutes >= 5),
  daily_time TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  cache_detail INTEGER NOT NULL DEFAULT 0,
  resume_on_startup INTEGER NOT NULL DEFAULT 1,
  page_size INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT NOT NULL DEFAULT '',
  last_run_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collect_schedules_due
  ON collect_schedules (enabled, next_run_at);
`

/** 后加列：老库补上（新库建表时已经有了），保持迁移幂等 */
function addLateColumns(db: DatabaseSync): void {
  // 站点：在线检索 / 禁用 / 18+
  addColumnIfMissing(db, 'sites', 'online_search', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'sites', 'disabled', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'sites', 'adult', 'INTEGER NOT NULL DEFAULT 0')
  // 本地分类：展示端可见 / 18+
  addColumnIfMissing(db, 'video_categories', 'visible', 'INTEGER NOT NULL DEFAULT 1')
  addColumnIfMissing(db, 'video_categories', 'adult', 'INTEGER NOT NULL DEFAULT 0')
  // 定时计划：详情缓存 / 定时方式 / 每日时间 / 启动后继续 / 每页条数
  addColumnIfMissing(db, 'collect_schedules', 'cache_detail', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'collect_schedules', 'timing', "TEXT NOT NULL DEFAULT 'interval'")
  addColumnIfMissing(db, 'collect_schedules', 'daily_time', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'collect_schedules', 'resume_on_startup', 'INTEGER NOT NULL DEFAULT 1')
  addColumnIfMissing(db, 'collect_schedules', 'page_size', 'INTEGER NOT NULL DEFAULT 0')
}

/** 基线迁移：新库建表，老库补列；两步都幂等，半迁移库也能跑 */
function baseline(db: DatabaseSync): void {
  db.exec(BASELINE_SCHEMA)
  addLateColumns(db)
}

export const BUSINESS_MIGRATIONS: Migration[] = [
  { version: 1, name: '基线：六张业务表与后补列', up: baseline }
]

/** 业务库迁移入口：由 index.ts 在第一个业务 store 初始化之前调用一次 */
export function migrateBusinessDatabase(db: DatabaseSync): MigrationResult {
  return runMigrations(db, BUSINESS_MIGRATIONS, 'business')
}
