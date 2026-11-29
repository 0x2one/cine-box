import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 应用日志（E-07）：主进程的未捕获异常、渲染进程上报的错误、窗口 / 采集之类的关键事件都写进
 * `userData/Data/Logs/main.log`，按 5MB × 3 轮转（main.log → main.1.log → main.2.log）。
 *
 * 设计要求：
 * - **写盘失败不能把应用带崩**：出错就退回内存环形缓冲，`flush()` 时再试一次；
 * - **崩溃现场要留得住**：每行同步 append，崩的时候不会丢在缓冲区里；
 * - 不吞异常：只负责记录，交给上层决定要不要继续跑。
 */

const MAX_BYTES = 5 * 1024 * 1024
/** 保留 main.log + 两个历史文件 */
const MAX_FILES = 3
/** 内存里兜底留多少行：写盘失败 / 还没初始化时 `tail()` 也有东西可看 */
const RING_SIZE = 500

export type AppLogLevel = 'info' | 'warn' | 'error'

interface LogRing {
  lines: string[]
}

export interface AppLogger {
  log: (level: AppLogLevel, scope: string, message: string, detail?: unknown) => void
  info: (scope: string, message: string, detail?: unknown) => void
  warn: (scope: string, message: string, detail?: unknown) => void
  error: (scope: string, message: string, detail?: unknown) => void
  /** 最近 N 行（含写盘失败时兜在内存里的） */
  tail: (limit?: number) => string[]
  /** 日志目录 + 目录下现存的文件（诊断包用） */
  paths: () => { directory: string; files: string[] }
  /** 兜底缓冲里还没落盘的行数 / 立刻重试写盘 */
  flush: () => void
}

function describeDetail(detail: unknown): string {
  if (detail === undefined || detail === null) return ''
  if (detail instanceof Error) return ` | ${detail.name}: ${detail.message}${detail.stack ? `\n${detail.stack}` : ''}`
  try {
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail)
    // 单行限制：日志行太长会把 tail / 导出撑爆
    return text ? ` | ${text.slice(0, 4000)}` : ''
  } catch {
    return ' | [无法序列化]'
  }
}

export function createAppLogger(directory: string): AppLogger {
  const file = join(directory, 'main.log')
  const ring: LogRing = { lines: [] }
  /** 写盘失败过的行：下次 flush 时补写 */
  let pending: string[] = []
  let writable = true

  const memorize = (line: string): void => {
    ring.lines.push(line)
    if (ring.lines.length > RING_SIZE) ring.lines.splice(0, ring.lines.length - RING_SIZE)
  }

  const rotate = (): void => {
    // main.2 最旧，直接删；main.1 → main.2，main → main.1
    try {
      const oldest = join(directory, `main.${MAX_FILES - 2}.log`)
      if (existsSync(oldest)) unlinkSync(oldest)
      for (let index = MAX_FILES - 3; index >= 0; index -= 1) {
        const from = index === 0 ? file : join(directory, `main.${index}.log`)
        const to = join(directory, `main.${index + 1}.log`)
        if (existsSync(from)) renameSync(from, to)
      }
    } catch (error) {
      console.error('轮转应用日志失败', error)
    }
  }

  const write = (line: string): void => {
    try {
      mkdirSync(directory, { recursive: true })
      appendFileSync(file, `${line}\n`, 'utf-8')
      writable = true
      try {
        if (statSync(file).size > MAX_BYTES) rotate()
      } catch {
        // 刚轮转掉 / 权限问题：下次再判断
      }
    } catch (error) {
      writable = false
      pending.push(line)
      if (pending.length > RING_SIZE) pending = pending.slice(-RING_SIZE)
      // 只往控制台喊一次，避免写盘一直失败时刷屏
      if (pending.length === 1) console.error('写应用日志失败，先存内存', error)
    }
  }

  const log = (level: AppLogLevel, scope: string, message: string, detail?: unknown): void => {
    const line = `${new Date().toISOString()} [${level}] [${scope}] ${message}${describeDetail(detail)}`
    memorize(line)
    write(line)
  }

  return {
    log,
    info: (scope, message, detail) => log('info', scope, message, detail),
    warn: (scope, message, detail) => log('warn', scope, message, detail),
    error: (scope, message, detail) => log('error', scope, message, detail),
    tail: (limit = 100) => ring.lines.slice(-Math.max(1, limit)),
    paths: () => {
      const files: string[] = []
      for (let index = 0; index < MAX_FILES; index += 1) {
        const target = index === 0 ? file : join(directory, `main.${index}.log`)
        if (existsSync(target)) files.push(target)
      }
      return { directory, files }
    },
    flush: () => {
      if (!writable || pending.length === 0) return
      const lines = pending
      pending = []
      for (const line of lines) write(line)
    }
  }
}

/** 读日志文件（诊断包直接塞原文，不需要解析） */
export function readLogFile(target: string): string {
  try {
    return readFileSync(target, 'utf-8')
  } catch {
    return ''
  }
}
