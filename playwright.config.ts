import { defineConfig } from '@playwright/test'

/**
 * E-02：Playwright Electron 冒烟。
 *
 * 只跑本机已构建的 Electron（`main` 指向 out/main/index.js），不下载浏览器；
 * 每个用例自己 mkdtemp 一份 userData 走 CINEBOX_USER_DATA，所以和本机正在运行的真实实例互不影响。
 */
export default defineConfig({
  testDir: './e2e',
  // 用例之间没有共享状态，但每个都要起一个 Chromium：串行跑在 CI 小机器上更稳，也更好读日志
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // 失败留现场：截图与 trace 都落在 test-results/（已写进 .gitignore）
  use: {
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure'
  },
  reporter: [['list']]
})
