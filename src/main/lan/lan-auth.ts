import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

/**
 * 局域网影院的 PIN 鉴权（D-01）：
 * - PIN 只存 scrypt 哈希 + 随机盐，配置里没有明文；
 * - 会话是**内存态**的随机 token，放在 HttpOnly + SameSite=Lax 的 cookie 里，
 *   服务重启 / 改 PIN / 关掉鉴权都会清空，浏览器里旧 cookie 立刻失效；
 * - 同一 IP 一分钟内最多错 5 次，防止在家庭局域网里被顺手试穿。
 */

/** PIN 只能是 4–6 位数字：手机数字键盘够用，也留了点猜的成本 */
export const LAN_PIN_MIN = 4
export const LAN_PIN_MAX = 6
export const LAN_SESSION_COOKIE = 'lan_session'
/** 会话有效期：一周内重开浏览器不用重输，服务重启照样失效 */
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** 失败限流：每个 IP 一分钟最多 5 次，第 6 次直接 429 */
const ATTEMPT_LIMIT = 5
const ATTEMPT_WINDOW_MS = 60_000
const KEY_LENGTH = 32

const PIN_PATTERN = new RegExp(`^\\d{${LAN_PIN_MIN},${LAN_PIN_MAX}}$`)

export interface LanPinRecord {
  /** scrypt(pin, salt) 的十六进制串 */
  pinHash: string
  /** 随机盐，十六进制 */
  pinSalt: string
}

export interface LanAuthConfig extends LanPinRecord {
  /** 用户开关：关掉就回到「局域网内谁都能看」，PIN 留着方便再打开 */
  enabled: boolean
}

export const EMPTY_LAN_AUTH: LanAuthConfig = { enabled: false, pinHash: '', pinSalt: '' }

export function isValidLanPin(value: unknown): value is string {
  return typeof value === 'string' && PIN_PATTERN.test(value)
}

export function hasLanPin(auth: LanAuthConfig): boolean {
  return Boolean(auth.pinHash && auth.pinSalt)
}

export function createLanPinRecord(pin: string): LanPinRecord {
  const pinSalt = randomBytes(16).toString('hex')
  return { pinSalt, pinHash: scryptSync(pin, pinSalt, KEY_LENGTH).toString('hex') }
}

export function verifyLanPin(pin: string, record: LanPinRecord): boolean {
  if (!record.pinHash || !record.pinSalt) return false
  const expected = Buffer.from(record.pinHash, 'hex')
  if (expected.length === 0) return false
  let actual: Buffer
  try {
    actual = scryptSync(pin, record.pinSalt, expected.length)
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export interface LanSessions {
  /** 发一个新 token（登录成功时用） */
  issue: () => string
  /** 校验 cookie 里的 token；过期就顺手删掉 */
  verify: (token: string | undefined) => boolean
  /** 主动登出：只作废这一个 token */
  revoke: (token: string | undefined) => void
  /** 改 PIN / 开关鉴权 / 重启服务时清空全部会话 */
  clear: () => void
  /** cookie 的 Max-Age 用（秒） */
  ttlSeconds: number
}

export function createLanSessions(ttlMs = SESSION_TTL_MS): LanSessions {
  const sessions = new Map<string, number>()

  const prune = (now: number): void => {
    for (const [token, expiresAt] of sessions) {
      if (expiresAt <= now) sessions.delete(token)
    }
  }

  return {
    ttlSeconds: Math.max(60, Math.floor(ttlMs / 1000)),
    issue: () => {
      const now = Date.now()
      prune(now)
      const token = randomBytes(24).toString('hex')
      sessions.set(token, now + ttlMs)
      return token
    },
    verify: (token) => {
      if (!token) return false
      const expiresAt = sessions.get(token)
      if (!expiresAt) return false
      if (expiresAt <= Date.now()) {
        sessions.delete(token)
        return false
      }
      return true
    },
    revoke: (token) => {
      if (token) sessions.delete(token)
    },
    clear: () => sessions.clear()
  }
}

export interface LanAttempts {
  /** 这个 IP 是否已经被锁住（超了 5 次 / 分钟） */
  blocked: (ip: string) => boolean
  /** 记一次失败 */
  fail: (ip: string) => void
  /** 登录成功：清掉这个 IP 的失败记录 */
  succeed: (ip: string) => void
  /** 全清（改 PIN / 重启服务时） */
  reset: () => void
}

export function createLanAttempts(
  limit = ATTEMPT_LIMIT,
  windowMs = ATTEMPT_WINDOW_MS
): LanAttempts {
  /** key 是 IP，value 是窗口内的失败时间戳 */
  const failures = new Map<string, number[]>()

  const recent = (ip: string): number[] => {
    const now = Date.now()
    const list = (failures.get(ip) ?? []).filter((at) => now - at < windowMs)
    if (list.length === 0) failures.delete(ip)
    else failures.set(ip, list)
    return list
  }

  return {
    blocked: (ip) => recent(ip).length >= limit,
    fail: (ip) => {
      const list = recent(ip)
      list.push(Date.now())
      failures.set(ip, list)
    },
    succeed: (ip) => {
      failures.delete(ip)
    },
    reset: () => failures.clear()
  }
}
