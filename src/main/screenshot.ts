import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * 播放页截图（C-04）落盘。
 *
 * 截图放在设置里的下载目录下面（`<downloadPath>/截图`），和下载中心、导出目录并列 ——
 * 用户改过下载位置之后截图也跟着走，不用再单独配一个路径。
 * 文件名是「片名-集名-时间.png」：时间用主进程的钟，同名的自动补 `(2)`、`(3)`。
 *
 * 这里只认 PNG 的 data URL（渲染层 `canvas.toDataURL('image/png')` 的结果），
 * 顺手校验 PNG 魔数 —— 渲染层传来的东西不可信，别把半个坏文件写进用户的下载目录。
 */

const SCREENSHOT_DIR = '截图'
/** 单张上限：4K PNG 实测 5–15MB，40MB 足够，超出按非法图片处理 */
const MAX_BYTES = 40 * 1024 * 1024
/** 文件名主干最多 60 个字：加上时间戳、重名后缀也得塞得进 Windows 的 260 字符路径 */
const MAX_STEM = 60
const PNG_PREFIX = 'data:image/png;base64,'
const PNG_MAGIC = '89504e470d0a1a0a'
/**
 * 文件名里不能出现的字符：Windows 的 `\ / : * ? " < > |`、控制字符。控制字符单独用
 * Unicode 的 Cc 类去（`\u0000-\u001f` 写成字面量会被 eslint 的 no-control-regex 拦）。
 */
const ILLEGAL = /[\\/:*?"<>|]/g
const CONTROL = /\p{Cc}/gu

export interface ScreenshotSaveInput {
  /** canvas 导出的 PNG data URL */
  dataUrl?: string
  /** 片名 / 集名：拼进文件名，可以缺省 */
  title?: string
  episode?: string
}

export type ScreenshotSaveResult =
  { ok: true; path: string } | { ok: false; error: 'INVALID_IMAGE' | 'WRITE_FAILED' }

export function screenshotDirectory(downloadPath: string): string {
  return path.join(downloadPath, SCREENSHOT_DIR)
}

/** 目录可能还没建过：打开文件夹前先补上 */
export async function ensureScreenshotDirectory(downloadPath: string): Promise<string> {
  const directory = screenshotDirectory(downloadPath)
  await fs.mkdir(directory, { recursive: true })
  return directory
}

/** 片名 / 集名 + 时间 -> 干净的文件名主干（不含扩展名） */
export function screenshotFileName(title: string, episode: string, at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
  const parts = [title.trim(), episode.trim()].filter(Boolean)
  const stem = [...parts, stamp]
    .join('-')
    .replace(CONTROL, '')
    .replace(ILLEGAL, '-')
    // 非法字符换成的中划线两边常留空格（`片名: 副标题` → `片名- 副标题`），顺手收干净
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+/g, ' ')
    .slice(0, MAX_STEM)
    .trim()
    .replace(/[. ]+$/, '')
  return stem || '截图'
}

export async function saveScreenshot(
  downloadPath: string,
  input: ScreenshotSaveInput
): Promise<ScreenshotSaveResult> {
  const dataUrl = typeof input?.dataUrl === 'string' ? input.dataUrl : ''
  if (!dataUrl.startsWith(PNG_PREFIX)) return { ok: false, error: 'INVALID_IMAGE' }

  const buffer = Buffer.from(dataUrl.slice(PNG_PREFIX.length), 'base64')
  if (buffer.byteLength < 100 || buffer.byteLength > MAX_BYTES) {
    return { ok: false, error: 'INVALID_IMAGE' }
  }
  if (buffer.subarray(0, 8).toString('hex') !== PNG_MAGIC)
    return { ok: false, error: 'INVALID_IMAGE' }

  const title = typeof input.title === 'string' ? input.title : ''
  const episode = typeof input.episode === 'string' ? input.episode : ''

  try {
    const directory = await ensureScreenshotDirectory(downloadPath)
    const stem = screenshotFileName(title, episode, new Date())
    const target = await nextPath(directory, stem)
    await fs.writeFile(target, buffer)
    return { ok: true, path: target }
  } catch {
    return { ok: false, error: 'WRITE_FAILED' }
  }
}

/** 同一秒连拍两张：第二张补 ` (2)`，再往后 ` (3)`… */
async function nextPath(directory: string, stem: string): Promise<string> {
  for (let index = 1; index < 1000; index += 1) {
    const name = index === 1 ? `${stem}.png` : `${stem} (${index}).png`
    const candidate = path.join(directory, name)
    if (!(await exists(candidate))) return candidate
  }
  return path.join(directory, `${stem}-${Date.now()}.png`)
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}
