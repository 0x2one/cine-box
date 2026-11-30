import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

/** 仓库根目录：Electron 按 package.json 的 main（out/main/index.js）启动，跑之前要先 pnpm build */
const REPO_ROOT = resolve(__dirname, '..')

/** 主窗口地址：构建产物走 file://…/index.html，pnpm dev 那套走 http://localhost:5173 */
export const MAIN_WINDOW_URL = /^(file:.*\/index\.html|https?:\/\/localhost[:/].*)$/

export interface LaunchedApp {
  electronApp: ElectronApplication
  /** 第一个窗口（主窗口）：launchApp 已经等到 index.html 导航完成并触发 load */
  page: Page
  /** 本用例专属的 userData 目录，结束时由 closeApp 删掉 */
  userDataDir: string
}

/**
 * 自动化专用 Chromium 开关。
 *
 * 测试窗被别的窗口挡住（本机往往同时开着真实实例）或 CI 里没有窗口管理器时，Chromium 会把渲染进程
 * 降频 / 暂停 rAF；Playwright 的点击要等元素连续两帧稳定，一旦被节流就会一直等到用例超时。
 * --disable-backgrounding-occluded-windows / --disable-renderer-backgrounding 关掉这套降频，
 * Windows 的原生遮挡计算再单独用 --disable-features 关一次；Linux 的 xvfb 没有 GPU，顺手关硬件加速。
 */
const AUTOMATION_SWITCHES = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
  ...(process.platform === 'linux' ? ['--disable-gpu'] : [])
]

/**
 * 起一个隔离的 Electron 实例。
 *
 * userData 用 mkdtemp 新建，并通过 CINEBOX_USER_DATA 交给主进程（见 src/main/index.ts 顶部）：
 * 单实例锁按 userData 计算，所以每个用例都是另一把锁，既能和本机真实实例并存，也能连续反复启动。
 * env 必须从 process.env 展开再覆盖——Playwright 只要收到 env 就不再合并进程环境。
 */
export async function launchApp(): Promise<LaunchedApp> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'cinebox-e2e-'))
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  env.CINEBOX_USER_DATA = userDataDir
  // 从 Electron 宿主（VS Code / 某些 IDE 终端）继承的 ELECTRON_RUN_AS_NODE 会让 electron.exe
  // 退化成纯 Node，连 --remote-debugging-port 都不认；Playwright 只清 NODE_OPTIONS，这里自己删
  delete env.ELECTRON_RUN_AS_NODE

  const electronApp = await electron.launch({
    // 开关放在 app 路径前面，Electron 才会把它们当成自己的 Chromium 参数
    args: [...AUTOMATION_SWITCHES, '.'],
    cwd: REPO_ROOT,
    env
  })
  const page = await electronApp.firstWindow()
  // 先等主窗口真的导航到 index.html 并加载完，再交给用例：expect 的 10s 只该管界面断言，
  // 冷启动（杀毒软件扫 electron.exe、机器同时跑构建）偶尔会超过 10s，这里用 60s 的用例超时等它
  await page.waitForURL(MAIN_WINDOW_URL, { timeout: 45_000 })
  await page.waitForLoadState('load', { timeout: 45_000 })
  return { electronApp, page, userDataDir }
}

/**
 * 关掉 Electron 并清理临时 userData。
 *
 * 播放窗用例会自己关掉全部窗口让应用退出，这时再 close() 可能撞上 target closed，忽略即可；
 * 临时目录带重试地删：Windows 上 SQLite / Chromium 的句柄偶尔比进程退出晚一点释放。
 */
export async function closeApp(
  electronApp: ElectronApplication,
  userDataDir: string
): Promise<void> {
  try {
    await electronApp.close()
  } catch {
    // 应用已经自行退出：close() 报 target closed 属于预期，真正的退出由用例自己断言
  }
  await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
