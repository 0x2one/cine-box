import { Notification } from 'electron'

/**
 * 系统通知（A-08）。
 *
 * 三个来源：下载完成、追剧更新（A-07）、采集失败。只在主窗口没有焦点时弹，
 * 避免用户正看着应用还被打扰；点击通知把主窗口拉到前台并带上 `route`，
 * 渲染层用 `app:navigate` 事件切到对应页面。
 *
 * 开关是 `AppSettings.notifications`（默认开）：关掉后一条都不弹。
 */

export interface NotifyInput {
  title: string
  body: string
  /** 点击通知后要打开的页面（AppView 的取值，如 downloads / console / favorites） */
  route?: string
}

export interface NotificationService {
  /** @returns 是否真的弹出了通知（不支持 / 关闭 / 主窗口有焦点时为 false） */
  notify: (input: NotifyInput) => boolean
  dispose: () => void
}

export function createNotificationService(options: {
  /** 设置里的总开关 */
  enabled: () => boolean
  /** 主窗口是否有焦点 */
  isWindowFocused: () => boolean
  /** 把主窗口拉到前台 */
  showWindow: () => void
  /** 点击通知后主进程推给渲染层的事件 */
  sendRoute: (route: string) => void
}): NotificationService {
  /** 正在显示的通知：退出前统一关掉，避免应用退出后还挂在系统通知中心 */
  const active = new Set<Notification>()

  function supported(): boolean {
    try {
      return Notification.isSupported()
    } catch {
      return false
    }
  }

  function notify(input: NotifyInput): boolean {
    if (!options.enabled()) return false
    if (options.isWindowFocused()) return false
    if (!supported()) return false
    const title = typeof input?.title === 'string' ? input.title.trim() : ''
    const body = typeof input?.body === 'string' ? input.body.trim() : ''
    if (!title) return false

    try {
      const notification = new Notification({
        title,
        body,
        // Windows 上不静音：下载完成 / 追剧更新的提示音是唯一的「看一眼」提示
        silent: false
      })
      active.add(notification)
      const forget = (): void => {
        active.delete(notification)
      }
      notification.on('close', forget)
      notification.on('failed', forget)
      notification.on('click', () => {
        forget()
        options.showWindow()
        const route = typeof input.route === 'string' ? input.route.trim() : ''
        if (route) options.sendRoute(route)
      })
      notification.show()
      return true
    } catch {
      // 未签名的 Windows 安装包 / 没有通知服务的 Linux 桌面可能直接抛错，静默跳过
      return false
    }
  }

  return {
    notify,
    dispose: () => {
      for (const notification of active) {
        try {
          notification.close()
        } catch {
          // 通知已经被系统关掉
        }
      }
      active.clear()
    }
  }
}
