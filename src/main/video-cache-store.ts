import { existsSync, rmSync, statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { closeDatabase, inTransaction, openDatabase } from './database'
import type { CollectedVideo } from './video-collect-parser'
import { makeExcerpt, makeFtsQuery, makeNameKey, makeSearchText, truncate } from './video-text'
import { picCandidates, resolvePic, type PicSource } from './video-pic'
import type {
  PicCleanProgress,
  PicCleanResult,
  PicCleanStats,
  PicSample,
  PicSiteCoverage,
  CollectMode,
  CollectSearchWord,
  CollectStatus,
  FetchRange,
  SearchWordStatus,
  VideoCapacity,
  VideoCapacitySite,
  VideoCollectProgress,
  VideoDetail,
  VideoDetailSource,
  VideoListQuery,
  VideoListItem,
  VideoListResult,
  VideoStats,
  VideoUpdateInput,
  VideoUpdateResult
} from './video-types'

/** 单页写入的计数，与 collect_progress 的计数器语义一致 */
export interface PageWriteResult {
  fetched: number
  inserted: number
  updated: number
  failed: number
  /** 本页写入（新增或更新）的来源 id，供采集时预热详情缓存 */
  sourceIds: number[]
  /** 本页涉及的全部视频 id（含内容没有变化的行）：在线检索要按它回读合并后的结果 */
  videoIds: number[]
}

/** 检索关键词在库里的结构：比对外展示的多一个归一化去重键 */
export interface SearchWordRow extends CollectSearchWord {
  wordKey: string
}

/**
 * 一次封面统计扫描的结果：计数 + 两组样张池。
 * 池子是一次扫描顺手做蓄水池抽样留下的，「换一批」在池子里轮换，不用再扫全库。
 */
export interface PicStatsScan {
  counts: Omit<PicCleanStats, 'ok' | 'error' | 'siteId' | 'samples'>
  /** 同步后会变的样张（池子） */
  changed: PicSample[]
  /** 封面不变的样张：会变的不足 8 条时用来补齐 */
  same: PicSample[]
}

export interface ProgressPatch {
  status?: CollectStatus
  page?: number
  pageCount?: number
  recordCount?: number
  pageSize?: number
  fetchedDelta?: number
  insertedDelta?: number
  updatedDelta?: number
  failedDelta?: number
  deletedDelta?: number
  error?: string
  startedAt?: string
  finishedAt?: string
  /** 标记 / 清掉「被应用退出打断」：启动后继续只认这一位 */
  interrupted?: boolean
}

export interface StaleSource {
  id: number
  sourceVideoId: string
  videoId: number
}

export interface DetailSourceRow {
  id: number
  siteId: string
  sourceVideoId: string
  videoId: number
  name: string
  pic: string
  note: string
  sourceTime: string
  sourceTs: number
  categoryId: string
  categoryName: string
  vodActor: string
  vodClass: string
  detailPath: string
  detailSize: number
  detailCachedAt: string
  detailAccessedAt: string
  detailSourceTs: number
  detailNote: string
  detailStale: boolean
  detailError: string
  /** 详情文件内容（简介 + 线路）的指纹，空 = 未知（老库还没回填） */
  detailHash: string
}

export interface DetailIndexPatch {
  detailPath?: string
  detailSize?: number
  detailCachedAt?: string
  detailAccessedAt?: string
  detailSourceTs?: number
  detailNote?: string
  detailStale?: boolean
  detailError?: string
  detailHash?: string
}

export interface VideoCacheStore {
  init: () => Promise<void>
  close: () => void
  connection: () => DatabaseSync
  /** 清空缓存库文件并重新建表（不处理详情目录，由调用方负责） */
  rebuild: () => Promise<void>
  ensureSite: (site: { id: string; address: string; format: string }) => void
  listCacheSites: () => { siteId: string; address: string; format: string }[]
  /**
   * 删掉一个站点的来源、该站点的采集进度与 cache_sites 行。
   * `videos` 是跟着删掉的视频数，`shared` 是与其它站点共有、只重新挑主来源的视频数。
   */
  removeSite: (siteId: string) => { sources: number; videos: number; shared: number }
  /** 清掉没有任何来源的视频与它们的人工编辑（容量页的手动修复入口） */
  purgeOrphanVideos: () => { videos: number; edits: number }
  /** 按默认 pic 来源批量重写 videos.pic，分批让出主线程、可取消 */
  cleanPics: (
    siteId: string,
    onProgress: (progress: PicCleanProgress) => void,
    isCancelled: () => boolean
  ) => Promise<PicCleanResult>
  /**
   * 封面规则统计 + 效果抽样：覆盖率、待同步、无封面、人工封面与分站覆盖，
   * 顺手把「会变 / 不变」两组样张抽出来。分批扫全库、批间让出主线程，
   * 取消时返回 null。
   */
  scanPicStats: (siteId: string, isCancelled: () => boolean) => Promise<PicStatsScan | null>
  writePage: (
    siteId: string,
    items: CollectedVideo[],
    runToken: string,
    fullAll: boolean
  ) => PageWriteResult
  listStaleSources: (
    siteId: string,
    runToken: string,
    runStartTs: number,
    /** 本轮开始的 ISO 时间：开始之后被别处更新过的来源不算旧（在线检索并发写入保护） */
    runStartedAt: string,
    limit: number
  ) => StaleSource[]
  deleteSources: (ids: number[]) => number
  recomputeVideos: (videoIds: number[]) => void
  listVideos: (
    query: VideoListQuery,
    categoryFilters?: { siteId: string; categoryId: string }[]
  ) => VideoListResult
  /** 只数总数、不取行（控制台概览的「隐藏了多少」）：条件与 `listVideos` 完全一致 */
  countVideos: (
    query: Pick<VideoListQuery, 'keyword' | 'visibility' | 'includeDisabledSites' | 'includeAdult'>,
    categoryFilters?: { siteId: string; categoryId: string }[]
  ) => number
  /** 按 id 批量取视频（首页海报 / 推荐条目用，可能不在分类前 100 条里） */
  listVideosByIds: (
    videoIds: number[],
    options?: { includeDisabledSites?: boolean; includeAdult?: boolean }
  ) => VideoListItem[]
  /** 按 id 取稳定键（片名合并键）与片名：观看进度 / 收藏用它落库 */
  getVideoIdentity: (videoId: number) => { nameKey: string; name: string } | null
  /** 批量取 id → name_key：列表页给卡片打收藏标时一页一次 IN 查询 */
  listVideoNameKeys: (videoIds: number[]) => Map<number, string>
  /** 按 name_key 批量反查当前缓存 id：清库重建后把进度 / 收藏接回新 id */
  findVideoIdsByNameKeys: (videoKeys: string[]) => Map<string, number>
  /** 批量取集数与来源数：追剧更新比较快照用 */
  listVideoCounts: (
    videoIds: number[]
  ) => { id: number; episodeCount: number; sourceCount: number }[]
  /** 主来源详情写入后更新集数（只增不减：站点偶尔返回少一集不该把角标抹掉） */
  setEpisodeCount: (videoId: number, count: number) => void
  /**
   * 禁用的站点：它们收录的来源不再算「可见来源」，只被这些站点收录的视频
   * 在默认口径下等于不存在（列表、搜索、首页推荐都不返回）。控制台视频页
   * 传 `includeDisabledSites: true` 仍能看到全部。
   */
  setDisabledSites: (siteIds: string[]) => void
  /**
   * 「关闭 18+」总开关：打开后（hidden = true）默认查询都不返回 18+ 视频，
   * 只有显式传 `includeAdult: true` 的控制台查询例外。设置里改完立刻生效。
   */
  setAdultHidden: (hidden: boolean) => void
  /**
   * 18+ 站点与「18+ 本地分类绑定的在线分类」：视频只要有一个来源落在这里面
   * 就按 18+ 处理。站点 / 分类 / 绑定变化后由主进程重新灌入。
   */
  setAdultFilters: (siteIds: string[], categories: { siteId: string; categoryId: string }[]) => void
  /** 一批视频里哪些被判定为 18+（控制台角标与播放页拦截用） */
  listAdultVideoIds: (videoIds: number[]) => number[]
  /** 一批视频里哪些是人工标记的 18+（只看 video_edits.adult） */
  listManualAdultVideoIds: (videoIds: number[]) => number[]
  /** 指定视频各来源的在线分类，列表页据此解析绑定后的本地分类 */
  listSourceCategories: (
    videoIds: number[]
  ) => { videoId: number; siteId: string; categoryId: string }[]
  updateVideo: (videoId: number, patch: VideoUpdateInput) => VideoUpdateResult
  stats: () => VideoStats
  /**
   * 分段统计（每段之间让出事件循环，不堵主进程），所以要 await；
   * withSites = false 时跳过「按站点分组」的统计（十几万条来源要 100ms+，概览用不到）
   */
  capacity: (siteNames?: Map<string, string>, withSites?: boolean) => Promise<VideoCapacity>
  getProgress: (id: string) => VideoCollectProgress | null
  listProgress: (siteId?: string) => VideoCollectProgress[]
  prepareTask: (input: {
    siteId: string
    mode: CollectMode
    fetchRange: FetchRange
    restart?: boolean
    /** 任务实际使用的每页条数：写进进度，首屏就能显示「每页 N 条」 */
    pageSize?: number
  }) => VideoCollectProgress
  updateProgress: (id: string, patch: ProgressPatch) => VideoCollectProgress | null
  resetInterrupted: () => void
  /** 被应用退出 / 崩溃打断、还能接着采的进度（启动后继续用） */
  listInterruptedProgress: (siteId?: string) => VideoCollectProgress[]
  /* ── 检索（search 模式）的关键词队列：同一站点一条进度、多个 wd ── */
  /** 追加关键词：已存在的（去重键相同）重置为 pending 并清空计数，即「重新初始化状态」 */
  addSearchWords: (siteId: string, words: string[]) => { added: number; total: number }
  listSearchWords: (siteId: string) => SearchWordRow[]
  listPendingSearchWords: (siteId: string) => SearchWordRow[]
  markSearchWord: (
    siteId: string,
    wordKey: string,
    status: SearchWordStatus,
    fetched: number,
    error?: string
  ) => void
  /** 全部关键词退回待检索（进度卡片「重新采集」用） */
  resetSearchWords: (siteId: string) => void
  clearSearchWords: (siteId?: string) => number
  /** 清空全部采集进度与检索关键词（一键清空进度；不动视频数据） */
  clearProgress: () => number
  getVideoDetail: (videoId: number) => VideoDetail | null
  getDetailSource: (sourceId: number) => DetailSourceRow | null
  setDetailIndex: (sourceId: number, patch: DetailIndexPatch) => void
  /** 批量补详情指纹（老库回填用，一页一次事务，不逐行提交） */
  setDetailHashes: (entries: { id: number; hash: string }[]) => void
  touchDetailAccess: (sourceId: number, at: string, thresholdMs: number) => void
  clearDetailIndex: (sourceId: number) => void
  resetDetailIndex: (siteId?: string) => number
  listIndexedDetailSources: (siteId?: string) => { id: number; siteId: string; path: string }[]
}

const CREATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS videos (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  search_text TEXT NOT NULL,
  latest_ts INTEGER NOT NULL DEFAULT 0,
  latest_time TEXT NOT NULL DEFAULT '',
  primary_source_id INTEGER,
  source_count INTEGER NOT NULL DEFAULT 0,
  -- 18+ 判定结果（人工标记 / 任一来源站点 / 任一来源绑定的本地分类命中），由写入路径与
  -- setAdultFilters() 维护；展示端的 18+ 过滤因此只是一次列判断，不再是每行两条 EXISTS
  adult INTEGER NOT NULL DEFAULT 0,
  pic TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  vod_actor TEXT NOT NULL DEFAULT '',
  vod_class TEXT NOT NULL DEFAULT '',
  intro_excerpt TEXT NOT NULL DEFAULT '',
  intro_truncated INTEGER NOT NULL DEFAULT 0,
  -- 主来源详情里的最大集数（A-07 追剧更新用）；0 = 还没有详情缓存
  episode_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_videos_latest ON videos (latest_ts DESC, id DESC);

CREATE TABLE IF NOT EXISTS video_sources (
  id INTEGER PRIMARY KEY,
  site_id TEXT NOT NULL,
  source_video_id TEXT NOT NULL,
  video_id INTEGER NOT NULL REFERENCES videos (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  pic TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  intro_excerpt TEXT NOT NULL DEFAULT '',
  intro_truncated INTEGER NOT NULL DEFAULT 0,
  source_time TEXT NOT NULL DEFAULT '',
  source_ts INTEGER NOT NULL DEFAULT 0,
  category_id TEXT NOT NULL DEFAULT '',
  category_name TEXT NOT NULL DEFAULT '',
  vod_actor TEXT NOT NULL DEFAULT '',
  vod_class TEXT NOT NULL DEFAULT '',
  detail_path TEXT NOT NULL DEFAULT '',
  detail_size INTEGER NOT NULL DEFAULT 0,
  detail_cached_at TEXT NOT NULL DEFAULT '',
  detail_accessed_at TEXT NOT NULL DEFAULT '',
  detail_source_ts INTEGER NOT NULL DEFAULT 0,
  detail_note TEXT NOT NULL DEFAULT '',
  detail_stale INTEGER NOT NULL DEFAULT 0,
  detail_error TEXT NOT NULL DEFAULT '',
  -- 详情内容（简介 + 播放线路）的指纹：采集时用来判断缓存的详情要不要重写
  detail_hash TEXT NOT NULL DEFAULT '',
  last_full_run TEXT NOT NULL DEFAULT '',
  -- 备注最后一次被采集改掉的时间：任何来源改了 note 都让它接管 videos.note
  note_changed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (site_id, source_video_id)
);
CREATE INDEX IF NOT EXISTS idx_video_sources_video ON video_sources (video_id);
CREATE INDEX IF NOT EXISTS idx_video_sources_category ON video_sources (site_id, category_id);
CREATE INDEX IF NOT EXISTS idx_video_sources_site_time ON video_sources (site_id, source_ts DESC);
CREATE INDEX IF NOT EXISTS idx_video_sources_full_run
  ON video_sources (site_id, last_full_run, source_ts);
CREATE INDEX IF NOT EXISTS idx_video_sources_detail
  ON video_sources (site_id, detail_cached_at, detail_size)
  WHERE detail_cached_at <> '';
-- 容量页「按站点统计」要 (site_id, COUNT(DISTINCT video_id))：这条覆盖索引让分组统计只扫索引，
-- 56 万来源从 420ms 降到 90ms 以内（这里是控制台打开「容量」时的热点）
CREATE INDEX IF NOT EXISTS idx_video_sources_site_video ON video_sources (site_id, video_id);

CREATE VIRTUAL TABLE IF NOT EXISTS videos_fts USING fts5(
  search_text,
  content='videos',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS videos_ai AFTER INSERT ON videos BEGIN
  INSERT INTO videos_fts(rowid, search_text) VALUES (new.id, new.search_text);
END;
CREATE TRIGGER IF NOT EXISTS videos_ad AFTER DELETE ON videos BEGIN
  INSERT INTO videos_fts(videos_fts, rowid, search_text)
  VALUES ('delete', old.id, old.search_text);
END;
CREATE TRIGGER IF NOT EXISTS videos_au AFTER UPDATE OF search_text ON videos BEGIN
  INSERT INTO videos_fts(videos_fts, rowid, search_text)
  VALUES ('delete', old.id, old.search_text);
  INSERT INTO videos_fts(rowid, search_text) VALUES (new.id, new.search_text);
END;

CREATE TABLE IF NOT EXISTS cache_sites (
  site_id TEXT PRIMARY KEY,
  address TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- 缓存库自己的小配置：目前只存 18+ 定义的指纹，用来判断 videos.adult 是否已经对齐
CREATE TABLE IF NOT EXISTS cache_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collect_progress (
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
  -- 上次是被应用退出 / 崩溃打断的：启用「启动后继续」的定时计划会在下次启动时接着采
  interrupted INTEGER NOT NULL DEFAULT 0,
  UNIQUE (site_id, mode, fetch_range)
);
CREATE INDEX IF NOT EXISTS idx_collect_progress_site
  ON collect_progress (site_id, updated_at DESC);

-- 检索模式的关键词队列：同一个站点只有一条检索进度（site:search:all），
-- 多个 wd 累积在这张表里，word_key 是归一化后的去重键，已存在的词重置为待检索
CREATE TABLE IF NOT EXISTS collect_search_words (
  site_id TEXT NOT NULL,
  word TEXT NOT NULL,
  word_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'error')),
  fetched INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, word_key)
);

CREATE TABLE IF NOT EXISTS collect_logs (
  id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  site_id TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT '',
  fetch_range TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_collect_logs_created ON collect_logs (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_collect_logs_site ON collect_logs (site_id, created_at DESC);

-- 人工编辑：NULL 表示沿用采集值；hidden 单独控制展示端是否隐藏，默认 0（显示）
CREATE TABLE IF NOT EXISTS video_edits (
  video_id INTEGER PRIMARY KEY,
  note TEXT,
  intro TEXT,
  vod_actor TEXT,
  vod_class TEXT,
  pic TEXT,
  pic_site_id TEXT NOT NULL DEFAULT '',
  hidden INTEGER NOT NULL DEFAULT 0,
  adult INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`

const PRAGMAS = `
PRAGMA cache_size = -32768;
PRAGMA mmap_size = 67108864;
PRAGMA journal_size_limit = 67108864;
PRAGMA wal_autocheckpoint = 1000;
`

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * 让出主线程一个事件循环。
 *
 * node:sqlite 是同步 API，几十万行上的 `GROUP BY` / 全表扫描会把主进程按住几百毫秒——
 * 期间所有 IPC（切控制台分区、采集进度上报、窗口操作）都得排队。分段的批量任务
 * （容量统计、封面清洗、18+ 重建）每段之间必须调这个，把控制权还给事件循环。
 */
function yieldToLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

function progressKey(siteId: string, mode: CollectMode, fetchRange: FetchRange): string {
  return `${siteId}:${mode}:${fetchRange}`
}

function rowToProgress(row: Record<string, unknown> | undefined): VideoCollectProgress | null {
  if (!row) return null
  return {
    id: text(row.id),
    siteId: text(row.site_id),
    mode: row.mode === 'full' ? 'full' : row.mode === 'search' ? 'search' : 'incremental',
    fetchRange: row.fetch_range === '24h' || row.fetch_range === '48h' ? row.fetch_range : 'all',
    status: text(row.status, 'idle') as CollectStatus,
    page: num(row.page),
    pageCount: num(row.page_count),
    recordCount: num(row.record_count),
    pageSize: num(row.page_size),
    fetched: num(row.fetched),
    inserted: num(row.inserted),
    updated: num(row.updated),
    failed: num(row.failed),
    deleted: num(row.deleted),
    error: text(row.error),
    startedAt: text(row.started_at),
    finishedAt: text(row.finished_at),
    updatedAt: text(row.updated_at),
    interrupted: num(row.interrupted) !== 0
  }
}

function rowToDetailSource(row: Record<string, unknown>): DetailSourceRow {
  return {
    id: num(row.id),
    siteId: text(row.site_id),
    sourceVideoId: text(row.source_video_id),
    videoId: num(row.video_id),
    name: text(row.name),
    pic: text(row.pic),
    note: text(row.note),
    sourceTime: text(row.source_time),
    sourceTs: num(row.source_ts),
    categoryId: text(row.category_id),
    categoryName: text(row.category_name),
    vodActor: text(row.vod_actor),
    vodClass: text(row.vod_class),
    detailPath: text(row.detail_path),
    detailSize: num(row.detail_size),
    detailCachedAt: text(row.detail_cached_at),
    detailAccessedAt: text(row.detail_accessed_at),
    detailSourceTs: num(row.detail_source_ts),
    detailNote: text(row.detail_note),
    detailStale: num(row.detail_stale) !== 0,
    detailError: text(row.detail_error),
    detailHash: text(row.detail_hash)
  }
}

/**
 * 列表项的统一查询片段：视频库的列表、按 id 批量取（首页推荐）共用，
 * 保证「人工编辑的覆盖值 + 隐藏 + 已编辑」在两处的口径完全一致。
 */
const VIDEO_ITEM_SELECT = `
  SELECT v.id, v.name,
         COALESCE(e.pic, v.pic) AS pic,
         COALESCE(e.note, v.note) AS note,
         COALESCE(e.intro, v.intro_excerpt) AS intro_excerpt,
         CASE WHEN e.intro IS NOT NULL THEN 0 ELSE v.intro_truncated END AS intro_truncated,
         v.latest_ts, v.latest_time, v.source_count,
         COALESCE(e.vod_actor, v.vod_actor) AS vod_actor,
         COALESCE(e.vod_class, v.vod_class) AS vod_class,
         s.site_id, s.source_video_id, s.category_id, s.category_name,
         COALESCE(e.hidden, 0) AS hidden,
         CASE WHEN e.note IS NOT NULL OR e.intro IS NOT NULL OR e.vod_actor IS NOT NULL
                OR e.vod_class IS NOT NULL OR e.pic IS NOT NULL
              THEN 1 ELSE 0 END AS edited`

const VIDEO_ITEM_FROM = `
  FROM videos v
  JOIN video_sources s ON s.id = v.primary_source_id
  LEFT JOIN video_edits e ON e.video_id = v.id`

function rowToVideoItem(
  raw: Record<string, unknown>,
  candidates: string[] = [],
  adult = false,
  adultManual = false
): VideoListItem {
  return {
    id: num(raw.id),
    name: text(raw.name),
    pic: text(raw.pic),
    picCandidates: candidates,
    note: text(raw.note),
    introExcerpt: text(raw.intro_excerpt),
    introTruncated: num(raw.intro_truncated) !== 0,
    latestTs: num(raw.latest_ts),
    latestTime: text(raw.latest_time),
    sourceCount: num(raw.source_count),
    vodActor: text(raw.vod_actor),
    vodClass: text(raw.vod_class),
    siteId: text(raw.site_id),
    sourceVideoId: text(raw.source_video_id),
    categoryId: text(raw.category_id),
    categoryName: text(raw.category_name),
    hidden: num(raw.hidden) !== 0,
    adult,
    adultManual,
    edited: num(raw.edited) !== 0
  }
}

/**
 * 视频缓存库：列表、搜索、多站合并、进度、详情索引与容量统计。
 * 详情正文不在这里，只有 video_sources.detail_* 索引。
 */
export function createVideoCacheStore(
  file: string,
  options: { defaultPicSiteId?: () => string } = {}
): VideoCacheStore {
  const preferredPicSite = (): string => (options.defaultPicSiteId?.() ?? '').trim()

  /** 禁用站点 id（由主进程在站点增删改 / 恢复备份后同步进来）；为空时查询不多加条件 */
  let disabledSiteIds: string[] = []

  /** 「关闭 18+」总开关；false 时所有查询都不过滤 18+（控制台传 includeAdult 也不影响） */
  let adultHidden = false
  /** 18+ 站点与「18+ 本地分类绑定的在线分类」，由主进程在站点 / 分类 / 绑定变化后同步 */
  let adultSiteIds: string[] = []
  let adultCategoryFilters: { siteId: string; categoryId: string }[] = []
  /** 上面两份列表的集合形态：每次写入视频 / 重建列都要按它们逐条判断 */
  let adultSiteIdSet = new Set<string>()
  let adultPairKeySet = new Set<string>()

  /**
   * `videos.adult` 是否已经与当前 18+ 定义对齐。false 时查询退回原来的 EXISTS 表达式：
   * 结果一样，只是慢一点。首装 / 老库升级后由后台分批重建，重建完才切成列判断。
   */
  let adultReady = false

  /** 后台重建列的任务状态：同一时间只跑一轮，跑的过程中定义又变了就重跑一遍 */
  let adultRebuildRunning = false
  let adultRebuildRestart = false
  /** 正在跑（或刚要跑）的那一轮按哪份定义算；定义没变时重复调用不会再排一轮 */
  let adultRebuildFingerprint = ''

  /** 重建列的固定配置 */
  const ADULT_BATCH = 5000
  const ADULT_FINGERPRINT_KEY = 'adult_fingerprint'

  /** 18+ 过滤条件的去重键（站点 + 在线分类） */
  function adultPairKey(siteId: string, categoryId: string): string {
    return `${siteId}\u0000${categoryId}`
  }

  /**
   * 把一批 (站点, 在线分类) 过滤条件按站点合并成 `site_id = ? AND category_id IN (...)`。
   * 福利这类大类有 149 条绑定但只落在 4 个站点，展开成 149 个 OR 时每行要比 149 次，
   * 合并后只比 4 组 `IN`，结果完全等价。`prefix` 是查询里的表别名（带 `.`）。
   */
  function pairClause(
    prefix: string,
    pairs: { siteId: string; categoryId: string }[]
  ): { sql: string; params: string[] } {
    const bySite = new Map<string, string[]>()
    for (const pair of pairs) {
      const list = bySite.get(pair.siteId)
      if (list) list.push(pair.categoryId)
      else bySite.set(pair.siteId, [pair.categoryId])
    }
    const terms: string[] = []
    const params: string[] = []
    for (const [siteId, categoryIds] of bySite) {
      terms.push(
        `(${prefix}site_id = ? AND ${prefix}category_id IN (${categoryIds
          .map(() => '?')
          .join(', ')}))`
      )
      params.push(siteId, ...categoryIds)
    }
    return { sql: terms.join(' OR '), params }
  }

  /**
   * 「这个视频算不算 18+」：人工标记，或有任一来源落在 18+ 站点 / 18+ 分类的绑定里。
   * `alias` 是 videos 表在调用查询里的别名。只在列没对齐（`adultReady` 为假）时走这条。
   */
  function adultVideoExpr(alias: string): { sql: string; params: string[] } {
    const parts: string[] = []
    const params: string[] = []
    if (adultSiteIds.length > 0) {
      const placeholders = adultSiteIds.map(() => '?').join(', ')
      parts.push(
        `EXISTS (SELECT 1 FROM video_sources ads WHERE ads.video_id = ${alias}.id AND ads.site_id IN (${placeholders}))`
      )
      params.push(...adultSiteIds)
    }
    if (adultCategoryFilters.length > 0) {
      const pairs = pairClause('adc.', adultCategoryFilters)
      parts.push(
        `EXISTS (SELECT 1 FROM video_sources adc WHERE adc.video_id = ${alias}.id AND (${pairs.sql}))`
      )
      params.push(...pairs.params)
    }
    // 人工标记：video_edits 是主键表，这条 EXISTS 只是一次主键探测
    parts.push(
      `EXISTS (SELECT 1 FROM video_edits ade WHERE ade.video_id = ${alias}.id AND ade.adult = 1)`
    )
    return { sql: `(${parts.join(' OR ')})`, params }
  }

  /**
   * 展示侧要排除 18+ 视频时追加的条件；总开关打开或调用方明确要控制台口径时返回 null。
   */
  function hiddenAdultClause(
    alias: string,
    includeAdult?: boolean
  ): { sql: string; params: string[] } | null {
    if (!adultHidden || includeAdult) return null
    // 列对齐后只是一次整数比较；没对齐时退回两条 EXIST（结果一致，慢但只发生在重建期间）
    if (adultReady) return { sql: `${alias}.adult = 0`, params: [] }
    const adult = adultVideoExpr(alias)
    return { sql: `NOT ${adult.sql}`, params: adult.params }
  }

  /**
   * 这次筛选出来的视频是不是**必然**全是 18+：每个 (站点, 分类) 条件本身都已命中 18+。
   * 是的话隐藏 18+ 时结果一定为空，不用查库——「福利」这种整个分类都来自 18+ 站点的
   * 情况，不短路就要把 50 多万条视频整表扫完才能确定没有结果（实测 1.2 秒）。
   */
  function filtersAllAdult(filters?: { siteId: string; categoryId: string }[]): boolean {
    if (!filters || filters.length === 0) return false
    if (adultSiteIdSet.size === 0 && adultPairKeySet.size === 0) return false
    return filters.every(
      (filter) =>
        adultSiteIdSet.has(filter.siteId) ||
        adultPairKeySet.has(adultPairKey(filter.siteId, filter.categoryId))
    )
  }

  function readMeta(key: string): string {
    const row = database().prepare('SELECT value FROM cache_meta WHERE key = ?').get(key) as
      Record<string, unknown> | undefined
    return text(row?.value)
  }

  function writeMeta(key: string, value: string): void {
    database()
      .prepare(
        `INSERT INTO cache_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value)
  }

  /** 当前 18+ 定义的指纹：站点集合 + 在线分类集合，顺序无关 */
  function adultFingerprint(): string {
    return JSON.stringify([[...adultSiteIdSet].sort(), [...adultPairKeySet].sort()])
  }

  /** 展示端按最新时间倒序取「非 18+」视频用的部分索引：只收录 adult = 0 的行 */
  function ensureAdultIndex(connection: DatabaseSync = database()): void {
    connection.exec(
      'CREATE INDEX IF NOT EXISTS idx_videos_visible_latest ON videos (latest_ts DESC, id DESC) WHERE adult = 0'
    )
  }

  /**
   * 单个视频的 18+ 判定（人工编辑变化时用）：优先看人工标记，否则查它有没有命中
   * 18+ 站点 / 18+ 分类的来源。来源变化走 recomputeVideo，不经过这里。
   */
  function refreshVideoAdult(connection: DatabaseSync, videoId: number): void {
    const edit = connection
      .prepare('SELECT adult FROM video_edits WHERE video_id = ?')
      .get(videoId) as Record<string, unknown> | undefined
    let adult = num(edit?.adult) === 1
    if (!adult) {
      const terms: string[] = []
      const params: string[] = []
      if (adultSiteIds.length > 0) {
        terms.push(`site_id IN (${adultSiteIds.map(() => '?').join(', ')})`)
        params.push(...adultSiteIds)
      }
      if (adultCategoryFilters.length > 0) {
        const pairs = pairClause('', adultCategoryFilters)
        terms.push(`(${pairs.sql})`)
        params.push(...pairs.params)
      }
      if (terms.length > 0) {
        adult = Boolean(
          connection
            .prepare(
              `SELECT 1 FROM video_sources WHERE video_id = ? AND (${terms.join(' OR ')}) LIMIT 1`
            )
            .get(videoId, ...params)
        )
      }
    }
    const value = adult ? 1 : 0
    connection
      .prepare('UPDATE videos SET adult = ? WHERE id = ? AND adult <> ?')
      .run(value, videoId, value)
  }

  /** 重建一小段 id 区间的列值：只写真正变了的行 */
  function rebuildAdultBatch(connection: DatabaseSync, from: number, to: number): void {
    const adult = adultVideoExpr('videos')
    const setAdult = `UPDATE videos SET adult = 1
      WHERE id >= ? AND id < ? AND adult = 0 AND ${adult.sql}`
    const clearAdult = `UPDATE videos SET adult = 0
      WHERE id >= ? AND id < ? AND adult = 1 AND NOT ${adult.sql}`
    inTransaction(connection, (tx) => {
      tx.prepare(setAdult).run(from, to, ...adult.params)
      tx.prepare(clearAdult).run(from, to, ...adult.params)
    })
  }

  /**
   * 按当前 18+ 定义重建 `videos.adult`。50 多万条视频要 5 秒左右，所以按 id 区间分批、
   * 批间把主线程让出去：重建期间界面照常可用（查询退回 EXISTS 表达式），重建完才切列。
   * 每批都重新读一次内存里的定义，跑到一半定义变了就从头再来。
   */
  async function runAdultRebuild(): Promise<void> {
    adultRebuildRunning = true
    try {
      for (;;) {
        adultRebuildRestart = false
        const connection = db
        if (!connection) return
        adultRebuildFingerprint = adultFingerprint()
        const maxId = num(
          (connection.prepare('SELECT MAX(id) AS n FROM videos').get() as Record<string, unknown>)
            ?.n
        )
        for (let from = 0; from <= maxId; from += ADULT_BATCH) {
          if (adultRebuildRestart || db !== connection) break
          rebuildAdultBatch(connection, from, from + ADULT_BATCH)
          await yieldToLoop()
        }
        if (db !== connection) return
        if (!adultRebuildRestart) {
          // 指纹最后落盘：中途退出 / 崩溃时下次启动会整轮重来，不会留下半套值
          writeMeta(ADULT_FINGERPRINT_KEY, adultFingerprint())
          ensureAdultIndex(connection)
          adultReady = true
          return
        }
      }
    } catch (error) {
      // 重建失败（磁盘 / 库损坏）不拖垮应用：继续用 EXISTS 兜底，下次启动再试
      console.error('18+ 索引重建失败', error)
    } finally {
      adultRebuildRunning = false
      if (adultRebuildRestart) {
        adultRebuildRestart = false
        scheduleAdultRebuild()
      }
    }
  }

  function scheduleAdultRebuild(): void {
    adultReady = false
    const fingerprint = adultFingerprint()
    if (adultRebuildRunning) {
      // 定义没变（启动时 refreshAdultVisibility 会连着调好几次）就不用打断这一轮
      if (adultRebuildFingerprint !== fingerprint) adultRebuildRestart = true
      return
    }
    adultRebuildFingerprint = fingerprint
    void runAdultRebuild()
  }

  /**
   * 「这个视频至少还有一个启用站点的来源」——禁用站点的来源不算数。
   * 没有禁用站点时返回 null，调用方保持原查询（不多付一条 EXISTS）。
   */
  function visibleSourceClause(alias: string): { sql: string; params: string[] } | null {
    if (disabledSiteIds.length === 0) return null
    const placeholders = disabledSiteIds.map(() => '?').join(', ')
    return {
      sql: `EXISTS (SELECT 1 FROM video_sources ds WHERE ds.video_id = ${alias}.id AND ds.site_id NOT IN (${placeholders}))`,
      params: [...disabledSiteIds]
    }
  }

  /** 缓存库行 -> 选图规则需要的最小结构 */
  const asPicSources = (rows: Record<string, unknown>[]): PicSource[] =>
    rows.map((row) => ({ siteId: text(row.site_id), pic: text(row.pic) }))

  /** 一批视频里哪些是 18+：控制台角标、播放页拦截都走这一条 */
  function listAdultVideoIds(videoIds: number[]): number[] {
    const ids = [...new Set(videoIds.filter((id) => Number.isInteger(id) && id > 0))]
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(', ')
    // 列对齐后只是一次主键 + 整数判断，不再逐条跑两条 EXISTS
    if (adultReady) {
      const rows = database()
        .prepare(`SELECT id FROM videos WHERE id IN (${placeholders}) AND adult = 1`)
        .all(...ids) as Record<string, unknown>[]
      return rows.map((row) => num(row.id))
    }
    const adult = adultVideoExpr('v')
    const rows = database()
      .prepare(`SELECT v.id AS id FROM videos v WHERE v.id IN (${placeholders}) AND ${adult.sql}`)
      .all(...ids, ...adult.params) as Record<string, unknown>[]
    return rows.map((row) => num(row.id))
  }

  /** 一批视频里哪些是「人工标记」的 18+：编辑弹窗只回显这一份 */
  function listManualAdultVideoIds(videoIds: number[]): number[] {
    const ids = [...new Set(videoIds.filter((id) => Number.isInteger(id) && id > 0))]
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(', ')
    const rows = database()
      .prepare(
        `SELECT video_id AS id FROM video_edits WHERE adult = 1 AND video_id IN (${placeholders})`
      )
      .all(...ids) as Record<string, unknown>[]
    return rows.map((row) => num(row.id))
  }

  /**
   * 一次查询取齐一批视频的所有来源 pic，按默认站点优先排成候选列表。
   * 列表查询只多这一条 SELECT，不碰静态的 VIDEO_ITEM_SELECT / VIDEO_ITEM_FROM。
   */
  function candidatesFor(videoIds: number[]): Map<number, string[]> {
    const result = new Map<number, string[]>()
    const ids = [...new Set(videoIds.filter((id) => Number.isInteger(id) && id > 0))]
    if (ids.length === 0) return result
    const placeholders = ids.map(() => '?').join(', ')
    const rows = database()
      .prepare(
        `SELECT video_id, site_id, pic FROM video_sources
         WHERE video_id IN (${placeholders}) ORDER BY video_id, source_ts DESC, id ASC`
      )
      .all(...ids) as Record<string, unknown>[]
    const grouped = new Map<number, PicSource[]>()
    for (const row of rows) {
      const videoId = num(row.video_id)
      const group = grouped.get(videoId) ?? []
      group.push({ siteId: text(row.site_id), pic: text(row.pic) })
      grouped.set(videoId, group)
    }
    const preferred = preferredPicSite()
    for (const [videoId, sources] of grouped) result.set(videoId, picCandidates(sources, preferred))
    return result
  }

  let db: DatabaseSync | null = null

  function database(): DatabaseSync {
    if (!db) throw new Error('视频缓存库尚未初始化')
    return db
  }

  /**
   * `collect_progress.mode` 的 CHECK 是建表时写死的，后来新增的 `search` 模式
   * 在 SQLite 里没法用 ALTER 改，只能重建一次表（行数很少，几毫秒）。
   * 迁移幂等：建表语句里已经包含 search 就跳过。
   */
  function migrateProgressMode(connection: DatabaseSync): void {
    const row = connection
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'collect_progress'")
      .get() as Record<string, unknown> | undefined
    const sql = text(row?.sql)
    if (!sql || sql.includes("'search'")) return
    inTransaction(connection, (tx) => {
      tx.exec('DROP TABLE IF EXISTS collect_progress_next')
      tx.exec(`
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
      tx.exec(`
INSERT INTO collect_progress_next
  (id, site_id, mode, fetch_range, status, page, page_count, record_count, page_size,
   fetched, inserted, updated, failed, deleted, error, started_at, finished_at, updated_at)
SELECT id, site_id, mode, fetch_range, status, page, page_count, record_count, page_size,
       fetched, inserted, updated, failed, deleted, error, started_at, finished_at, updated_at
FROM collect_progress`)
      tx.exec('DROP TABLE collect_progress')
      tx.exec('ALTER TABLE collect_progress_next RENAME TO collect_progress')
      tx.exec(
        'CREATE INDEX IF NOT EXISTS idx_collect_progress_site ON collect_progress (site_id, updated_at DESC)'
      )
    })
  }

  function initSchema(connection: DatabaseSync): void {
    connection.exec(PRAGMAS)
    connection.exec(CREATE_SCHEMA)
    migrateProgressMode(connection)
    // 后加列：老库补上（新库建表时已经有了），保持迁移幂等
    const columns = new Set(
      (
        connection.prepare('PRAGMA table_info(video_sources)').all() as Record<string, unknown>[]
      ).map((row) => text(row.name))
    )
    if (!columns.has('detail_hash')) {
      connection.exec("ALTER TABLE video_sources ADD COLUMN detail_hash TEXT NOT NULL DEFAULT ''")
    }
    if (!columns.has('note_changed_at')) {
      connection.exec(
        "ALTER TABLE video_sources ADD COLUMN note_changed_at TEXT NOT NULL DEFAULT ''"
      )
    }
    // 人工 18+ 标记：老库没有这一列，补上（已有视频默认不是 18+）
    const editColumns = new Set(
      (connection.prepare('PRAGMA table_info(video_edits)').all() as Record<string, unknown>[]).map(
        (row) => text(row.name)
      )
    )
    if (!editColumns.has('adult')) {
      connection.exec('ALTER TABLE video_edits ADD COLUMN adult INTEGER NOT NULL DEFAULT 0')
    }
    // 18+ 判定结果列：老库补上，值全为 0，随后由 setAdultFilters() 在后台按当前定义重建
    const videoColumns = new Set(
      (connection.prepare('PRAGMA table_info(videos)').all() as Record<string, unknown>[]).map(
        (row) => text(row.name)
      )
    )
    if (!videoColumns.has('adult')) {
      connection.exec('ALTER TABLE videos ADD COLUMN adult INTEGER NOT NULL DEFAULT 0')
    }
    // 集数（A-07 追剧更新）：老库补上，默认 0 = 还没有详情缓存
    if (!videoColumns.has('episode_count')) {
      connection.exec('ALTER TABLE videos ADD COLUMN episode_count INTEGER NOT NULL DEFAULT 0')
    }
    // 采集进度的「被应用退出打断」标记：老库补上，已存在的行按 0 处理（不会被启动流程自动重跑）
    const progressColumns = new Set(
      (
        connection.prepare('PRAGMA table_info(collect_progress)').all() as Record<string, unknown>[]
      ).map((row) => text(row.name))
    )
    if (!progressColumns.has('interrupted')) {
      connection.exec(
        'ALTER TABLE collect_progress ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0'
      )
    }
    connection.exec('PRAGMA user_version = 1')
  }

  function ensureSite(site: { id: string; address: string; format: string }): void {
    database()
      .prepare(
        `INSERT INTO cache_sites (site_id, address, format, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (site_id) DO UPDATE SET
           address = excluded.address,
           format = excluded.format,
           updated_at = excluded.updated_at`
      )
      .run(site.id, site.address, site.format, new Date().toISOString())
  }

  function recomputeVideo(connection: DatabaseSync, videoId: number, now: string): void {
    const sources = connection
      .prepare(
        `SELECT id, name, pic, note, note_changed_at, intro_excerpt, intro_truncated, source_ts,
                source_time, site_id, category_id, vod_actor, vod_class
         FROM video_sources
         WHERE video_id = ?
         ORDER BY source_ts DESC, id ASC`
      )
      .all(videoId) as Record<string, unknown>[]

    if (sources.length === 0) {
      connection.prepare('DELETE FROM video_edits WHERE video_id = ?').run(videoId)
      connection.prepare('DELETE FROM videos WHERE id = ?').run(videoId)
      return
    }

    const primary = sources[0]
    const pick = (field: string): unknown => {
      const own = primary[field]
      if (own !== '' && own !== null && own !== undefined) return own
      for (const source of sources) {
        const value = source[field]
        if (value !== '' && value !== null && value !== undefined) return value
      }
      return own ?? ''
    }
    /**
     * 备注是唯一「谁最新改的就听谁」的字段：任何站点（不管是不是主来源）在采集时改了
     * note，都会在 writePage 里打上 note_changed_at，这里取时间最大的那条覆盖主来源的
     * 备注；老数据没有这个时间（全为 ''）时退回原来的「主来源优先、为空回落」。
     */
    const noteSource = sources.reduce<Record<string, unknown> | null>((best, source) => {
      const changedAt = text(source.note_changed_at)
      if (!changedAt || !text(source.note)) return best
      if (!best) return source
      return changedAt > text(best.note_changed_at) ? source : best
    }, null)
    const primaryName = text(primary.name)
    const searchText = makeSearchText(primaryName)
    const latestTs = Math.max(...sources.map((source) => num(source.source_ts)))
    const introSource = sources.find((source) => text(source.intro_excerpt)) ?? primary

    const old = connection
      .prepare(
        `SELECT v.name, v.search_text, v.latest_ts, v.latest_time, v.primary_source_id,
                v.source_count, v.pic, v.note, v.vod_actor, v.vod_class, v.intro_excerpt,
                v.intro_truncated, v.adult, COALESCE(e.adult, 0) AS manual_adult
         FROM videos v LEFT JOIN video_edits e ON e.video_id = v.id
         WHERE v.id = ?`
      )
      .get(videoId) as Record<string, unknown> | undefined
    if (!old) return

    // 18+ 判定跟着这次写入的来源一起算：来源集合变了，视频的 18+ 归属也可能变
    const adult =
      num(old.manual_adult) === 1 ||
      sources.some(
        (source) =>
          adultSiteIdSet.has(text(source.site_id)) ||
          adultPairKeySet.has(adultPairKey(text(source.site_id), text(source.category_id)))
      )
    const next = {
      name: primaryName,
      searchText,
      latestTs,
      latestTime: text(pick('source_time')),
      primarySourceId: num(primary.id),
      sourceCount: sources.length,
      pic: resolvePic(asPicSources(sources), preferredPicSite()),
      note: text(noteSource ? noteSource.note : pick('note')),
      vodActor: text(pick('vod_actor')),
      vodClass: text(pick('vod_class')),
      introExcerpt: text(introSource.intro_excerpt),
      introTruncated: num(introSource.intro_truncated) !== 0 ? 1 : 0,
      adult: adult ? 1 : 0
    }

    const changed =
      text(old.name) !== next.name ||
      text(old.search_text) !== next.searchText ||
      num(old.latest_ts) !== next.latestTs ||
      text(old.latest_time) !== next.latestTime ||
      num(old.primary_source_id) !== next.primarySourceId ||
      num(old.source_count) !== next.sourceCount ||
      text(old.pic) !== next.pic ||
      text(old.note) !== next.note ||
      text(old.vod_actor) !== next.vodActor ||
      text(old.vod_class) !== next.vodClass ||
      text(old.intro_excerpt) !== next.introExcerpt ||
      num(old.intro_truncated) !== next.introTruncated ||
      num(old.adult) !== next.adult
    if (!changed) return

    const columns: string[] = []
    const values: (string | number | null)[] = []
    if (text(old.name) !== next.name) {
      columns.push('name = ?')
      values.push(next.name)
    }
    if (text(old.search_text) !== next.searchText) {
      columns.push('search_text = ?')
      values.push(next.searchText)
    }
    columns.push(
      'latest_ts = ?',
      'latest_time = ?',
      'primary_source_id = ?',
      'source_count = ?',
      'pic = ?',
      'note = ?',
      'vod_actor = ?',
      'vod_class = ?',
      'intro_excerpt = ?',
      'intro_truncated = ?',
      'adult = ?',
      'updated_at = ?'
    )
    values.push(
      next.latestTs,
      next.latestTime,
      next.primarySourceId,
      next.sourceCount,
      next.pic,
      next.note,
      next.vodActor,
      next.vodClass,
      next.introExcerpt,
      next.introTruncated,
      next.adult,
      now,
      videoId
    )
    connection.prepare(`UPDATE videos SET ${columns.join(', ')} WHERE id = ?`).run(...values)
  }

  function recomputeVideos(videoIds: number[]): void {
    if (videoIds.length === 0) return
    const connection = database()
    const now = new Date().toISOString()
    inTransaction(connection, (tx) => {
      for (const id of new Set(videoIds)) recomputeVideo(tx, id, now)
    })
  }

  function writePage(
    siteId: string,
    items: CollectedVideo[],
    runToken: string,
    fullAll: boolean
  ): PageWriteResult {
    const connection = database()
    const now = new Date().toISOString()
    const nowTs = Date.now()
    const result: PageWriteResult = {
      fetched: items.length,
      inserted: 0,
      updated: 0,
      failed: 0,
      sourceIds: [],
      videoIds: []
    }
    const affected = new Set<number>()

    inTransaction(connection, (tx) => {
      const selectVideo = tx.prepare('SELECT id FROM videos WHERE name_key = ?')
      const insertVideo = tx.prepare(
        `INSERT INTO videos
           (name, name_key, search_text, latest_ts, latest_time, primary_source_id, source_count,
            pic, note, vod_actor, vod_class, intro_excerpt, intro_truncated, created_at, updated_at)
         VALUES (?, ?, ?, 0, '', NULL, 0, '', '', '', '', '', 0, ?, ?)`
      )
      const selectSource = tx.prepare(
        `SELECT id, video_id, name, pic, note, intro_excerpt, intro_truncated, source_time,
                source_ts, category_id, category_name, vod_actor, vod_class,
                detail_cached_at, detail_source_ts, detail_note, last_full_run
         FROM video_sources WHERE site_id = ? AND source_video_id = ?`
      )
      const insertSource = tx.prepare(
        `INSERT INTO video_sources
           (site_id, source_video_id, video_id, name, pic, note, intro_excerpt, intro_truncated,
            source_time, source_ts, category_id, category_name, vod_actor, vod_class,
            last_full_run, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      const updateSource = tx.prepare(
        `UPDATE video_sources SET
           video_id = ?, name = ?, pic = ?, note = ?, intro_excerpt = ?, intro_truncated = ?,
           source_time = ?, source_ts = ?, category_id = ?, category_name = ?,
           vod_actor = ?, vod_class = ?,
           detail_stale = CASE WHEN ? = 1 THEN 1 ELSE detail_stale END,
           note_changed_at = CASE WHEN ? = 1 THEN ? ELSE note_changed_at END,
           last_full_run = CASE WHEN ? = 1 THEN ? ELSE last_full_run END,
           updated_at = CASE WHEN ? = 1 THEN ? ELSE updated_at END
         WHERE id = ?`
      )
      const updateRunToken = tx.prepare('UPDATE video_sources SET last_full_run = ? WHERE id = ?')

      for (const item of items) {
        const sourceVideoId = truncate(String(item.sourceVideoId ?? '').trim(), 128)
        const name = truncate(String(item.name ?? '').trim(), 300)
        if (!sourceVideoId || !name) {
          result.failed += 1
          continue
        }

        const nameKey = makeNameKey(name) || name
        let videoId: number
        const existingVideo = selectVideo.get(nameKey) as Record<string, unknown> | undefined
        if (existingVideo) {
          videoId = num(existingVideo.id)
        } else {
          const inserted = insertVideo.run(name, nameKey, makeSearchText(name), now, now)
          videoId = num(inserted.lastInsertRowid)
        }
        // 在线检索要按本页涉及的视频回读合并结果：内容没变化也算
        result.videoIds.push(videoId)

        const intro = makeExcerpt(item.intro ?? '')
        const sourceTime = truncate(String(item.sourceTime ?? '').trim(), 40)
        const sourceTs = item.sourceTs > 0 ? item.sourceTs : nowTs
        const categoryId = truncate(String(item.categoryId ?? '').trim(), 64)
        const categoryName = truncate(String(item.categoryName ?? '').trim(), 120)
        const pic = truncate(String(item.pic ?? '').trim(), 2048)
        const note = truncate(String(item.note ?? '').trim(), 500)
        const vodActor = truncate(String(item.actor ?? '').trim(), 1000)
        const vodClass = truncate(String(item.vodClass ?? '').trim(), 500)

        const existing = selectSource.get(siteId, sourceVideoId) as
          Record<string, unknown> | undefined
        if (!existing) {
          const inserted = insertSource.run(
            siteId,
            sourceVideoId,
            videoId,
            name,
            pic,
            note,
            intro.text,
            intro.truncated ? 1 : 0,
            sourceTime,
            sourceTs,
            categoryId,
            categoryName,
            vodActor,
            vodClass,
            fullAll ? runToken : '',
            now,
            now
          )
          result.inserted += 1
          result.sourceIds.push(num(inserted.lastInsertRowid))
          affected.add(videoId)
          continue
        }

        const sourceId = num(existing.id)
        result.sourceIds.push(sourceId)
        const oldVideoId = num(existing.video_id)
        const merged = {
          videoId,
          name,
          pic: pic || text(existing.pic),
          note: note || text(existing.note),
          introExcerpt: intro.text || text(existing.intro_excerpt),
          introTruncated: intro.text ? (intro.truncated ? 1 : 0) : num(existing.intro_truncated),
          sourceTime: sourceTime || text(existing.source_time),
          sourceTs: item.sourceTs > 0 ? sourceTs : num(existing.source_ts, nowTs),
          categoryId: categoryId || text(existing.category_id),
          categoryName: categoryName || text(existing.category_name),
          vodActor: vodActor || text(existing.vod_actor),
          vodClass: vodClass || text(existing.vod_class)
        }
        const changed =
          oldVideoId !== merged.videoId ||
          text(existing.name) !== merged.name ||
          text(existing.pic) !== merged.pic ||
          text(existing.note) !== merged.note ||
          text(existing.intro_excerpt) !== merged.introExcerpt ||
          num(existing.intro_truncated) !== merged.introTruncated ||
          text(existing.source_time) !== merged.sourceTime ||
          num(existing.source_ts) !== merged.sourceTs ||
          text(existing.category_id) !== merged.categoryId ||
          text(existing.category_name) !== merged.categoryName ||
          text(existing.vod_actor) !== merged.vodActor ||
          text(existing.vod_class) !== merged.vodClass
        const stale =
          text(existing.detail_cached_at) !== '' &&
          (merged.sourceTs !== num(existing.detail_source_ts) ||
            merged.note !== text(existing.detail_note))
        // 备注被改过就记下时间：不管这条是不是主来源，videos.note 都要跟着这个新备注走
        const noteChanged = text(existing.note) !== merged.note
        const tokenChanged = fullAll && text(existing.last_full_run) !== runToken

        if (changed || stale || tokenChanged) {
          updateSource.run(
            merged.videoId,
            merged.name,
            merged.pic,
            merged.note,
            merged.introExcerpt,
            merged.introTruncated,
            merged.sourceTime,
            merged.sourceTs,
            merged.categoryId,
            merged.categoryName,
            merged.vodActor,
            merged.vodClass,
            stale ? 1 : 0,
            noteChanged ? 1 : 0,
            now,
            fullAll ? 1 : 0,
            runToken,
            changed ? 1 : 0,
            now,
            sourceId
          )
        } else if (fullAll) {
          updateRunToken.run(runToken, sourceId)
        }
        if (changed) result.updated += 1
        // 只有这条来源的内容 / 归属真的变了才需要重算视频聚合值；
        // 未变（或只更新全量 token、只标详情过期）时重算结果一定相同，白白多 2 条 SELECT
        if (changed) {
          if (oldVideoId !== merged.videoId) affected.add(oldVideoId)
          affected.add(merged.videoId)
        }
      }

      for (const id of affected) recomputeVideo(tx, id, now)
    })

    result.videoIds = [...new Set(result.videoIds)]
    return result
  }

  /**
   * 全量替换时要删掉的旧来源。
   * `runStartedAt` 多一道保护：在线检索可能在本次全量跑到一半时写入来源，这些行的
   * `source_ts` 往往是站点给的旧时间，只看它会被收尾替换当成「本次未返回」误删。
   * 本任务开始之后才被别处更新过的行一律不算旧（下一轮全量再收拾）。
   */
  function listStaleSources(
    siteId: string,
    runToken: string,
    runStartTs: number,
    runStartedAt: string,
    limit: number
  ): StaleSource[] {
    return database()
      .prepare(
        `SELECT id, source_video_id, video_id
         FROM video_sources
         WHERE site_id = ? AND last_full_run <> ? AND source_ts <= ? AND updated_at <= ?
         LIMIT ?`
      )
      .all(siteId, runToken, runStartTs, runStartedAt, limit)
      .map((row) => {
        const raw = row as Record<string, unknown>
        return {
          id: num(raw.id),
          sourceVideoId: text(raw.source_video_id),
          videoId: num(raw.video_id)
        }
      })
  }

  function deleteSources(ids: number[]): number {
    if (ids.length === 0) return 0
    const connection = database()
    let deleted = 0
    const videoIds = new Set<number>()
    inTransaction(connection, (tx) => {
      const select = tx.prepare('SELECT video_id FROM video_sources WHERE id = ?')
      const remove = tx.prepare('DELETE FROM video_sources WHERE id = ?')
      for (const id of ids) {
        const row = select.get(id) as Record<string, unknown> | undefined
        if (!row) continue
        videoIds.add(num(row.video_id))
        deleted += Number(remove.run(id).changes)
      }
      const now = new Date().toISOString()
      for (const videoId of videoIds) recomputeVideo(tx, videoId, now)
    })
    return deleted
  }

  function listCacheSites(): { siteId: string; address: string; format: string }[] {
    return (
      database().prepare('SELECT site_id, address, format FROM cache_sites').all() as Record<
        string,
        unknown
      >[]
    ).map((row) => ({
      siteId: text(row.site_id),
      address: text(row.address),
      format: text(row.format)
    }))
  }

  /**
   * 清掉已经没有任何来源的视频，连同它们的人工编辑一起。
   *
   * 正常流程（`removeSite`、`deleteSources`、`writePage`）都不会留下这种行，所以这里只在
   * 两处用到：删站点兜底，以及容量页那个手动修复入口。`videos_ad` 触发器会同步清 FTS 索引。
   * 顺序不能反：`video_edits` 没有外键，视频删掉之后再找编辑就找不到 id 了。
   */
  function deleteOrphanVideos(connection: DatabaseSync): { videos: number; edits: number } {
    const orphan = `SELECT v.id FROM videos v
                    WHERE NOT EXISTS (SELECT 1 FROM video_sources s WHERE s.video_id = v.id)`
    const edits = Number(
      connection
        .prepare(
          `DELETE FROM video_edits
            WHERE video_id NOT IN (SELECT id FROM videos) OR video_id IN (${orphan})`
        )
        .run().changes
    )
    const videos = Number(
      connection.prepare(`DELETE FROM videos WHERE id IN (${orphan})`).run().changes
    )
    return { videos, edits }
  }

  /**
   * 删掉一个站点的全部来源，并处理因此失去来源的视频。
   *
   * 早先的写法是对 `SELECT DISTINCT video_id` 出来的每一部视频都跑一次 `recomputeVideo`：
   * 实测 5.5 万部要 6.2s，占整个清理的八成，但这些视频里绝大多数删完来源后一条来源都不剩
   * （只有跨站同名合并的那几百部还有别的站点来源）。所以先把这批 video_id 记进临时表，
   * 删完来源后只重算「还有来源」的那一部分，其余孤儿视频走 `deleteOrphanVideos` 整批删掉：
   * 同一份数据 7.7s → 1.4s。
   */
  function removeSite(siteId: string): { sources: number; videos: number; shared: number } {
    const connection = database()
    let sources = 0
    let affected = 0
    let shared = 0
    inTransaction(connection, (tx) => {
      // 临时表属于这个连接（不写进库文件），每次清理前清空
      tx.exec('CREATE TEMP TABLE IF NOT EXISTS purge_videos (id INTEGER PRIMARY KEY)')
      tx.exec('DELETE FROM purge_videos')
      tx.prepare(
        `INSERT OR IGNORE INTO purge_videos (id)
         SELECT DISTINCT video_id FROM video_sources WHERE site_id = ?`
      ).run(siteId)
      const counted = tx.prepare('SELECT COUNT(*) AS n FROM purge_videos').get() as Record<
        string,
        unknown
      >
      affected = num(counted?.n)
      sources = Number(
        tx.prepare('DELETE FROM video_sources WHERE site_id = ?').run(siteId).changes
      )
      tx.prepare('DELETE FROM collect_progress WHERE site_id = ?').run(siteId)
      tx.prepare('DELETE FROM collect_search_words WHERE site_id = ?').run(siteId)
      tx.prepare('DELETE FROM cache_sites WHERE site_id = ?').run(siteId)
      // 还有别的站点来源的才需要重新挑主来源（片名、封面、简介都跟着变）
      const survivors = tx
        .prepare(
          `SELECT DISTINCT s.video_id AS id
             FROM video_sources s JOIN purge_videos p ON p.id = s.video_id`
        )
        .all() as Record<string, unknown>[]
      shared = survivors.length
      const now = new Date().toISOString()
      for (const row of survivors) recomputeVideo(tx, num(row.id), now)
      deleteOrphanVideos(tx)
    })
    return { sources, videos: affected - shared, shared }
  }

  /** 容量页的手动修复：一次清掉库里所有没有来源的视频 */
  function purgeOrphanVideos(): { videos: number; edits: number } {
    const connection = database()
    let result = { videos: 0, edits: 0 }
    inTransaction(connection, (tx) => {
      result = deleteOrphanVideos(tx)
    })
    return result
  }

  /**
   * 按默认封面来源批量重写已有封面（控制台「预览」里的「一键清洗」）。
   * 游标分批 + 批间让出主线程，避免几万部视频把主进程卡死；取消在批次边界生效。
   */
  async function cleanPics(
    siteId: string,
    onProgress: (progress: PicCleanProgress) => void,
    isCancelled: () => boolean
  ): Promise<PicCleanResult> {
    const connection = database()
    const counted = connection.prepare('SELECT COUNT(*) AS n FROM videos').get() as Record<
      string,
      unknown
    >
    const total = num(counted?.n)
    let processed = 0
    let changed = 0
    let skipped = 0
    let lastId = 0
    const batchSize = 500
    while (true) {
      if (isCancelled()) return { ok: true, total, changed, skipped, cancelled: true }
      const rows = connection
        .prepare('SELECT id, pic FROM videos WHERE id > ? ORDER BY id LIMIT ?')
        .all(lastId, batchSize) as Record<string, unknown>[]
      if (rows.length === 0) break
      const ids = rows.map((row) => num(row.id))
      const placeholders = ids.map(() => '?').join(', ')
      const sourceRows = connection
        .prepare(
          `SELECT video_id, site_id, pic FROM video_sources
           WHERE video_id IN (${placeholders}) ORDER BY video_id, source_ts DESC, id ASC`
        )
        .all(...ids) as Record<string, unknown>[]
      const grouped = new Map<number, PicSource[]>()
      for (const row of sourceRows) {
        const videoId = num(row.video_id)
        const group = grouped.get(videoId) ?? []
        group.push({ siteId: text(row.site_id), pic: text(row.pic) })
        grouped.set(videoId, group)
      }
      // 人工封面改的是 video_edits.pic，显示端始终优先它；基图仍然跟着规则更新，
      // 这样以后撤掉人工封面时不会留下旧图。这里只把它们从「显示会变」的计数里拆出去。
      const manualIds = new Set(
        (
          connection
            .prepare(
              `SELECT video_id FROM video_edits
               WHERE video_id IN (${placeholders}) AND pic IS NOT NULL AND pic <> ''`
            )
            .all(...ids) as Record<string, unknown>[]
        ).map((row) => num(row.video_id))
      )
      const wantedById = new Map<number, string>()
      for (const videoId of ids) {
        wantedById.set(videoId, resolvePic(grouped.get(videoId) ?? [], siteId))
      }
      const now = new Date().toISOString()
      inTransaction(connection, (tx) => {
        const update = tx.prepare('UPDATE videos SET pic = ?, updated_at = ? WHERE id = ?')
        for (const row of rows) {
          const videoId = num(row.id)
          const wanted = wantedById.get(videoId) ?? ''
          if (text(row.pic) !== wanted) {
            update.run(wanted, now, videoId)
            if (manualIds.has(videoId)) skipped += 1
            else changed += 1
          }
        }
      })
      processed += rows.length
      lastId = ids[ids.length - 1]
      onProgress({
        processed,
        total,
        changed,
        skipped,
        percent: total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 100
      })
      await yieldToLoop()
    }
    return { ok: true, total, changed, skipped, cancelled: false }
  }

  /** 样张池大小：一次统计顺手存下的候选，够「换一批」轮十几轮（每轮 8 条） */
  const PIC_SAMPLE_POOL = 48
  /** 一批处理的视频数：52 万部整库扫下来单批 8ms 上下，批间让出不会卡住主进程 */
  const PIC_STATS_BATCH = 1000

  /**
   * 封面规则统计 + 效果抽样。
   *
   * 以前是一条 SQL 一次算完（52 万部的库实测 8.5 秒，主进程整个停住）；现在按 id 游标
   * 分批扫，每批之间 `setImmediate` 让出，单批 10ms 以内、整库 1.7 秒左右，主进程始终能
   * 处理别的 IPC。分站覆盖、待同步、无封面都在同一趟里数完，不再额外跑一条全表 GROUP BY。
   *
   * 选图规则直接复用 `resolvePic`，和采集 / 同步用的是同一份：以前 SQL 里手写的三段
   * COALESCE 在主来源没有封面时不会回落到「第一个非空来源」，会算出一批「说会变、同步却不变」
   * 的视频，这里一并修正。
   *
   * 样张用蓄水池抽样各留一池（会变的 / 不变的），`videos:pics:stats` 的「换一批」在池子里
   * 轮换，不用再 ORDER BY RANDOM() 扫一遍全库（1.2 秒）。
   */
  async function scanPicStats(
    siteId: string,
    isCancelled: () => boolean
  ): Promise<PicStatsScan | null> {
    const connection = database()
    const batchStmt = connection.prepare(
      `SELECT v.id, v.name, v.pic, e.pic AS edit_pic
         FROM videos v LEFT JOIN video_edits e ON e.video_id = v.id
        WHERE v.id > ?
        ORDER BY v.id
        LIMIT ?`
    )
    // 按 id 区间取来源：正常的 id 是连续的，区间扫描走 idx_video_sources_video
    const sourceStmt = connection.prepare(
      `SELECT video_id, site_id, pic
         FROM video_sources
        WHERE video_id >= ? AND video_id <= ?
        ORDER BY video_id, source_ts DESC, id ASC`
    )
    const counts = { total: 0, covered: 0, stale: 0, empty: 0, manual: 0 }
    const coverage = new Map<string, number>()
    const changed: PicSample[] = []
    const same: PicSample[] = []
    let changedSeen = 0
    let sameSeen = 0

    const pushSample = (pool: PicSample[], sample: PicSample, seen: number): void => {
      if (pool.length < PIC_SAMPLE_POOL) {
        pool.push(sample)
        return
      }
      // 蓄水池抽样：保证池子不是「最前面那几十部」
      const index = Math.floor(Math.random() * seen)
      if (index < PIC_SAMPLE_POOL) pool[index] = sample
    }

    let lastId = 0
    for (;;) {
      if (isCancelled()) return null
      const rows = batchStmt.all(lastId, PIC_STATS_BATCH) as Record<string, unknown>[]
      if (rows.length === 0) break
      const firstId = num(rows[0].id)
      lastId = num(rows[rows.length - 1].id)
      const sourceRows = sourceStmt.all(firstId, lastId) as Record<string, unknown>[]
      const grouped = new Map<number, PicSource[]>()
      for (const row of sourceRows) {
        const videoId = num(row.video_id)
        const list = grouped.get(videoId) ?? []
        list.push({ siteId: text(row.site_id), pic: text(row.pic) })
        grouped.set(videoId, list)
      }

      for (const row of rows) {
        const videoId = num(row.id)
        const sources = grouped.get(videoId) ?? []
        const rawEdit = row.edit_pic
        // 和 SQL 的 COALESCE(e.pic, v.pic) 一致：人工封面（非空）优先，空串也算「改成了空」
        const hasEdit = typeof rawEdit === 'string'
        const editPic = hasEdit ? (rawEdit as string) : ''
        const manual = editPic !== ''
        const currentPic = hasEdit ? editPic : text(row.pic)
        const nextPic = resolvePic(sources, siteId)
        counts.total += 1
        if (manual) counts.manual += 1
        const hit = sources.some((source) => source.siteId === siteId && source.pic !== '')
        if (hit) counts.covered += 1
        // 分站覆盖：同一部视频在同一站点只算一次（对应原来的 COUNT(DISTINCT video_id)）
        const seenSites = new Set<string>()
        for (const source of sources) {
          if (source.pic === '' || seenSites.has(source.siteId)) continue
          seenSites.add(source.siteId)
          coverage.set(source.siteId, (coverage.get(source.siteId) ?? 0) + 1)
        }
        if (manual) continue
        if (currentPic !== nextPic) counts.stale += 1
        if (nextPic === '') counts.empty += 1
        const sample: PicSample = {
          videoId,
          name: text(row.name),
          currentPic,
          nextPic,
          changed: currentPic !== nextPic,
          manual: false
        }
        if (sample.changed) {
          changedSeen += 1
          pushSample(changed, sample, changedSeen)
        } else {
          sameSeen += 1
          pushSample(same, sample, sameSeen)
        }
      }
      // 让出主线程：一批 8ms 上下，别的 IPC、窗口操作能插进来
      await yieldToLoop()
    }

    const sites: PicSiteCoverage[] = [...coverage.entries()]
      .map(([id, covered]) => ({ siteId: id, covered }))
      .sort((left, right) => right.covered - left.covered)
    return { counts: { ...counts, sites }, changed, same }
  }

  /**
   * 列表总数的轻量算法：有分类过滤时直接数 `video_sources` 里命中的来源视频 id（去重），
   * 不扫整张 `videos` 表。`COUNT(*)` 那版每条过滤都要全表扫 + 逐行 EXISTS（十几万条时
   * 一条 200ms 上下，过滤条件越多越慢）；这里只碰命中的来源行——单个大类最慢 100ms，
   * 大部分分类在 25ms 以内，没有分类过滤时只数 videos 表（几毫秒）。
   * 结果与 `COUNT(*)` 版一致：列表的 WHERE 是「分类命中 + 隐藏过滤」，而「主来源必须存在」
   * 那层 JOIN 在正常库里恒真（`recomputeVideo` 保证 videos 一定有来源、主来源 id 有效）。
   * 关键词检索走 FTS，不在这个范围里，仍按完整条件数（见 `listVideos`）。
   */
  function countVideos(
    connection: DatabaseSync,
    filters: { siteId: string; categoryId: string }[] | undefined,
    visibility: 'all' | 'shown' | 'hidden',
    includeDisabledSites = false,
    includeAdult = false
  ): number {
    const hiddenSites = includeDisabledSites ? [] : disabledSiteIds
    // 两条分支查询的表不同：数 `video_sources` 时用 video_id，数 `videos` 时用 videos.id
    const markers = hiddenSites.map(() => '?').join(', ')
    const visibleOnSources =
      hiddenSites.length > 0
        ? ` AND video_id IN (SELECT s2.video_id FROM video_sources s2 WHERE s2.site_id NOT IN (${markers}))`
        : ''
    const visibleOnVideos =
      hiddenSites.length > 0
        ? ` AND EXISTS (SELECT 1 FROM video_sources s2 WHERE s2.video_id = videos.id AND s2.site_id NOT IN (${markers}))`
        : ''
    // 关闭 18+ 时，展示侧的总数也要把 18+ 视频排除掉，否则「共 N 部」和列表对不上
    const adultFilter = adultHidden && !includeAdult
    const adultOnVideos = !adultFilter
      ? ''
      : adultReady
        ? 'videos.adult = 0'
        : `NOT ${adultVideoExpr('videos').sql}`
    const adultParams = adultFilter && !adultReady ? adultVideoExpr('videos').params : []
    // 数来源行时不能再逐行套一层 videos 的 EXISTS（福利这种 149 条绑定要 10 秒），
    // 列对齐后用 adult = 1 的 id 集合做一次 NOT IN；没对齐时才退回老表达式
    const adultOnSources = !adultFilter
      ? ''
      : adultReady
        ? ' AND video_id NOT IN (SELECT id FROM videos WHERE adult = 1)'
        : ` AND NOT EXISTS (SELECT 1 FROM videos av WHERE av.id = video_sources.video_id AND ${adultVideoExpr('av').sql})`
    const adultSourceParams = adultFilter && !adultReady ? adultVideoExpr('av').params : []
    if (filters && filters.length > 0) {
      const hiddenSql =
        visibility === 'shown'
          ? 'AND video_id NOT IN (SELECT video_id FROM video_edits WHERE hidden = 1)'
          : visibility === 'hidden'
            ? 'AND video_id IN (SELECT video_id FROM video_edits WHERE hidden = 1)'
            : ''
      const pairs = pairClause('', filters)
      const counted = connection
        .prepare(
          `SELECT COUNT(DISTINCT video_id) AS n FROM video_sources WHERE (${pairs.sql}) ${hiddenSql}${visibleOnSources}${adultOnSources}`
        )
        .get(...pairs.params, ...hiddenSites, ...adultSourceParams) as
        Record<string, unknown> | undefined
      return num(counted?.n)
    }
    const hiddenSql =
      visibility === 'shown'
        ? 'AND id NOT IN (SELECT video_id FROM video_edits WHERE hidden = 1)'
        : visibility === 'hidden'
          ? 'AND id IN (SELECT video_id FROM video_edits WHERE hidden = 1)'
          : ''
    const counted = connection
      .prepare(
        `SELECT COUNT(*) AS n FROM videos WHERE 1 = 1 ${hiddenSql}${visibleOnVideos}${adultOnVideos ? ` AND ${adultOnVideos}` : ''}`
      )
      .get(...hiddenSites, ...adultParams) as Record<string, unknown> | undefined
    return num(counted?.n)
  }

  /**
   * 列表与「只数总数」共用的 WHERE 片段。关键词拼不出合法 FTS 查询时返回 null（= 空结果）。
   * 返回的 `keyword` 决定总数要不要走带 FTS 的完整条件。
   */
  function buildListWhere(
    query: Pick<VideoListQuery, 'keyword' | 'visibility' | 'includeDisabledSites' | 'includeAdult'>,
    categoryFilters?: { siteId: string; categoryId: string }[]
  ): { keyword: string; where: string[]; params: (string | number)[] } | null {
    const keyword = query.keyword?.trim() ?? ''
    const where: string[] = []
    const params: (string | number)[] = []
    if (keyword) {
      const match = makeFtsQuery(keyword)
      if (!match) return null
      where.push('v.id IN (SELECT rowid FROM videos_fts WHERE videos_fts MATCH ?)')
      params.push(match)
    }
    if (categoryFilters && categoryFilters.length > 0) {
      const pairs = pairClause('f.', categoryFilters)
      where.push(
        `EXISTS (SELECT 1 FROM video_sources f WHERE f.video_id = v.id AND (${pairs.sql}))`
      )
      params.push(...pairs.params)
    }
    // 禁用站点的视频不算数：只被它们收录的视频从这里开始就查不到
    const visible = query.includeDisabledSites ? null : visibleSourceClause('v')
    if (visible) {
      where.push(visible.sql)
      params.push(...visible.params)
    }
    // 关闭 18+ 时，18+ 视频在展示端等于不存在；控制台传 includeAdult 才能看到
    const adult = hiddenAdultClause('v', query.includeAdult)
    if (adult) {
      where.push(adult.sql)
      params.push(...adult.params)
    }
    const visibility = query.visibility ?? 'all'
    if (visibility === 'hidden') where.push('COALESCE(e.hidden, 0) = 1')
    if (visibility === 'shown') where.push('COALESCE(e.hidden, 0) = 0')
    return { keyword, where, params }
  }

  /**
   * 只数总数、不取行：控制台概览的「隐藏了多少」只要这个数。
   * 以前是 `videos:list` 取一页凑 total，`visibility: 'hidden'` 又没有命中行时
   * 会为了找 1 条把整张 videos 表连着两个 JOIN 扫一遍（实测 140–175ms）。
   */
  function countMatching(
    query: Pick<VideoListQuery, 'keyword' | 'visibility' | 'includeDisabledSites' | 'includeAdult'>,
    categoryFilters?: { siteId: string; categoryId: string }[]
  ): number {
    // 这类筛选的结果必然为空（整类都是 18+ 且当前隐藏 18+），连库都不用查
    if (adultHidden && query.includeAdult !== true && filtersAllAdult(categoryFilters)) return 0
    const built = buildListWhere(query, categoryFilters)
    if (!built) return 0
    if (!built.keyword) {
      return countVideos(
        database(),
        categoryFilters,
        query.visibility ?? 'all',
        query.includeDisabledSites,
        query.includeAdult
      )
    }
    const from = `${VIDEO_ITEM_FROM}${built.where.length ? ` WHERE ${built.where.join(' AND ')}` : ''}`
    const counted = database()
      .prepare(`SELECT COUNT(*) AS n ${from}`)
      .get(...built.params) as Record<string, unknown> | undefined
    return num(counted?.n)
  }

  function listVideos(
    query: VideoListQuery,
    categoryFilters?: { siteId: string; categoryId: string }[]
  ): VideoListResult {
    const connection = database()
    const pageSize = Math.min(Math.max(Number(query.pageSize) || 10, 1), 100)
    const page = Math.max(Number(query.page) || 1, 1)
    // 筛出来的视频全是 18+、而设置里隐藏 18+：结果必然为空。直接返回，
    // 否则 ORDER BY latest_ts LIMIT 30 要扫完整张 videos 才能确认一条都没有
    // （福利：51.8 万条 / 1.2 秒），前端还会误显示成「这个分类下还没有视频」。
    if (adultHidden && query.includeAdult !== true && filtersAllAdult(categoryFilters)) {
      return { ok: true, items: [], total: 0, page, pageSize, hiddenByAdult: true }
    }
    const offset = (page - 1) * pageSize
    const built = buildListWhere(query, categoryFilters)
    if (!built) return { ok: true, items: [], total: 0, page, pageSize }
    const { keyword, where, params } = built

    const from = `
      ${VIDEO_ITEM_FROM}
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}`
    const selectSql = `
      ${VIDEO_ITEM_SELECT}
      ${from}
      ORDER BY v.latest_ts DESC, v.id DESC
      LIMIT ? OFFSET ?`

    let rows: Record<string, unknown>[]
    let total: number
    try {
      rows = connection.prepare(selectSql).all(...params, pageSize, offset) as Record<
        string,
        unknown
      >[]
      // 调用方不看总数时跳过统计；有关键词时走 FTS 的完整条件，
      // 其余情况用只碰来源行的轻量数法（见 countVideos）
      if (query.withTotal === false) {
        total = 0
      } else if (keyword) {
        const counted = connection.prepare(`SELECT COUNT(*) AS n ${from}`).get(...params) as
          Record<string, unknown> | undefined
        total = num(counted?.n)
      } else {
        total = countVideos(
          connection,
          categoryFilters,
          query.visibility ?? 'all',
          query.includeDisabledSites,
          query.includeAdult
        )
      }
    } catch {
      // FTS 语法错误 / 索引异常时返回空，而不是把异常抛给渲染层
      return { ok: false, items: [], total: 0, page, pageSize, error: 'DB' }
    }

    const ids = rows.map((row) => num(row.id))
    const candidates = candidatesFor(ids)
    // 18+ 角标只在控制台口径下需要；展示端这些行本来就被过滤掉了
    const adultIds = new Set(query.includeAdult ? listAdultVideoIds(ids) : [])
    const manualAdultIds = new Set(query.includeAdult ? listManualAdultVideoIds(ids) : [])
    const items: VideoListItem[] = rows.map((row) =>
      rowToVideoItem(
        row,
        candidates.get(num(row.id)) ?? [],
        adultIds.has(num(row.id)),
        manualAdultIds.has(num(row.id))
      )
    )
    return { ok: true, items, total, page, pageSize }
  }

  /**
   * 按 id 批量取列表项，顺序不保证（调用方自己按配置排）。
   * 不存在的 id 直接缺席——首页把它显示成「视频已丢失」，不会整块报错。
   */
  function listVideosByIds(
    videoIds: number[],
    options: { includeDisabledSites?: boolean; includeAdult?: boolean } = {}
  ): VideoListItem[] {
    const ids = [...new Set(videoIds.filter((id) => Number.isInteger(id) && id > 0))]
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(', ')
    const visible = options.includeDisabledSites ? null : visibleSourceClause('v')
    const adult = hiddenAdultClause('v', options.includeAdult)
    try {
      const rows = database()
        .prepare(
          `${VIDEO_ITEM_SELECT} ${VIDEO_ITEM_FROM} WHERE v.id IN (${placeholders})${
            visible ? ` AND ${visible.sql}` : ''
          }${adult ? ` AND ${adult.sql}` : ''}`
        )
        .all(...ids, ...(visible?.params ?? []), ...(adult?.params ?? [])) as Record<
        string,
        unknown
      >[]
      const rowIds = rows.map((row) => num(row.id))
      const candidates = candidatesFor(rowIds)
      const adultIds = new Set(options.includeAdult ? listAdultVideoIds(rowIds) : [])
      const manualAdultIds = new Set(options.includeAdult ? listManualAdultVideoIds(rowIds) : [])
      return rows.map((row) =>
        rowToVideoItem(
          row,
          candidates.get(num(row.id)) ?? [],
          adultIds.has(num(row.id)),
          manualAdultIds.has(num(row.id))
        )
      )
    } catch {
      return []
    }
  }

  /**
   * 视频的稳定身份：`name_key` 是合并键，缓存库重建后仍然对得上；
   * 观看进度 / 收藏都靠它跨版本、跨缓存重建保存。
   */
  function getVideoIdentity(videoId: number): { nameKey: string; name: string } | null {
    const id = Number(videoId)
    if (!Number.isInteger(id) || id <= 0) return null
    try {
      const row = database().prepare('SELECT name_key, name FROM videos WHERE id = ?').get(id) as
        Record<string, unknown> | undefined
      const nameKey = text(row?.name_key)
      if (!nameKey) return null
      return { nameKey, name: text(row?.name) }
    } catch {
      return null
    }
  }

  /** 批量取 id → name_key：列表页给卡片打收藏标 */
  function listVideoNameKeys(videoIds: number[]): Map<number, string> {
    const ids = [...new Set(videoIds.filter((id) => Number.isInteger(id) && id > 0))]
    const result = new Map<number, string>()
    if (ids.length === 0) return result
    const placeholders = ids.map(() => '?').join(', ')
    try {
      const rows = database()
        .prepare(`SELECT id, name_key FROM videos WHERE id IN (${placeholders})`)
        .all(...ids) as Record<string, unknown>[]
      for (const row of rows) result.set(num(row.id), text(row.name_key))
    } catch {
      // 缓存库不可用时按「没有收藏」处理
    }
    return result
  }

  /** 按 name_key 批量反查新 id：清库重建 / 换版本后把历史接回来 */
  function findVideoIdsByNameKeys(videoKeys: string[]): Map<string, number> {
    const keys = [...new Set(videoKeys.filter((key) => typeof key === 'string' && key !== ''))]
    const result = new Map<string, number>()
    if (keys.length === 0) return result
    const placeholders = keys.map(() => '?').join(', ')
    try {
      const rows = database()
        .prepare(`SELECT id, name_key FROM videos WHERE name_key IN (${placeholders})`)
        .all(...keys) as Record<string, unknown>[]
      for (const row of rows) {
        const key = text(row.name_key)
        if (key) result.set(key, num(row.id))
      }
    } catch {
      // 缓存库不可用时当作一条都对不上，调用方按「已失效」处理
    }
    return result
  }

  /** 批量取集数 / 来源数：追剧更新在收藏列表里比较快照 */
  function listVideoCounts(
    videoIds: number[]
  ): { id: number; episodeCount: number; sourceCount: number }[] {
    const ids = [...new Set(videoIds.filter((id) => Number.isInteger(id) && id > 0))]
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(', ')
    try {
      return (
        database()
          .prepare(
            `SELECT id, episode_count, source_count FROM videos WHERE id IN (${placeholders})`
          )
          .all(...ids) as Record<string, unknown>[]
      ).map((row) => ({
        id: num(row.id),
        episodeCount: num(row.episode_count),
        sourceCount: num(row.source_count)
      }))
    } catch {
      return []
    }
  }

  /** 详情写入后更新集数：只增不减，避免某个站点少返回一集就把更新角标抹掉 */
  function setEpisodeCount(videoId: number, count: number): void {
    const id = Number(videoId)
    const value = Number(count)
    if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(value) || value <= 0) return
    try {
      database()
        .prepare('UPDATE videos SET episode_count = MAX(episode_count, ?) WHERE id = ?')
        .run(Math.floor(value), id)
    } catch {
      // 集数只是追剧角标的线索，写失败不影响播放
    }
  }

  /** 指定视频各来源的在线分类（一个视频可能来自多个站点、多个分类） */
  function listSourceCategories(
    videoIds: number[]
  ): { videoId: number; siteId: string; categoryId: string }[] {
    const ids = [...new Set(videoIds.filter((id) => Number.isFinite(id)))]
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(', ')
    const rows = database()
      .prepare(
        `SELECT video_id, site_id, category_id FROM video_sources
         WHERE video_id IN (${placeholders})`
      )
      .all(...ids) as Record<string, unknown>[]
    return rows.map((row) => ({
      videoId: num(row.video_id),
      siteId: text(row.site_id),
      categoryId: text(row.category_id)
    }))
  }

  /**
   * 保存人工编辑：空串表示清掉这条覆盖、回落到采集值；hidden 始终写入。
   * 名称是合并键，不在可改字段里。
   */
  function updateVideo(videoId: number, patch: VideoUpdateInput): VideoUpdateResult {
    const connection = database()
    const exists = connection.prepare('SELECT id FROM videos WHERE id = ?').get(videoId)
    if (!exists) return { ok: false, error: 'NOT_FOUND' }

    const pickPic = (): { pic: string | null | undefined; siteId: string } | { error: string } => {
      if (patch.pic === undefined) return { pic: undefined, siteId: '' }
      const wanted = patch.pic.trim()
      if (!wanted) return { pic: null, siteId: '' }
      const row = connection
        .prepare('SELECT site_id FROM video_sources WHERE video_id = ? AND pic = ? LIMIT 1')
        .get(videoId, wanted) as Record<string, unknown> | undefined
      if (!row) return { error: 'INVALID_PIC' }
      return { pic: truncate(wanted, 2000), siteId: text(row.site_id) }
    }
    const picResult = pickPic()
    if ('error' in picResult) return { ok: false, error: picResult.error }

    const current = connection
      .prepare(
        'SELECT note, intro, vod_actor, vod_class, pic, pic_site_id, hidden, adult FROM video_edits WHERE video_id = ?'
      )
      .get(videoId) as Record<string, unknown> | undefined

    const merge = (next: string | undefined, existing: unknown): string | null => {
      if (next === undefined) return typeof existing === 'string' ? existing : null
      const value = truncate(next.trim(), 4000)
      return value === '' ? null : value
    }
    const note = merge(patch.note, current?.note)
    const intro = merge(patch.intro, current?.intro)
    const vodActor = merge(patch.vodActor, current?.vod_actor)
    const vodClass = merge(patch.vodClass, current?.vod_class)
    let pic: string | null
    let picSiteId: string
    if (patch.pic === undefined) {
      pic = typeof current?.pic === 'string' ? current.pic : null
      picSiteId = text(current?.pic_site_id)
    } else {
      pic = picResult.pic ?? null
      picSiteId = pic ? picResult.siteId : ''
    }
    const hidden = patch.hidden === undefined ? num(current?.hidden) !== 0 : Boolean(patch.hidden)
    const adult = patch.adult === undefined ? num(current?.adult) !== 0 : Boolean(patch.adult)
    // 人工 18+ 标记变了才需要重算 videos.adult（其它字段不影响 18+ 归属）
    const adultChanged = (num(current?.adult) !== 0) !== adult

    const empty = !note && !intro && !vodActor && !vodClass && !pic
    if (empty && !hidden && !adult) {
      connection.prepare('DELETE FROM video_edits WHERE video_id = ?').run(videoId)
      if (adultChanged) refreshVideoAdult(connection, videoId)
      return { ok: true }
    }
    connection
      .prepare(
        `INSERT INTO video_edits
           (video_id, note, intro, vod_actor, vod_class, pic, pic_site_id, hidden, adult, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (video_id) DO UPDATE SET
           note = excluded.note,
           intro = excluded.intro,
           vod_actor = excluded.vod_actor,
           vod_class = excluded.vod_class,
           pic = excluded.pic,
           pic_site_id = excluded.pic_site_id,
           hidden = excluded.hidden,
           adult = excluded.adult,
           updated_at = excluded.updated_at`
      )
      .run(
        videoId,
        note,
        intro,
        vodActor,
        vodClass,
        pic,
        picSiteId,
        hidden ? 1 : 0,
        adult ? 1 : 0,
        new Date().toISOString()
      )
    if (adultChanged) refreshVideoAdult(connection, videoId)
    return { ok: true }
  }

  function stats(): VideoStats {
    const connection = database()
    const videos = connection.prepare('SELECT COUNT(*) AS n FROM videos').get() as Record<
      string,
      unknown
    >
    const sources = connection.prepare('SELECT COUNT(*) AS n FROM video_sources').get() as Record<
      string,
      unknown
    >
    const last = connection
      .prepare(
        "SELECT MAX(finished_at) AS at FROM collect_progress WHERE status = 'done' AND finished_at <> ''"
      )
      .get() as Record<string, unknown>
    return {
      videoCount: num(videos.n),
      sourceCount: num(sources.n),
      lastCollectedAt: text(last.at)
    }
  }

  function fileSize(path: string): number {
    try {
      return existsSync(path) ? statSync(path).size : 0
    } catch {
      return 0
    }
  }

  /**
   * 容量统计：缓存索引 + 详情文件的总量，以及按站点分组。
   *
   * 库大时（50 万视频 / 56 万来源）这条统计很贵：按站点分组要扫一遍来源表，无来源视频统计
   * 还要把 `videos` 整表扫一遍。整段同步跑实测 750ms，期间切控制台分区要等 500ms 以上——
   * 主进程被 SQLite 的同步查询按死了。所以这里分段跑、每段之间让出事件循环：
   * 单段 40ms 以内，切分区、采集进度上报、窗口操作都照常走。
   *
   * 段与段之间数据可能被采集改掉，统计型页面对这点漂移不敏感。
   * 只有按站点统计那一档才数无来源视频（概览的 `{ sites: false }` 不付这个开销）。
   */
  async function capacity(
    siteNames?: Map<string, string>,
    withSites = true
  ): Promise<VideoCapacity> {
    const connection = database()
    const videoCount = num(
      (connection.prepare('SELECT COUNT(*) AS n FROM videos').get() as Record<string, unknown>).n
    )
    const detail = connection
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(detail_size), 0) AS bytes
         FROM video_sources WHERE detail_cached_at <> ''`
      )
      .get() as Record<string, unknown>
    const logCount = num(
      (
        connection.prepare('SELECT COUNT(*) AS n FROM collect_logs').get() as Record<
          string,
          unknown
        >
      ).n
    )
    const siteCount = num(
      (connection.prepare('SELECT COUNT(*) AS n FROM cache_sites').get() as Record<string, unknown>)
        .n
    )
    const last = connection
      .prepare(
        "SELECT MAX(finished_at) AS at FROM collect_progress WHERE status = 'done' AND finished_at <> ''"
      )
      .get() as Record<string, unknown>
    // 上面几条 COUNT 在大库上各 10ms 上下，合起来已经够让一次
    await yieldToLoop()

    let sourceCount = 0
    const sites: VideoCapacitySite[] = []
    if (withSites) {
      // 详情体积走 partial index（只覆盖有详情的行，几十条），先按站点拆好，下面站点循环不再查
      const detailBySite = new Map<string, { count: number; bytes: number }>()
      for (const raw of connection
        .prepare(
          `SELECT site_id, COUNT(*) AS n, COALESCE(SUM(detail_size), 0) AS bytes
           FROM video_sources WHERE detail_cached_at <> ''
           GROUP BY site_id`
        )
        .all() as Record<string, unknown>[]) {
        detailBySite.set(text(raw.site_id), { count: num(raw.n), bytes: num(raw.bytes) })
      }
      // 这里列出「有来源的所有站点」而不只是有详情的：容量页的「删除数据」要按站点清理，
      // 没开详情缓存的站点也得能删；详情那两列在页面上照常显示 0 个 / 0 B。
      const siteIds = (
        connection.prepare('SELECT DISTINCT site_id FROM video_sources').all() as Record<
          string,
          unknown
        >[]
      ).map((raw) => text(raw.site_id))
      const siteStats = connection.prepare(
        `SELECT COUNT(*) AS sources, COUNT(DISTINCT video_id) AS videos
         FROM video_sources WHERE site_id = ?`
      )
      // 一个站点一段：走 (site_id, video_id) 覆盖索引，最大的站点（22 万来源）单段 30ms 上下
      for (const siteId of siteIds) {
        const stats = siteStats.get(siteId) as Record<string, unknown>
        const detailRow = detailBySite.get(siteId)
        sites.push({
          siteId,
          siteName: siteNames?.get(siteId) ?? '',
          videoCount: num(stats.videos),
          sourceCount: num(stats.sources),
          detailCount: detailRow?.count ?? 0,
          detailBytes: detailRow?.bytes ?? 0
        })
        sourceCount += num(stats.sources)
        await yieldToLoop()
      }
      sites.sort(
        (left, right) =>
          right.detailBytes - left.detailBytes || left.siteId.localeCompare(right.siteId)
      )
    } else {
      sourceCount = num(
        (
          connection.prepare('SELECT COUNT(*) AS n FROM video_sources').get() as Record<
            string,
            unknown
          >
        ).n
      )
    }

    // 无来源视频：正常流程不会留行，但数它要把 `videos` 整表扫一遍（50 万行 100ms），
    // 按 id 区间拆成 5 万一段，单段 30ms 上下
    let orphanCount = 0
    if (withSites) {
      const maxId = num(
        (connection.prepare('SELECT MAX(id) AS id FROM videos').get() as Record<string, unknown>).id
      )
      const bandStmt = connection.prepare(
        `SELECT COUNT(*) AS n FROM videos v
          WHERE v.id >= ? AND v.id < ?
            AND NOT EXISTS (SELECT 1 FROM video_sources s WHERE s.video_id = v.id)`
      )
      const band = 50000
      for (let from = 0; from <= maxId; from += band) {
        orphanCount += num((bandStmt.get(from, from + band) as Record<string, unknown>).n)
        await yieldToLoop()
      }
    }

    const dbFileBytes = fileSize(file)
    const walBytes = fileSize(`${file}-wal`)
    const shmBytes = fileSize(`${file}-shm`)
    return {
      dbBytes: dbFileBytes + walBytes + shmBytes,
      dbFileBytes,
      walBytes,
      shmBytes,
      videoCount,
      sourceCount,
      detailCount: num(detail.n),
      detailBytes: num(detail.bytes),
      logCount,
      siteCount,
      orphanCount,
      lastCollectedAt: text(last.at),
      sites
    }
  }

  function getProgress(id: string): VideoCollectProgress | null {
    const progress = rowToProgress(
      database().prepare('SELECT * FROM collect_progress WHERE id = ?').get(id) as
        Record<string, unknown> | undefined
    )
    if (!progress) return null
    // 检索进度要带上关键词列表：界面按每个词的状态展示，事件推送也靠它
    if (progress.mode === 'search') progress.words = listSearchWords(progress.siteId)
    return progress
  }

  function listProgress(siteId?: string): VideoCollectProgress[] {
    const connection = database()
    const rows = siteId
      ? connection
          .prepare('SELECT * FROM collect_progress WHERE site_id = ? ORDER BY updated_at DESC')
          .all(siteId)
      : connection.prepare('SELECT * FROM collect_progress ORDER BY updated_at DESC').all()
    return rows
      .map((row) => rowToProgress(row as Record<string, unknown>))
      .filter((row): row is VideoCollectProgress => row !== null)
      .map((row) => (row.mode === 'search' ? { ...row, words: listSearchWords(row.siteId) } : row))
  }

  /* ── 检索关键词队列 ── */

  /** 归一化去重键：NFKC + 小写 + 去空白；纯标点等归一化后为空的退回原串 */
  function wordKeyOf(word: string): string {
    return makeNameKey(word) || word.trim().toLowerCase()
  }

  function addSearchWords(siteId: string, words: string[]): { added: number; total: number } {
    const connection = database()
    const now = new Date().toISOString()
    const unique = new Map<string, string>()
    for (const item of words) {
      const word = truncate(String(item ?? '').trim(), 60)
      if (!word) continue
      const key = wordKeyOf(word)
      if (!key || unique.has(key)) continue
      unique.set(key, word)
    }
    if (unique.size === 0) return { added: 0, total: countSearchWords(siteId) }
    let added = 0
    inTransaction(connection, (tx) => {
      const exists = tx.prepare(
        'SELECT 1 AS n FROM collect_search_words WHERE site_id = ? AND word_key = ?'
      )
      const upsert = tx.prepare(
        `INSERT INTO collect_search_words (site_id, word, word_key, status, fetched, error, updated_at)
         VALUES (?, ?, ?, 'pending', 0, '', ?)
         ON CONFLICT (site_id, word_key) DO UPDATE SET
           word = excluded.word,
           status = 'pending',
           fetched = 0,
           error = '',
           updated_at = excluded.updated_at`
      )
      for (const [key, word] of unique) {
        if (!exists.get(siteId, key)) added += 1
        upsert.run(siteId, word, key, now)
      }
    })
    return { added, total: countSearchWords(siteId) }
  }

  function countSearchWords(siteId: string): number {
    const row = database()
      .prepare('SELECT COUNT(*) AS n FROM collect_search_words WHERE site_id = ?')
      .get(siteId) as Record<string, unknown> | undefined
    return num(row?.n)
  }

  function rowToSearchWord(row: Record<string, unknown>): SearchWordRow {
    return {
      word: text(row.word),
      wordKey: text(row.word_key),
      status:
        row.status === 'running' || row.status === 'done' || row.status === 'error'
          ? row.status
          : 'pending',
      fetched: num(row.fetched),
      error: text(row.error),
      updatedAt: text(row.updated_at)
    }
  }

  function listSearchWords(siteId: string): SearchWordRow[] {
    return (
      database()
        .prepare(
          'SELECT * FROM collect_search_words WHERE site_id = ? ORDER BY updated_at ASC, word ASC'
        )
        .all(siteId) as Record<string, unknown>[]
    ).map(rowToSearchWord)
  }

  function listPendingSearchWords(siteId: string): SearchWordRow[] {
    return (
      database()
        .prepare(
          `SELECT * FROM collect_search_words
           WHERE site_id = ? AND status IN ('pending', 'running')
           ORDER BY updated_at ASC, word ASC`
        )
        .all(siteId) as Record<string, unknown>[]
    ).map(rowToSearchWord)
  }

  function markSearchWord(
    siteId: string,
    wordKey: string,
    status: SearchWordStatus,
    fetched: number,
    error = ''
  ): void {
    database()
      .prepare(
        `UPDATE collect_search_words SET status = ?, fetched = ?, error = ?, updated_at = ?
         WHERE site_id = ? AND word_key = ?`
      )
      .run(
        status,
        Math.max(0, Math.floor(fetched)),
        truncate(error, 200),
        new Date().toISOString(),
        siteId,
        wordKey
      )
  }

  function resetSearchWords(siteId: string): void {
    database()
      .prepare(
        `UPDATE collect_search_words SET status = 'pending', fetched = 0, error = '', updated_at = ?
         WHERE site_id = ?`
      )
      .run(new Date().toISOString(), siteId)
  }

  function clearSearchWords(siteId?: string): number {
    const connection = database()
    const result = siteId
      ? connection.prepare('DELETE FROM collect_search_words WHERE site_id = ?').run(siteId)
      : connection.prepare('DELETE FROM collect_search_words').run()
    return Number(result.changes)
  }

  /** 一键清空进度：进度行与检索关键词一起清掉，视频 / 详情 / 日志都不动 */
  function clearProgress(): number {
    const connection = database()
    let removed = 0
    inTransaction(connection, (tx) => {
      removed += Number(tx.prepare('DELETE FROM collect_progress').run().changes)
      removed += Number(tx.prepare('DELETE FROM collect_search_words').run().changes)
    })
    return removed
  }

  function prepareTask(input: {
    siteId: string
    mode: CollectMode
    fetchRange: FetchRange
    restart?: boolean
    /** 任务实际使用的每页条数：写进进度，首屏就能显示「每页 N 条」 */
    pageSize?: number
  }): VideoCollectProgress {
    const connection = database()
    const id = progressKey(input.siteId, input.mode, input.fetchRange)
    const now = new Date().toISOString()
    const pageSize = Math.max(0, Math.floor(Number(input.pageSize) || 0))
    const existing = getProgress(id)
    const isSearch = input.mode === 'search'
    if (!existing) {
      connection
        .prepare(
          `INSERT INTO collect_progress
             (id, site_id, mode, fetch_range, status, page, page_count, record_count, page_size,
              fetched, inserted, updated, failed, deleted, error, started_at, finished_at, updated_at)
           VALUES (?, ?, ?, ?, 'queued', 0, 0, 0, ?, 0, 0, 0, 0, 0, '', ?, '', ?)`
        )
        .run(id, input.siteId, input.mode, input.fetchRange, pageSize, now, now)
    } else if (isSearch && !input.restart) {
      // 检索是「一条进度 + 多个关键词」：再次检索只是往队列里追加，累计计数不能清零
      connection
        .prepare(
          `UPDATE collect_progress SET status = 'queued', error = '', finished_at = '',
             interrupted = 0,
             page_size = CASE WHEN ? > 0 THEN ? ELSE page_size END, updated_at = ?
           WHERE id = ?`
        )
        .run(pageSize, pageSize, now, id)
    } else if (
      input.restart ||
      existing.status === 'done' ||
      // idle 正常等于「还没开始」，要重置；但被应用退出打断的 idle 是「排过队、还没跑」，接着采
      (existing.status === 'idle' && !existing.interrupted)
    ) {
      // 重新采集：检索模式连关键词状态一起重置，全部重新检索
      if (isSearch) resetSearchWords(input.siteId)
      connection
        .prepare(
          `UPDATE collect_progress SET
             status = 'queued', page = 0, page_count = 0, record_count = 0, page_size = ?,
             fetched = 0, inserted = 0, updated = 0, failed = 0, deleted = 0,
             error = '', interrupted = 0, started_at = ?, finished_at = '', updated_at = ?
           WHERE id = ?`
        )
        .run(pageSize, now, now, id)
    } else {
      // paused / error / replacing 续采：保留 page、计数和 started_at（全量替换 token）
      connection
        .prepare(
          `UPDATE collect_progress SET status = 'queued', error = '', finished_at = '',
             interrupted = 0,
             page_size = CASE WHEN ? > 0 THEN ? ELSE page_size END, updated_at = ?
           WHERE id = ?`
        )
        .run(pageSize, pageSize, now, id)
    }
    return getProgress(id) as VideoCollectProgress
  }

  function updateProgress(id: string, patch: ProgressPatch): VideoCollectProgress | null {
    const assignments: string[] = []
    const values: (string | number)[] = []
    const set = (column: string, value: string | number | undefined): void => {
      if (value === undefined) return
      assignments.push(`${column} = ?`)
      values.push(value)
    }
    set('status', patch.status)
    set('page', patch.page)
    set('page_count', patch.pageCount)
    set('record_count', patch.recordCount)
    set('page_size', patch.pageSize)
    set('error', patch.error)
    set('started_at', patch.startedAt)
    set('finished_at', patch.finishedAt)
    if (patch.interrupted !== undefined) {
      set('interrupted', patch.interrupted ? 1 : 0)
    }
    if (patch.fetchedDelta) {
      assignments.push('fetched = fetched + ?')
      values.push(patch.fetchedDelta)
    }
    if (patch.insertedDelta) {
      assignments.push('inserted = inserted + ?')
      values.push(patch.insertedDelta)
    }
    if (patch.updatedDelta) {
      assignments.push('updated = updated + ?')
      values.push(patch.updatedDelta)
    }
    if (patch.failedDelta) {
      assignments.push('failed = failed + ?')
      values.push(patch.failedDelta)
    }
    if (patch.deletedDelta) {
      assignments.push('deleted = deleted + ?')
      values.push(patch.deletedDelta)
    }
    assignments.push('updated_at = ?')
    values.push(new Date().toISOString())
    values.push(id)
    database()
      .prepare(`UPDATE collect_progress SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...values)
    return getProgress(id)
  }

  function resetInterrupted(): void {
    const connection = database()
    const now = new Date().toISOString()
    // 上次退出时还在排队 / 没跑完的任务：标成「被退出打断」，启用「启动后继续」的
    // 定时计划会在下次启动时按它接着采；状态本身仍然回到 idle / paused，
    // 没开「启动后继续」的用户看到的就是「未采集 / 已暂停」，不至于停在一个假运行态。
    connection
      .prepare(
        "UPDATE collect_progress SET status = 'idle', interrupted = 1, updated_at = ? WHERE status = 'queued'"
      )
      .run(now)
    connection
      .prepare(
        `UPDATE collect_progress SET status = 'paused',
           interrupted = 1,
           error = CASE WHEN error = '' THEN 'INTERRUPTED' ELSE error END,
           updated_at = ?
         WHERE status = 'running'`
      )
      .run(now)
    // 上次退出时正在检索的词退回待检索，下次接着跑
    connection
      .prepare(
        "UPDATE collect_search_words SET status = 'pending', updated_at = ? WHERE status = 'running'"
      )
      .run(now)
  }

  /**
   * 被应用退出 / 崩溃打断、还能接着采的进度。
   * 只认 interrupted = 1（用户手动暂停 / 取消的不算），并且状态必须是 paused / idle：
   * 已经完成或出错停在 error 的不该被启动流程自动重跑。
   * 检索行只带还没跑完的词；词都跑完了就整行不返回，别让启动流程反复捡起来。
   */
  function listInterruptedProgress(siteId?: string): VideoCollectProgress[] {
    const connection = database()
    const rows = (
      siteId
        ? connection
            .prepare(
              `SELECT * FROM collect_progress
               WHERE site_id = ? AND interrupted = 1 AND status IN ('paused', 'idle')
               ORDER BY updated_at DESC`
            )
            .all(siteId)
        : connection
            .prepare(
              `SELECT * FROM collect_progress
               WHERE interrupted = 1 AND status IN ('paused', 'idle')
               ORDER BY updated_at DESC`
            )
            .all()
    ) as Record<string, unknown>[]
    return rows
      .map((row) => rowToProgress(row))
      .filter((row): row is VideoCollectProgress => row !== null)
      .map((row) =>
        row.mode === 'search'
          ? { ...row, words: listSearchWords(row.siteId).filter((word) => word.status !== 'done') }
          : row
      )
      .filter((row) => row.mode !== 'search' || (row.words?.length ?? 0) > 0)
  }

  function getVideoDetail(videoId: number): VideoDetail | null {
    const connection = database()
    const video = connection
      .prepare(
        `SELECT v.id, v.name, COALESCE(e.pic, v.pic) AS pic, COALESCE(e.note, v.note) AS note,
                COALESCE(e.intro, v.intro_excerpt) AS intro_excerpt,
                CASE WHEN e.intro IS NOT NULL THEN 0 ELSE v.intro_truncated END AS intro_truncated,
                v.latest_ts, v.latest_time,
                COALESCE(e.vod_actor, v.vod_actor) AS vod_actor,
                COALESCE(e.vod_class, v.vod_class) AS vod_class,
                v.source_count, COALESCE(e.hidden, 0) AS hidden, COALESCE(e.pic_site_id, '') AS pic_site_id,
                CASE WHEN e.note IS NOT NULL OR e.intro IS NOT NULL OR e.vod_actor IS NOT NULL
                       OR e.vod_class IS NOT NULL OR e.pic IS NOT NULL
                     THEN 1 ELSE 0 END AS edited
         FROM videos v LEFT JOIN video_edits e ON e.video_id = v.id
         WHERE v.id = ?`
      )
      .get(videoId) as Record<string, unknown> | undefined
    if (!video) return null
    const rows = connection
      .prepare(
        `SELECT id, site_id, source_video_id, video_id, name, pic, note, source_time, source_ts,
                category_id, category_name, vod_actor, vod_class,
                detail_path, detail_size, detail_cached_at, detail_accessed_at,
                detail_source_ts, detail_note, detail_stale, detail_error, detail_hash
         FROM video_sources WHERE video_id = ? ORDER BY source_ts DESC, id ASC`
      )
      .all(videoId) as Record<string, unknown>[]
    const sources: VideoDetailSource[] = rows.map((row) => {
      const source = rowToDetailSource(row)
      return {
        id: source.id,
        siteId: source.siteId,
        siteName: '',
        sourceVideoId: source.sourceVideoId,
        name: source.name,
        pic: source.pic,
        note: source.note,
        sourceTime: source.sourceTime,
        sourceTs: source.sourceTs,
        categoryId: source.categoryId,
        categoryName: source.categoryName,
        vodActor: source.vodActor,
        vodClass: source.vodClass,
        detailAvailable: false,
        detailStale: source.detailStale,
        detailCachedAt: source.detailCachedAt,
        detailSize: source.detailSize,
        detailAccessedAt: source.detailAccessedAt,
        detailError: source.detailError
      }
    })
    return {
      id: num(video.id),
      name: text(video.name),
      pic: text(video.pic),
      picCandidates: picCandidates(asPicSources(rows), preferredPicSite()),
      note: text(video.note),
      introExcerpt: text(video.intro_excerpt),
      introTruncated: num(video.intro_truncated) !== 0,
      latestTs: num(video.latest_ts),
      latestTime: text(video.latest_time),
      vodActor: text(video.vod_actor),
      vodClass: text(video.vod_class),
      sourceCount: num(video.source_count),
      sources,
      hidden: num(video.hidden) !== 0,
      adult: listAdultVideoIds([num(video.id)]).length > 0,
      adultManual: listManualAdultVideoIds([num(video.id)]).length > 0,
      edited: num(video.edited) !== 0,
      picSiteId: text(video.pic_site_id)
    }
  }

  function getDetailSource(sourceId: number): DetailSourceRow | null {
    const row = database()
      .prepare(
        `SELECT id, site_id, source_video_id, video_id, name, pic, note, source_time, source_ts,
                category_id, category_name, vod_actor, vod_class,
                detail_path, detail_size, detail_cached_at, detail_accessed_at,
                detail_source_ts, detail_note, detail_stale, detail_error, detail_hash
         FROM video_sources WHERE id = ?`
      )
      .get(sourceId) as Record<string, unknown> | undefined
    return row ? rowToDetailSource(row) : null
  }

  function setDetailIndex(sourceId: number, patch: DetailIndexPatch): void {
    const assignments: string[] = []
    const values: (string | number)[] = []
    const set = (column: string, value: string | number | undefined): void => {
      if (value === undefined) return
      assignments.push(`${column} = ?`)
      values.push(value)
    }
    set('detail_path', patch.detailPath)
    set('detail_size', patch.detailSize)
    set('detail_cached_at', patch.detailCachedAt)
    set('detail_accessed_at', patch.detailAccessedAt)
    set('detail_source_ts', patch.detailSourceTs)
    set('detail_note', patch.detailNote)
    if (patch.detailStale !== undefined) {
      assignments.push('detail_stale = ?')
      values.push(patch.detailStale ? 1 : 0)
    }
    set('detail_error', patch.detailError)
    set('detail_hash', patch.detailHash)
    if (assignments.length === 0) return
    values.push(sourceId)
    database()
      .prepare(`UPDATE video_sources SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...values)
  }

  function setDetailHashes(entries: { id: number; hash: string }[]): void {
    if (entries.length === 0) return
    const connection = database()
    inTransaction(connection, (tx) => {
      const update = tx.prepare('UPDATE video_sources SET detail_hash = ? WHERE id = ?')
      for (const entry of entries) update.run(entry.hash, entry.id)
    })
  }

  function touchDetailAccess(sourceId: number, at: string, thresholdMs: number): void {
    const row = database()
      .prepare('SELECT detail_accessed_at FROM video_sources WHERE id = ?')
      .get(sourceId) as Record<string, unknown> | undefined
    if (!row) return
    const previous = text(row.detail_accessed_at)
    if (previous && Date.now() - Date.parse(previous) < thresholdMs) return
    database()
      .prepare('UPDATE video_sources SET detail_accessed_at = ? WHERE id = ?')
      .run(at, sourceId)
  }

  function clearDetailIndex(sourceId: number): void {
    database()
      .prepare(
        `UPDATE video_sources SET
           detail_path = '', detail_size = 0, detail_cached_at = '', detail_accessed_at = '',
           detail_source_ts = 0, detail_note = '', detail_stale = 0, detail_error = '',
           detail_hash = ''
         WHERE id = ?`
      )
      .run(sourceId)
  }

  function resetDetailIndex(siteId?: string): number {
    const connection = database()
    const sql = siteId
      ? `UPDATE video_sources SET
           detail_path = '', detail_size = 0, detail_cached_at = '', detail_accessed_at = '',
           detail_source_ts = 0, detail_note = '', detail_stale = 0, detail_error = '',
           detail_hash = ''
         WHERE site_id = ? AND (detail_path <> '' OR detail_cached_at <> '' OR detail_error <> '')`
      : `UPDATE video_sources SET
           detail_path = '', detail_size = 0, detail_cached_at = '', detail_accessed_at = '',
           detail_source_ts = 0, detail_note = '', detail_stale = 0, detail_error = '',
           detail_hash = ''
         WHERE detail_path <> '' OR detail_cached_at <> '' OR detail_error <> ''`
    return Number(
      (siteId ? connection.prepare(sql).run(siteId) : connection.prepare(sql).run()).changes
    )
  }

  function listIndexedDetailSources(
    siteId?: string
  ): { id: number; siteId: string; path: string }[] {
    const connection = database()
    const rows = siteId
      ? connection
          .prepare(
            `SELECT id, site_id, detail_path FROM video_sources
             WHERE site_id = ? AND detail_cached_at <> ''`
          )
          .all(siteId)
      : connection
          .prepare(
            `SELECT id, site_id, detail_path FROM video_sources WHERE detail_cached_at <> ''`
          )
          .all()
    return rows.map((row) => {
      const raw = row as Record<string, unknown>
      return { id: num(raw.id), siteId: text(raw.site_id), path: text(raw.detail_path) }
    })
  }

  return {
    init: async () => {
      if (db) return
      const connection = openDatabase(file)
      try {
        initSchema(connection)
        db = connection
      } catch (error) {
        closeDatabase(file)
        db = null
        throw error
      }
    },
    close: () => {
      closeDatabase(file)
      db = null
      adultReady = false
    },
    connection: database,
    rebuild: async () => {
      closeDatabase(file)
      db = null
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          if (existsSync(`${file}${suffix}`)) {
            rmSync(`${file}${suffix}`, { force: true })
          }
        } catch {
          // 文件被占用时不假装清理成功，让界面提示失败而不是继续用旧库
          throw new Error('DB')
        }
      }
      const connection = openDatabase(file)
      initSchema(connection)
      db = connection
      // 新库是空的：列天然和任何 18+ 定义对齐，把当前指纹落盘，省掉下次启动的一轮重建
      writeMeta(ADULT_FINGERPRINT_KEY, adultFingerprint())
      ensureAdultIndex(connection)
      adultReady = true
    },
    ensureSite,
    listCacheSites,
    removeSite,
    purgeOrphanVideos,
    cleanPics,
    scanPicStats,
    writePage,
    listStaleSources,
    deleteSources,
    recomputeVideos,
    listVideos,
    countVideos: countMatching,
    listVideosByIds,
    getVideoIdentity,
    listVideoNameKeys,
    findVideoIdsByNameKeys,
    listVideoCounts,
    setEpisodeCount,
    setDisabledSites: (siteIds) => {
      disabledSiteIds = [...new Set(siteIds.filter((id) => typeof id === 'string' && id))]
    },
    setAdultHidden: (hidden) => {
      adultHidden = Boolean(hidden)
    },
    setAdultFilters: (siteIds, categories) => {
      adultSiteIds = [...new Set(siteIds.filter((id) => typeof id === 'string' && id))]
      const seen = new Set<string>()
      adultCategoryFilters = []
      for (const item of categories) {
        const siteId = typeof item?.siteId === 'string' ? item.siteId : ''
        const categoryId = typeof item?.categoryId === 'string' ? item.categoryId : ''
        if (!siteId || !categoryId) continue
        const key = adultPairKey(siteId, categoryId)
        if (seen.has(key)) continue
        seen.add(key)
        adultCategoryFilters.push({ siteId, categoryId })
      }
      adultSiteIdSet = new Set(adultSiteIds)
      adultPairKeySet = seen
      // 缓存库还没打开时只记下定义；等 init 之后的第一次 refreshAdultVisibility 再来对齐
      if (!db) {
        adultReady = false
        return
      }
      // 重建正在跑：定义没变就让它跑完，变了就让它从头再来（不能在这时候信任库里的列，
      // 它可能正被上一份定义改写）
      if (adultRebuildRunning) {
        if (adultRebuildFingerprint !== adultFingerprint()) adultRebuildRestart = true
        return
      }
      // 定义没变、库里的列也已经对齐：直接用列查询，不用再扫一遍 50 万行
      if (readMeta(ADULT_FINGERPRINT_KEY) === adultFingerprint()) {
        adultReady = true
        ensureAdultIndex(db)
        return
      }
      // 首次升级 / 改过 18+ 站点或分类：后台分批重算，期间查询退回 EXISTS 表达式
      scheduleAdultRebuild()
    },
    listAdultVideoIds,
    listManualAdultVideoIds,
    listSourceCategories,
    updateVideo,
    stats,
    capacity,
    getProgress,
    listProgress,
    prepareTask,
    updateProgress,
    resetInterrupted,
    listInterruptedProgress,
    addSearchWords,
    listSearchWords,
    listPendingSearchWords,
    markSearchWord,
    resetSearchWords,
    clearSearchWords,
    clearProgress,
    getVideoDetail,
    getDetailSource,
    setDetailIndex,
    setDetailHashes,
    touchDetailAccess,
    clearDetailIndex,
    resetDetailIndex,
    listIndexedDetailSources
  }
}
