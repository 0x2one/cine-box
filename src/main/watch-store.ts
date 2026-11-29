import type { DatabaseSync } from 'node:sqlite'
import { closeDatabase, inTransaction, openDatabase } from './database'

/**
 * 观看进度存储层（A-01）。
 *
 * 放在业务库 `cine-box.db` 里，而不是视频缓存库：`videos:clear` 会删库重建，
 * 缓存 id 每次都会变，进度必须靠 `name_key`（片名合并键）这种稳定键存下来，
 * 重建后还能按片名匹配回新的 video id。
 *
 * 表按「每集一行」存：既能算「继续观看」，也能给剧集面板画每集的进度条。
 * 进度**不进备份**（设备本地数据，不随备份文件跨机器走）；收藏才进备份。
 */

/** 单库最多保留的进度行数：超出按 updated_at 淘汰最旧 */
export const WATCH_MAX_ROWS = 5000

/** 看完的判定余量：离结尾不到 20 秒就算看完，下次从 0 开始 */
export const WATCH_FINISH_MARGIN = 20

/** 播放页一次进度上报的载荷 */
export interface WatchProgressInput {
  videoId: number
  sourceId: number
  lineIndex: number
  episodeIndex: number
  episodeName?: string
  position: number
  duration: number
  /** 播放页 token：主进程据此丢弃过期会话的上报 */
  token?: number
  /** 用户点了「从头播放」：即使 position 很小也按一次重置写入 */
  reset?: boolean
  /** 播放页判定这一集已经播完（没有总时长时也能标完成） */
  finished?: boolean
}

/** 一行观看进度（按 video_key + 来源 + 线路 + 集数唯一） */
export interface WatchProgressRow {
  videoKey: string
  videoId: number
  sourceId: number
  lineIndex: number
  episodeIndex: number
  episodeName: string
  position: number
  duration: number
  finished: boolean
  updatedAt: string
}

export type WatchError = 'INVALID_INPUT' | 'VIDEO_MISSING'

export interface WatchSaveResult {
  ok: boolean
  error?: WatchError
  row?: WatchProgressRow
}

export interface WatchClearInput {
  /** 清除单个视频的全部集 */
  videoKey?: string
  /** 只按 videoId 清除（会先反查 name_key） */
  videoId?: number
  /** 清空全部进度 */
  all?: boolean
}

export interface WatchStore {
  init: () => Promise<void>
  close: () => void
  /** 写入一集的进度；videoId 反查不到 name_key 时返回 VIDEO_MISSING，不写脏数据 */
  save: (input: WatchProgressInput) => WatchSaveResult
  /** 最近在看（未看完）的一批，**每个视频只留最近一集**，按更新时间倒序 */
  recent: (limit: number) => WatchProgressRow[]
  /** 播放历史：每个视频最近一集（含已看完），按更新时间倒序分页 */
  history: (limit: number, offset: number) => WatchProgressRow[]
  /** 播放历史涉及多少个视频（历史页的「共 N 部」） */
  historyCount: () => number
  /** 某个视频的所有集 */
  forVideo: (videoId: number) => WatchProgressRow[]
  /** 某个 name_key 最近一条未看完的进度（续播入口） */
  latestFor: (videoKey: string) => WatchProgressRow | null
  /** 有未看完进度的全部 name_key（收藏页判断按钮显示「继续观看」用，一次查完） */
  unfinishedKeys: () => Set<string>
  /** 按 video_key 清除；没有参数时清空全部 */
  clear: (input: WatchClearInput) => { removed: number }
  /** 缓存重建后按 name_key 找到新 id 时，把行里的 video_id 更新过来 */
  rebind: (entries: { videoKey: string; videoId: number }[]) => void
  /** 当前行数（概览 / 测试用） */
  count: () => number
}

const CREATE_SCHEMA = `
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
`

const SELECT_COLUMNS = `
SELECT video_key, video_id, source_id, line_index, episode_index, episode_name,
       position, duration, finished, updated_at
`

/**
 * 「继续观看」与「播放历史」都按**视频**出条目，而不是按集：
 * 同一部剧看了五集只该占一个名额，否则先 LIMIT 20 再按视频去重，
 * 20 个名额会被一部剧吃掉好几个，「最近 20 部」就名不副实。
 * 所以先在窗口函数里按 video_key 排掉旧集（同一个视频只留 updated_at 最新的一行，
 * 时间相同用 rowid 兜底，保证结果稳定），外层再按时间倒序取这一页。
 */
const SELECT_RECENT = `${SELECT_COLUMNS}
FROM (
  SELECT rowid AS rid, video_key, video_id, source_id, line_index, episode_index,
         episode_name, position, duration, finished, updated_at,
         ROW_NUMBER() OVER (PARTITION BY video_key ORDER BY updated_at DESC, rowid DESC) AS rn
  FROM playback_progress
  WHERE finished = 0
)
WHERE rn = 1
ORDER BY updated_at DESC, rid DESC
LIMIT ?`

/** 历史记录：不排除已看完的集，其余与 recent 同一套「每个视频一行」的口径 */
const SELECT_HISTORY = `${SELECT_COLUMNS}
FROM (
  SELECT rowid AS rid, video_key, video_id, source_id, line_index, episode_index,
         episode_name, position, duration, finished, updated_at,
         ROW_NUMBER() OVER (PARTITION BY video_key ORDER BY updated_at DESC, rowid DESC) AS rn
  FROM playback_progress
)
WHERE rn = 1
ORDER BY updated_at DESC, rid DESC
LIMIT ? OFFSET ?`

const COUNT_HISTORY = 'SELECT COUNT(DISTINCT video_key) AS n FROM playback_progress'

const SELECT_FOR_VIDEO = `${SELECT_COLUMNS}
FROM playback_progress
WHERE video_key = ?
ORDER BY updated_at DESC`

const SELECT_LATEST = `${SELECT_COLUMNS}
FROM playback_progress
WHERE video_key = ? AND finished = 0
ORDER BY updated_at DESC
LIMIT 1`

const UPSERT_PROGRESS = `
INSERT INTO playback_progress
  (video_key, video_id, source_id, line_index, episode_index, episode_name,
   position, duration, finished, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (video_key, source_id, line_index, episode_index) DO UPDATE SET
  video_id = excluded.video_id,
  episode_name = excluded.episode_name,
  position = excluded.position,
  duration = excluded.duration,
  finished = excluded.finished,
  updated_at = excluded.updated_at
`

/** 上限保护：只留最近的 5000 行，按 updated_at 倒序 */
const TRIM_PROGRESS = `
DELETE FROM playback_progress
WHERE rowid NOT IN (
  SELECT rowid FROM playback_progress ORDER BY updated_at DESC LIMIT ${WATCH_MAX_ROWS}
)`

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function toInteger(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null
}

function rowToWatch(row: Record<string, unknown> | undefined): WatchProgressRow | null {
  if (!row) return null
  return {
    videoKey: text(row.video_key),
    videoId: num(row.video_id),
    sourceId: num(row.source_id),
    lineIndex: num(row.line_index),
    episodeIndex: num(row.episode_index),
    episodeName: text(row.episode_name),
    position: num(row.position),
    duration: num(row.duration),
    finished: num(row.finished) === 1,
    updatedAt: text(row.updated_at)
  }
}

/** 有限正数（0 也算合法：从头开始的进度） */
function seconds(value: unknown): number | null {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return null
  return parsed
}

/**
 * @param file 业务库路径（cine-box.db）
 * @param resolveVideo videoId → { nameKey } 的解析函数（由主进程注入缓存库查询）
 */
export function createWatchStore(
  file: string,
  resolveVideo: (videoId: number) => { nameKey: string; name: string } | null
): WatchStore {
  let db: DatabaseSync | null = null
  /**
   * 2 秒合并：同一个 key 在同一位置反复上报（暂停 / 拖动后连点）时只写一次盘。
   * 渲染层已经按 10 秒节流，这里再兜一层，避免拖动进度条时连续写 5000 行的库。
   */
  const recentWrites = new Map<string, { at: number; position: number; finished: boolean }>()

  function database(): DatabaseSync {
    if (!db) throw new Error('观看进度库尚未初始化')
    return db
  }

  /** 缓存库不可用 / 查询抛错时统一按「找不到这个视频」处理 */
  function resolveSafely(videoId: number): { nameKey: string; name: string } | null {
    try {
      return resolveVideo(videoId)
    } catch {
      return null
    }
  }

  function save(input: WatchProgressInput): WatchSaveResult {
    const videoId = toInteger(input?.videoId)
    const sourceId = toInteger(input?.sourceId)
    const lineIndex = toInteger(input?.lineIndex)
    const episodeIndex = toInteger(input?.episodeIndex)
    const position = seconds(input?.position)
    const duration = seconds(input?.duration)
    // sourceId 允许为 0（某些站点来源 id 从 0 开始），lineIndex / episodeIndex 同理
    if (
      videoId === null ||
      videoId <= 0 ||
      sourceId === null ||
      lineIndex === null ||
      episodeIndex === null ||
      position === null ||
      duration === null
    ) {
      return { ok: false, error: 'INVALID_INPUT' }
    }

    const resolved = resolveSafely(videoId)
    if (!resolved || !resolved.nameKey) return { ok: false, error: 'VIDEO_MISSING' }

    // 「已经看到结尾」= 播放页明确说播完了，或有总时长且离结尾不足 20 秒
    // （比 40 秒还短的短片用 5 秒判定：否则 duration - 20 会变成负数，一开播就算看完）
    const margin = duration > WATCH_FINISH_MARGIN * 2 ? WATCH_FINISH_MARGIN : 5
    const finished =
      input.finished === true || (duration > 0 && position >= Math.max(0, duration - margin))
    const now = new Date().toISOString()
    const episodeName = text(input.episodeName).slice(0, 200)
    const writeKey = `${resolved.nameKey}\u0000${sourceId}\u0000${lineIndex}\u0000${episodeIndex}`

    // 2 秒内同一集在同一位置重复上报：直接认成功，不再写盘
    if (!input.reset) {
      const last = recentWrites.get(writeKey)
      if (
        last &&
        Date.now() - last.at < 2000 &&
        last.finished === finished &&
        Math.abs(last.position - position) < 1
      ) {
        return { ok: true }
      }
    }
    if (recentWrites.size > 200) {
      const cutoff = Date.now() - 5000
      for (const [key, value] of recentWrites) {
        if (value.at < cutoff) recentWrites.delete(key)
      }
    }
    recentWrites.set(writeKey, { at: Date.now(), position, finished })

    try {
      database()
        .prepare(UPSERT_PROGRESS)
        .run(
          resolved.nameKey,
          videoId,
          sourceId,
          lineIndex,
          episodeIndex,
          episodeName,
          position,
          duration,
          finished ? 1 : 0,
          now
        )
      // 上限保护：每次写完数一下，超了立刻按 updated_at 淘汰最旧的。
      // 5000 行的 COUNT(*) 是零点几毫秒，比「每 50 次才检查」更符合「单库最多 5000 行」的口径。
      const counted = database().prepare('SELECT COUNT(*) AS n FROM playback_progress').get() as
        Record<string, unknown> | undefined
      if (num(counted?.n) > WATCH_MAX_ROWS) database().exec(TRIM_PROGRESS)
    } catch {
      return { ok: false, error: 'INVALID_INPUT' }
    }

    return {
      ok: true,
      row: {
        videoKey: resolved.nameKey,
        videoId,
        sourceId,
        lineIndex,
        episodeIndex,
        episodeName,
        position,
        duration,
        finished,
        updatedAt: now
      }
    }
  }

  function recent(limit: number): WatchProgressRow[] {
    const size = Math.min(Math.max(Math.floor(Number(limit) || 20), 1), 100)
    try {
      return database()
        .prepare(SELECT_RECENT)
        .all(size)
        .map((row) => rowToWatch(row as Record<string, unknown>))
        .filter((row): row is WatchProgressRow => row !== null)
    } catch {
      return []
    }
  }

  function history(limit: number, offset: number): WatchProgressRow[] {
    // 历史页一页只取 30 部，但「按分类筛选」要先拿到全部历史再过滤（见 index.ts），
    // 所以这里放宽到单库行数上限 5000，IPC 层仍然只允许一页最多 100
    const size = Math.min(Math.max(Math.floor(Number(limit) || 30), 1), WATCH_MAX_ROWS)
    const skip = Math.max(Math.floor(Number(offset) || 0), 0)
    try {
      return database()
        .prepare(SELECT_HISTORY)
        .all(size, skip)
        .map((row) => rowToWatch(row as Record<string, unknown>))
        .filter((row): row is WatchProgressRow => row !== null)
    } catch {
      return []
    }
  }

  function historyCount(): number {
    try {
      const row = database().prepare(COUNT_HISTORY).get() as Record<string, unknown> | undefined
      return num(row?.n)
    } catch {
      return 0
    }
  }

  function forVideo(videoId: number): WatchProgressRow[] {
    const id = Number(videoId)
    if (!Number.isInteger(id) || id <= 0) return []
    const resolved = resolveSafely(id)
    if (!resolved?.nameKey) return []
    try {
      return database()
        .prepare(SELECT_FOR_VIDEO)
        .all(resolved.nameKey)
        .map((row) => rowToWatch(row as Record<string, unknown>))
        .filter((row): row is WatchProgressRow => row !== null)
    } catch {
      return []
    }
  }

  function latestFor(videoKey: string): WatchProgressRow | null {
    const key = text(videoKey).trim()
    if (!key) return null
    try {
      return rowToWatch(
        database().prepare(SELECT_LATEST).get(key) as Record<string, unknown> | undefined
      )
    } catch {
      return null
    }
  }

  /** 有未看完进度的 name_key：收藏页一次查完，不再逐条 latestFor */
  function unfinishedKeys(): Set<string> {
    try {
      const keys = database()
        .prepare('SELECT DISTINCT video_key FROM playback_progress WHERE finished = 0')
        .all()
        .map((row) => text((row as Record<string, unknown>).video_key))
        .filter((key) => key !== '')
      return new Set(keys)
    } catch {
      return new Set()
    }
  }

  function clear(input: WatchClearInput): { removed: number } {
    try {
      if (input?.all === true) {
        const result = database().prepare('DELETE FROM playback_progress').run()
        return { removed: Number(result.changes ?? 0) }
      }
      let key = text(input?.videoKey).trim()
      // 只给 videoId 时按缓存库反查 name_key；缓存不可用时清不掉，返回 0
      if (!key && input?.videoId !== undefined) {
        const id = Number(input.videoId)
        key = Number.isInteger(id) && id > 0 ? (resolveSafely(id)?.nameKey ?? '') : ''
      }
      if (!key) return { removed: 0 }
      const result = database()
        .prepare('DELETE FROM playback_progress WHERE video_key = ?')
        .run(key)
      return { removed: Number(result.changes ?? 0) }
    } catch {
      return { removed: 0 }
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
        const update = tx.prepare('UPDATE playback_progress SET video_id = ? WHERE video_key = ?')
        for (const entry of rows) update.run(entry.videoId, entry.videoKey)
      })
    } catch {
      // 反查回填只是加速手段，失败不影响读取（读的时候还会再按 name_key 找一次）
    }
  }

  function count(): number {
    try {
      const row = database().prepare('SELECT COUNT(*) AS n FROM playback_progress').get() as
        Record<string, unknown> | undefined
      return num(row?.n)
    } catch {
      return 0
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
    save,
    recent,
    history,
    historyCount,
    forVideo,
    latestFor,
    unfinishedKeys,
    clear,
    rebind,
    count
  }
}
