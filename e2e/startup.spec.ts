import { expect, test } from '@playwright/test'
import { realpath } from 'fs/promises'
import { closeApp, launchApp, MAIN_WINDOW_URL } from './launch-app'

/**
 * E-02 用例一：应用能正常启动到首页，并且真的写进了这次测试的临时 userData。
 *
 * 断言点：
 * 1. 第一个窗口已加载 index.html（file:// 构建产物 / dev 的 localhost 都接受）；
 * 2. App 外壳（app-root）与首页根节点（home-page）可见；
 * 3. 主进程 app.getPath('userData') 等于 mkdtemp 出来的目录——CINEBOX_USER_DATA 生效，
 *    否则本机会话会和真实库串在一起。
 */
test('启动后加载首页，userData 指向测试目录', async () => {
  const { electronApp, page, userDataDir } = await launchApp()
  try {
    await expect(page).toHaveURL(MAIN_WINDOW_URL)
    await expect(page.getByTestId('app-root')).toBeVisible()
    await expect(page.getByTestId('home-page')).toBeVisible()

    const actual = await electronApp.evaluate(({ app }) => app.getPath('userData'))
    // Windows 上可能有短路径、macOS 的 /var 会指向 /private/var：两边都先 realpath 再比字面量
    expect(await realpath(actual)).toBe(await realpath(userDataDir))
  } finally {
    await closeApp(electronApp, userDataDir)
  }
})
