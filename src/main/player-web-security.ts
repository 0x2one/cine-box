import { is } from '@electron-toolkit/utils'

/**
 * 播放窗 / 画中画窗的同源策略开关。
 *
 * 默认永远是 `webSecurity: true`（E-06 之后不再靠关闭 CORS 绕过）。只有开发期
 * 跑性能对比时才允许用环境变量临时退回直连：`CINEBOX_PLAYER_WEB_SECURITY=0`。
 * 打包后的应用里 `is.dev` 为假，这个开关不起作用，不会成为线上后门。
 */
export function playerWebSecurity(): boolean {
  return !(is.dev && process.env['CINEBOX_PLAYER_WEB_SECURITY'] === '0')
}
