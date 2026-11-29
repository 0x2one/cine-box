import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AppLogger } from './app-logger'
import { readLogFile } from './app-logger'
import type { ZipEntry } from './zip'

/**
 * 诊断包（E-07）：用户报「打不开 / 卡死」时，让他把这个 zip 发过来。
 *
 * 内容：
 * - `README.txt`：一句话说明 + 应用版本 / 平台 / 时间，方便人先扫一眼；
 * - `info.json`：版本、平台、路径、窗口尺寸、内存、局域网 / MCP / 代理这类服务状态；
 * - `settings.json`：设置快照，**密码 / token / PIN 一律打码**（脱敏在 `redactSecrets` 里做）；
 * - `stats.json`：两个库的统计与文件大小、收藏 / 进度的条数、下载记录汇总；
 * - `logs/main.log`（含轮转的历史）：应用日志；
 * - `crashes.json`：崩溃转储文件名 / 大小 / 时间（不打包二进制，几百 MB 没人传得动）。
 */

export interface DiagnosticsWindow {
  kind: string
  width: number
  height: number
}

export interface DiagnosticsInfo {
  name: string
  version: string
  electron: string
  chrome: string
  node: string
  v8: string
  platform: string
  arch: string
  packaged: boolean
  locale: string
  /** 本次启动时间（ISO） */
  startedAt: string
  /** 打包时间（ISO） */
  updatedAt: string
  uptimeSeconds: number
  memory: { rss: number; heapUsed: number; heapTotal: number }
  paths: { userData: string; downloadPath: string; logs: string; crashDumps: string }
  windows: DiagnosticsWindow[]
  services: Record<string, unknown>
  /** 原始设置快照：打包前由 redactSecrets 深拷贝并打码 */
  settings: unknown
  stats: Record<string, unknown>
}

const SECRET_KEY = /^(password|token|secret|authorization|pin|pinhash|pinsalt|cookie)$/i

/**
 * 深拷贝并把密钥类字段打码：设置里的代理密码、MCP token、局域网 PIN 的哈希都不能进诊断包。
 * 只替换「有值」的字符串，空串保留原样（看设置有没有配过更有用）。
 */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item))
  if (!value || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) {
      result[key] = typeof item === 'string' && item !== '' ? '***' : item
      continue
    }
    result[key] = redactSecrets(item)
  }
  return result
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

/** 崩溃转储目录只列元信息：文件名 / 大小 / 修改时间 */
function listCrashDumps(directory: string): { name: string; bytes: number; at: string }[] {
  if (!existsSync(directory)) return []
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith('.dmp'))
      .slice(0, 20)
      .map((name) => {
        try {
          const info = statSync(join(directory, name))
          return { name, bytes: info.size, at: info.mtime.toISOString() }
        } catch {
          return { name, bytes: 0, at: '' }
        }
      })
  } catch {
    return []
  }
}

export function buildDiagnosticsEntries(input: DiagnosticsInfo, logger: AppLogger): ZipEntry[] {
  const entries: ZipEntry[] = []
  const add = (name: string, body: string | Buffer): void => {
    entries.push({ name, data: typeof body === 'string' ? Buffer.from(body, 'utf-8') : body })
  }

  add(
    'README.txt',
    [
      '映盒影院 · 诊断信息',
      '',
      '这份压缩包是排查「打不开 / 卡死」用的：里面有应用版本、运行环境、设置快照、片库统计和最近的日志。',
      '设置里的密码、令牌和局域网 PIN 已经打码，可以放心发出来；日志里不会记录片库内容之外的隐私。',
      '',
      `应用版本：${input.version}${input.packaged ? '' : '（开发模式）'}`,
      `平台：${input.platform} / ${input.arch}`,
      `Electron：${input.electron} · Chrome：${input.chrome} · Node：${input.node}`,
      `本次启动：${input.startedAt}`,
      `导出时间：${input.updatedAt}`,
      `运行时长：${Math.round(input.uptimeSeconds / 60)} 分钟`,
      '',
      '文件说明：',
      '  info.json      运行环境、路径、窗口尺寸、局域网 / MCP / 代理状态',
      '  settings.json  设置快照（密码 / token / PIN 已打码）',
      '  stats.json     两个数据库的统计与文件大小、下载记录汇总',
      '  logs/main.log  应用日志（含轮转的历史）',
      '  crashes.json   崩溃转储文件名记录（不含转储本体）',
      ''
    ].join('\n')
  )

  add(
    'info.json',
    `${JSON.stringify(
      {
        name: input.name,
        version: input.version,
        packaged: input.packaged,
        electron: input.electron,
        chrome: input.chrome,
        node: input.node,
        v8: input.v8,
        platform: input.platform,
        arch: input.arch,
        locale: input.locale,
        startedAt: input.startedAt,
        updatedAt: input.updatedAt,
        uptimeSeconds: input.uptimeSeconds,
        memory: input.memory,
        paths: input.paths,
        windows: input.windows,
        services: input.services
      },
      null,
      2
    )}\n`
  )

  add('settings.json', `${JSON.stringify(redactSecrets(input.settings), null, 2)}\n`)
  add('stats.json', `${JSON.stringify(input.stats, null, 2)}\n`)

  const logs = logger.paths()
  if (logs.files.length === 0) {
    add('logs/main.log', logger.tail(500).join('\n') || '（没有日志）')
  } else {
    for (const file of logs.files) {
      add(`logs/${file.split(/[\\/]/).pop() || 'main.log'}`, readLogFile(file) || '（空文件）')
    }
  }

  add('crashes.json', `${JSON.stringify(listCrashDumps(input.paths.crashDumps), null, 2)}\n`)

  return entries
}

/** 诊断包里给「导出了多大」用 */
export function estimateEntriesBytes(entries: ZipEntry[]): number {
  return entries.reduce((total, entry) => total + entry.data.byteLength + entry.name.length + 60, 22)
}

export { formatBytes }
