import { expect, test } from '@playwright/test'
import { closeApp, launchApp } from './launch-app'

/**
 * E-02 用例二：从标题栏进控制台，再切到站点分区。
 *
 * 断言点：
 * 1. 首页已就绪；
 * 2. 点「更多」菜单（titlebar-more）后出现「控制台」菜单项（menu-console），点它；
 * 3. 控制台页（console-page）可见；
 * 4. 点左侧「站点」（console-nav-sites）后站点页（sites-page）可见。
 *
 * 菜单项由 antd Dropdown 渲染到 body 的 portal 里，但仍在同一个 page 上，getByTestId 照样找得到。
 */
test('标题栏「更多」→ 控制台 → 站点', async () => {
  const { electronApp, page, userDataDir } = await launchApp()
  try {
    await expect(page.getByTestId('home-page')).toBeVisible()

    await page.getByTestId('titlebar-more').click()
    await page.getByTestId('menu-console').click()
    await expect(page.getByTestId('console-page')).toBeVisible()

    await page.getByTestId('console-nav-sites').click()
    await expect(page.getByTestId('sites-page')).toBeVisible()
  } finally {
    await closeApp(electronApp, userDataDir)
  }
})
