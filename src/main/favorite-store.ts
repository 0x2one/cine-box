import type { DatabaseSync } from 'node:sqlite'
import { closeDatabase, inTransaction, openDatabase } from './database'

/**
 * 收藏（A-06）与追剧更新（A-07）的存储层。
 *
 * 和观看进度同一个业务库，键是稳定的 `video_key`（片名合并键）：缓存被清空重建、
 * video id 全变了以后收藏还在，列表里显示「已失效」占位而不是整条消失。
 * 收藏**进备份**（`backup-store.ts` 里跟着往来）；进度不进。
 *
 * `seen_episode_count` / `seen_source_count` 是收藏那一刻的快照，之后详情写入
 * 或采集完成时拿当前值比较，变大就把 `has_update` 置 1（A-07）。
 */

export interface FavoriteRow {
  videoKey: string
  /** 最后一次见到的缓存 id，只用于加速 */
  videoId: number
  /** 收藏时的片名快照：缓存被清后仍能显示占位 */
  name: string
  createdAt: string
  /** 收藏那一刻的集数 / 来源数快照 */
  seenEpisodeCount: number
  seenSourceCount: number
  /** 收藏的剧集数变多了 */
  hasUpdate: boolean
  lastUpdateAt: string
}

export interface FavoriteCounts {
  episodeCount: number
  sourceCount: number
}

export interface FavoriteToggleInput {
  videoId: number
}

export interface FavoriteToggleResult {
  ok: boolean
  favorited: boolean
  error?: 'INVALID_INPUT' | 'VIDEO_MISSING'
  row?: FavoriteRow
}

export interface FavoriteStore {
  init: () => Promise<void>
  close: () => void
  list: () => FavoriteRow[]
  keys: () => string[]
  /** 这部片在不在收藏里（播放窗标题栏的心形要按 video_key 反查） */
  has: (videoKey: string) => boolean
  toggle: (input: FavoriteToggleInput) => FavoriteToggleResult
  /** 取消收藏（缓存不可用 / 视频已删时按 video_key 删） */
  remove: (videoKey: string) => { ok: boolean; removed: number }
  /** 打开播放后清除更新角标，并把快照更新到当前值 */
  markSeen: (videoKey: string, counts: FavoriteCounts) => void
  /** 追剧更新检测：把当前值大于快照的收藏标成有更新，返回本次新出现的数量 */
  applyUpdates: (entries: { videoKey: string; counts: FavoriteCounts; at: string }[]) => {
    changed: number
    entries: { videoKey: string; name: string; episodeCount: number }[]
  }
  /** 删掉缓存里已经彻底不存在的收藏（只在用户主动清理时用，列表里仍会显示占位） */
  purge: () => number
  /** 缓存重建后按 name_key 找到新 id 时，把行里的 video_id 更新过来 */
  rebind: (entries: { videoKey: string; videoId: number }[]) => void
}

const CREATE_SCHEMA = `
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
`

const SELECT_COLUMNS = `
SELECT video_key, video_id, name, created_at, seen_episode_count, seen_source_count,
       has_update, last_update_at
`

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function rowToFavorite(row: Record<string, unknown> | undefined): FavoriteRow | null {
  if (!row) return null
  return {
    videoKey: text(row.video_key),
    videoId: num(row.video_id),
    name: text(row.name),
    createdAt: text(row.created_at),
    seenEpisodeCount: num(row.seen_episode_count),
    seenSourceCount: num(row.seen_source_count),
    hasUpdate: num(row.has_update) === 1,
    lastUpdateAt: text(row.last_update_at)
  }
}

/**
 * @param file 业务库路径（cine-box.db）
 * @param resolveVideo videoId → { nameKey, name, counts }；由主进程注入缓存库查询
 */
export function createFavoriteStore(
  file: string,
  resolveVideo: (videoId: number) => ({ nameKey: string; name: string } & FavoriteCounts) | null
): FavoriteStore {
  let db: DatabaseSync | null = null

  function database(): DatabaseSync {
    if (!db) throw new Error('收藏库尚未初始化')
    return db
  }

  function list(): FavoriteRow[] {
    try {
      return database()
        .prepare(`${SELECT_COLUMNS}FROM favorites ORDER BY created_at DESC, video_key ASC`)
        .all()
        .map((row) => rowToFavorite(row as Record<string, unknown>))
        .filter((row): row is FavoriteRow => row !== null)
    } catch {
      return []
    }
  }

  function keys(): string[] {
    try {
      return database()
        .prepare('SELECT video_key FROM favorites ORDER BY created_at DESC')
        .all()
        .map((row) => text((row as Record<string, unknown>).video_key))
        .filter((key) => key !== '')
    } catch {
      return []
    }
  }

  function has(videoKey: string): boolean {
    const key = text(videoKey)
    if (!key) return false
    try {
      return Boolean(database().prepare('SELECT 1 FROM favorites WHERE video_key = ?').get(key))
    } catch {
      return false
    }
  }

  function toggle(input: FavoriteToggleInput): FavoriteToggleResult {
    const videoId = Number(input?.videoId)
    if (!Number.isInteger(videoId) || videoId <= 0) {
      return { ok: false, favorited: false, error: 'INVALID_INPUT' }
    }
    let resolved: ({ nameKey: string; name: string } & FavoriteCounts) | null
    try {
      resolved = resolveVideo(videoId)
    } catch {
      // 缓存库不可用：当作这个视频不存在，不写脏收藏
      return { ok: false, favorited: false, error: 'VIDEO_MISSING' }
    }
    if (!resolved?.nameKey) return { ok: false, favorited: false, error: 'VIDEO_MISSING' }

    const existing = database()
      .prepare(`${SELECT_COLUMNS}FROM favorites WHERE video_key = ?`)
      .get(resolved.nameKey) as Record<string, unknown> | undefined
    if (existing) {
      database().prepare('DELETE FROM favorites WHERE video_key = ?').run(resolved.nameKey)
      return { ok: true, favorited: false }
    }

    const now = new Date().toISOString()
    database()
      .prepare(
        `INSERT INTO favorites
           (video_key, video_id, name, created_at, seen_episode_count, seen_source_count,
            has_update, last_update_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, '')
         ON CONFLICT (video_key) DO UPDATE SET
           video_id = excluded.video_id,
           name = excluded.name`
      )
      .run(
        resolved.nameKey,
        videoId,
        resolved.name.slice(0, 200),
        now,
        Math.max(0, resolved.episodeCount),
        Math.max(0, resolved.sourceCount)
      )
    return {
      ok: true,
      favorited: true,
      row: {
        videoKey: resolved.nameKey,
        videoId,
        name: resolved.name,
        createdAt: now,
        seenEpisodeCount: Math.max(0, resolved.episodeCount),
        seenSourceCount: Math.max(0, resolved.sourceCount),
        hasUpdate: false,
        lastUpdateAt: ''
      }
    }
  }

  function remove(videoKey: string): { ok: boolean; removed: number } {
    const key = text(videoKey).trim()
    if (!key) return { ok: false, removed: 0 }
    try {
      const result = database().prepare('DELETE FROM favorites WHERE video_key = ?').run(key)
      return { ok: true, removed: Number(result.changes ?? 0) }
    } catch {
      return { ok: false, removed: 0 }
    }
  }

  function markSeen(videoKey: string, counts: FavoriteCounts): void {
    const key = text(videoKey).trim()
    if (!key) return
    try {
      database()
        .prepare(
          `UPDATE favorites
           SET has_update = 0,
               seen_episode_count = MAX(seen_episode_count, ?),
               seen_source_count = MAX(seen_source_count, ?)
           WHERE video_key = ?`
        )
        .run(Math.max(0, counts.episodeCount), Math.max(0, counts.sourceCount), key)
    } catch {
      // 角标清不掉不影响播放，下一次打开还会再清一次
    }
  }

  function applyUpdates(entries: { videoKey: string; counts: FavoriteCounts; at: string }[]): {
    changed: number
    entries: { videoKey: string; name: string; episodeCount: number }[]
  } {
    const rows = entries.filter((entry) => text(entry?.videoKey) !== '')
    if (rows.length === 0) return { changed: 0, entries: [] }
    const changed: { videoKey: string; name: string; episodeCount: number }[] = []
    try {
      const read = database().prepare(`${SELECT_COLUMNS}FROM favorites WHERE video_key = ?`)
      inTransaction(database(), (tx) => {
        const update = tx.prepare(
          `UPDATE favorites
           SET has_update = 1, last_update_at = ?
           WHERE video_key = ? AND has_update = 0`
        )
        /**
         * 收藏时还没有详情缓存（`seen_episode_count = 0`）：这次拿到集数只当作基线，
         * 不能算「更新」——否则第一次点开播放就会平白多一个「有新集」角标（A-07 验收要求不误报）。
         */
        const baseline = tx.prepare(
          `UPDATE favorites
           SET seen_episode_count = ?, seen_source_count = MAX(seen_source_count, ?)
           WHERE video_key = ?`
        )
        for (const entry of rows) {
          const current = rowToFavorite(read.get(entry.videoKey) as Record<string, unknown>)
          if (!current) continue
          const episodeCount = Math.max(0, entry.counts.episodeCount)
          const sourceCount = Math.max(0, entry.counts.sourceCount)
          if (episodeCount > 0 && current.seenEpisodeCount === 0) {
            baseline.run(episodeCount, sourceCount, entry.videoKey)
            continue
          }
          // 有集数时只比集数；没有详情缓存（episode_count = 0）时退回来比较来源数
          const grew =
            episodeCount > 0
              ? episodeCount > current.seenEpisodeCount
              : sourceCount > current.seenSourceCount
          if (!grew) continue
          if (update.run(entry.at, entry.videoKey).changes && current.hasUpdate === false) {
            changed.push({
              videoKey: entry.videoKey,
              name: current.name,
              episodeCount
            })
          }
        }
      })
    } catch {
      return { changed: 0, entries: [] }
    }
    return { changed: changed.length, entries: changed }
  }

  function purge(): number {
    try {
      const result = database().prepare('DELETE FROM favorites').run()
      return Number(result.changes ?? 0)
    } catch {
      return 0
    }
  }

  function rebind(entries: { videoKey: string; videoId: number }[]): void {
    const rows = entries.filter(
      (entry) =>
        typeof entry?.videoKey === 'string' &&
        entry.videoKey !== '' &&
        Number.isInteger(entry.videoId) &&
        entry.videoId > 0
    )
    if (rows.length === 0) return
    try {
      inTransaction(database(), (tx) => {
        const update = tx.prepare('UPDATE favorites SET video_id = ? WHERE video_key = ?')
        for (const entry of rows) update.run(entry.videoId, entry.videoKey)
      })
    } catch {
      // 反查回填只是加速手段，失败不影响读取（读的时候还会再按 name_key 找一次）
    }
  }

  return {
    init: async () => {
      if (db) return
      const connection = openDatabase(file)
      try {
        connection.exec(CREATE_SCHEMA)
        db = connection
      } catch (error) {
        db = null
        throw error
      }
    },
    close: () => {
      closeDatabase(file)
      db = null
    },
    list,
    keys,
    has,
    toggle,
    remove,
    markSeen,
    applyUpdates,
    purge,
    rebind
  }
}
