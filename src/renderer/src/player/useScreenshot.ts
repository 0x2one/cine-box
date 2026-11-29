import { useCallback, useEffect, useRef, useState } from 'react'

export interface ScreenshotNotice {
  /** 落盘后的文件名（不含目录）：提示里只显示这一截，路径太长会顶出画面 */
  name: string
}

/** 提示停留时长：够看清文件名、点一下「打开文件夹」，又不至于一直压在画面上 */
const NOTICE_MS = 8000

/**
 * 播放页截图（C-04）：把当前画面截成 PNG 交给主进程落盘，成功后弹一条「打开文件夹」提示。
 *
 * 只负责「截 → 存 → 提示」，画面从哪来由调用方给（`capture` 通常读 `useArtPlayer` 暴露的方法）。
 * 失败走 `onError`（播放器自带的 notice），不弹提示条 —— 没有文件可打开。
 */
export function useScreenshot(options: {
  /** 取当前帧：拿不到画面（还没起播 / 跨域污染）时返回 null */
  capture: () => string | null
  /** 片名和集名：主进程拼成「片名-集名-时间.png」 */
  describe: () => { title: string; episode: string }
  /** 失败提示：交给播放器的 notice */
  onError: (message: string) => void
}): {
  notice: ScreenshotNotice | null
  take: () => void
  openFolder: () => void
  dismiss: () => void
} {
  const [notice, setNotice] = useState<ScreenshotNotice | null>(null)
  const timerRef = useRef<number | null>(null)
  /** 回调放 ref：`take` 要稳定（控制条那颗按钮在实例创建时就绑好了） */
  const captureRef = useRef(options.capture)
  const describeRef = useRef(options.describe)
  const errorRef = useRef(options.onError)
  useEffect(() => {
    captureRef.current = options.capture
    describeRef.current = options.describe
    errorRef.current = options.onError
  })

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  // 组件卸载（换片 / 关窗）时把定时器清掉，别在卸载后 setState
  useEffect(() => clearTimer, [clearTimer])

  const dismiss = useCallback(() => {
    clearTimer()
    setNotice(null)
  }, [clearTimer])

  const take = useCallback(() => {
    const dataUrl = captureRef.current()
    if (!dataUrl) {
      errorRef.current('截取画面失败，等画面出来再试')
      return
    }
    const { title, episode } = describeRef.current()
    window.api.player
      .saveScreenshot({ dataUrl, title, episode })
      .then((result) => {
        if (!result.ok) {
          errorRef.current(
            result.error === 'INVALID_IMAGE'
              ? '截图失败：画面取不到'
              : '截图保存失败：下载目录不可写'
          )
          return
        }
        clearTimer()
        setNotice({ name: result.path.split(/[\\/]/).pop() ?? '截图.png' })
        timerRef.current = window.setTimeout(() => setNotice(null), NOTICE_MS)
      })
      .catch(() => errorRef.current('截图保存失败'))
  }, [clearTimer])

  const openFolder = useCallback(() => {
    void window.api.player.openScreenshotFolder()
    dismiss()
  }, [dismiss])

  return { notice, take, openFolder, dismiss }
}
