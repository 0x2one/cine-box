import { app } from 'electron'
import { is } from '@electron-toolkit/utils'
import type { IpcContext } from './context'

/** 入参地址长度上限：与主进程 stream-proxy 的 MAX_TARGET_LENGTH 保持一致 */
const MAX_URL_LENGTH = 8 * 1024

/**
 * 性能对比（spike）专用开关：开发期设 `CINEBOX_PLAYER_STREAM_PROXY=0` 时
 * `player:streamUrl` 直接返回失败，渲染层回退原始地址，用来量「直连 vs 代理」的差异。
 * 打包后 `is.dev` 为假，开关不生效。
 */
const PROXY_DISABLED = is.dev && process.env['CINEBOX_PLAYER_STREAM_PROXY'] === '0'

/** 这个 sender 是不是播放窗 / 画中画窗（其它 renderer 不允许借用代理） */
function isStreamWindow(ctx: IpcContext, senderId: number): boolean {
  return (
    senderId === ctx.playerWindows.webContentsId() || senderId === ctx.pipWindows.webContentsId()
  )
}

/**
 * E-06：播放窗 / 画中画窗的流代理入口。
 *
 * `player:streamUrl` 只把「远程 m3u8 地址」换成本机代理的入口地址（不做网络请求）：
 * - 入参手写校验：必须是合法的 http(s) 绝对地址，长度有限；
 * - sender 必须是播放窗或画中画窗，主窗口 / 控制台调用一律 FORBIDDEN；
 * - 本机缓存（127.0.0.1 的 HLS 服务）与 cine-file:// 由渲染层直接跳过，不到这里来。
 *
 * 通道注册与代理销毁都放在本模块，index.ts 只多一行 `registerStream(ctx)`。
 */
export function registerStream(ctx: IpcContext): void {
  ctx.registry.handleIpc('player:streamUrl', async (event, input: unknown) => {
    if (!isStreamWindow(ctx, event.sender.id)) {
      return { ok: false, error: 'FORBIDDEN' }
    }
    const raw = input && typeof input === 'object' ? (input as { url?: unknown }).url : undefined
    const url = typeof raw === 'string' ? raw.trim() : ''
    if (!url || url.length > MAX_URL_LENGTH) return { ok: false, error: 'INVALID_INPUT' }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return { ok: false, error: 'INVALID_INPUT' }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'INVALID_INPUT' }
    }
    if (PROXY_DISABLED) return { ok: false, error: 'DISABLED' }
    try {
      const proxied = await ctx.streamProxy.urlFor(parsed.href)
      // 本机 / 内网 / 非 http(s) 目标不给代理：渲染层按失败回退原始地址
      if (!proxied) return { ok: false, error: 'NOT_PROXYABLE' }
      return { ok: true, url: proxied }
    } catch {
      return { ok: false, error: 'PROXY_FAILED' }
    }
  })

  // 代理只服务播放窗：应用退出时关掉监听，别把端口留在系统里
  app.on('before-quit', () => ctx.streamProxy.dispose())
}
