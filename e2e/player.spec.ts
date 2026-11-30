import { expect, test, type Page } from '@playwright/test'
import { closeApp, launchApp } from './launch-app'

/** src/preload/api.d.ts 里的全局 Api 只参与渲染层 tsconfig；e2e 不参与 tsc 工程，这里只声明用到的部分 */
interface PlayerBridge {
  open: (input: { videoId: number; title: string }) => Promise<{ ok: boolean; error?: string }>
}

/** 在主窗口里直接调 preload 的 player.open：和用户点封面走同一条路径，播放页不需要测试钩子 */
function openPlayer(page: Page): Promise<{ ok: boolean; error?: string }> {
  return page.evaluate(() =>
    (window as unknown as { api: { player: PlayerBridge } }).api.player.open({
      videoId: 1,
      title: 'e2e 冒烟'
    })
  )
}

/**
 * E-02 用例三：打开独立播放窗，然后关掉全部窗口，应用能正常退出。
 *
 * 断言点：
 * 1. player.open 返回 ok（videoId 1 在临时库里不存在，播放页会显示错误态，但窗口照开）；
 * 2. 新窗口 URL 含 player.html，且播放页根节点 .player-app 可见（不改播放页代码，用它自己的 class 当锚点）；
 * 3. 关掉所有 BrowserWindow 后主进程触发 window-all-closed → app.quit()，'close' 事件到达且退出码为 0。
 */
test('打开播放窗，关闭全部窗口后应用正常退出', async () => {
  const { electronApp, page, userDataDir } = await launchApp()
  try {
    await expect(page.getByTestId('home-page')).toBeVisible()

    // 先挂监听再触发：播放窗创建得很快，晚一步 waitForEvent 会错过
    const windowPromise = electronApp.waitForEvent('window')
    const opened = await openPlayer(page)
    expect(opened.ok).toBe(true)

    const playerPage = await windowPromise
    expect(playerPage.url()).toContain('player.html')
    await expect(playerPage.locator('.player-app')).toBeVisible()

    const closed = electronApp.waitForEvent('close')
    // 进程对象要在退出前拿住：应用关掉后 electronApp.process() 已经不可用了
    const child = electronApp.process()
    try {
      await electronApp.evaluate(({ BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) window.close()
      })
    } catch {
      // 关掉最后一个窗口后主进程马上开始退出，evaluate 的通道可能先断：真正的退出看 close 事件
    }
    await closed
    expect(child.exitCode).toBe(0)
  } finally {
    await closeApp(electronApp, userDataDir)
  }
})
