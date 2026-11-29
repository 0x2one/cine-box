import { existsSync, statfsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { DatabaseSync } from 'node:sqlite'

/**
 * 数据库维护（E-09）：`PRAGMA optimize` / WAL checkpoint / `VACUUM`。
 *
 * 为什么 VACUUM 要放到 worker 里跑：`node:sqlite` 只有同步 API，在 900MB 的缓存库上
 * 直接 `VACUUM` 会把主进程整个卡住几十秒（IPC、托盘菜单、下载进度全停）。worker 线程里
 * 用一条独立连接做，主进程照常渲染；两边都是 WAL，主连接空闲时不会互相锁。
 *
 * 磁盘空间要先算：VACUUM 会重写整个文件，需要约 2 倍空间，空间不够就别开始（SQLite
 * 半路报「database or disk is full」只会留下一个更碎的库）。
 */

export interface DbFileSizes {
  /** 主文件字节数 */
  db: number
  wal: number
  shm: number
  /** 三者之和：容量卡片上「缓存索引」显示的就是它 */
  total: number
}

export type VacuumError = 'DISK_FULL' | 'BUSY' | 'FAILED'

export interface VacuumResult {
  ok: boolean
  error?: VacuumError
  /** 整理前 / 后（db + wal + shm） */
  beforeBytes: number
  afterBytes: number
  /** 实际释放（可能为 0：库本来就很紧凑） */
  freedBytes: number
  elapsedMs: number
  /** 目标磁盘剩余空间，UI 里可以提示「整理后还剩多少」 */
  freeBytes: number
}

/** 三个文件的字节数（-wal / -shm 可能不存在） */
export function databaseFileSizes(file: string): DbFileSizes {
  const read = (target: string): number => {
    try {
      return existsSync(target) ? statSync(target).size : 0
    } catch {
      return 0
    }
  }
  const db = read(file)
  const wal = read(`${file}-wal`)
  const shm = read(`${file}-shm`)
  return { db, wal, shm, total: db + wal + shm }
}

/** 目标目录所在磁盘的剩余字节（statfs 失败就返回 0，等于「不知道」） */
export function freeDiskBytes(directory: string): number {
  try {
    const stats = statfsSync(directory)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return 0
  }
}

/** 退出时跑一次：让 SQLite 自己决定要不要 ANALYZE，代价很小 */
export function optimizeDatabase(connection: DatabaseSync): void {
  try {
    connection.exec('PRAGMA optimize')
  } catch (error) {
    console.error('PRAGMA optimize 失败', error)
  }
}

/** 把 WAL 合并回主库（TRUNCATE 会把 -wal 清空），顺便让下次启动少一次恢复 */
export function checkpointDatabase(connection: DatabaseSync): void {
  try {
    connection.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch (error) {
    console.error('WAL checkpoint 失败', error)
  }
}

/**
 * worker 里跑的整理脚本。用 `eval: true` 直接给字符串，不用再给 electron-vite 加一个入口。
 * 全部用 require：worker 的 eval 模式是 CommonJS。
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const startedAt = Date.now()
const done = (payload) => parentPort.postMessage({ ...payload, elapsedMs: Date.now() - startedAt })
try {
  const db = new DatabaseSync(workerData.file, { timeout: workerData.timeout })
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.exec('VACUUM')
    db.exec('PRAGMA optimize')
  } finally {
    try {
      db.close()
    } catch (error) {
      // 已经关掉
    }
  }
  done({ ok: true })
} catch (error) {
  done({ ok: false, error: String((error && error.message) || error) })
}
`

function classifyError(message: string): VacuumError {
  if (/database or disk is full|disk i\/o error/i.test(message)) return 'DISK_FULL'
  if (/busy|locked/i.test(message)) return 'BUSY'
  return 'FAILED'
}

/**
 * 整理一个数据库：先算空间、再丢给 worker 做 `wal_checkpoint(TRUNCATE)` + `VACUUM` + `PRAGMA optimize`。
 * 超时（默认 5 分钟）直接 terminate，返回 FAILED —— 大库确实可能跑很久，但卡死不能无限等。
 */
export function vacuumDatabase(file: string, timeoutMs = 5 * 60_000): Promise<VacuumResult> {
  const before = databaseFileSizes(file)
  const freeBytes = freeDiskBytes(dirname(file))
  const result = (payload: Partial<VacuumResult>): VacuumResult => {
    const after = databaseFileSizes(file)
    return {
      ok: payload.ok === true,
      error: payload.error,
      beforeBytes: before.total,
      afterBytes: after.total,
      freedBytes: Math.max(0, before.total - after.total),
      elapsedMs: payload.elapsedMs ?? 0,
      freeBytes: freeDiskBytes(dirname(file))
    }
  }

  // 空间不够就别开始：VACUUM 需要约 2 倍文件大小，再留 64MB 余量
  if (freeBytes > 0 && freeBytes < before.total * 2 + 64 * 1024 * 1024) {
    return Promise.resolve(result({ ok: false, error: 'DISK_FULL' }))
  }

  return new Promise<VacuumResult>((resolve) => {
    let settled = false
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { file, timeout: 15_000 }
    })
    const finish = (payload: Partial<VacuumResult>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.terminate().catch(() => {})
      resolve(result(payload))
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'FAILED' }), timeoutMs)
    worker.once('message', (payload: { ok?: boolean; error?: string; elapsedMs?: number }) => {
      finish(
        payload?.ok
          ? { ok: true, elapsedMs: payload.elapsedMs ?? 0 }
          : {
              ok: false,
              error: classifyError(String(payload?.error ?? '')),
              elapsedMs: payload?.elapsedMs ?? 0
            }
      )
    })
    worker.once('error', (error) => finish({ ok: false, error: classifyError(error.message) }))
    worker.once('exit', () => finish({ ok: false, error: 'FAILED' }))
  })
}
