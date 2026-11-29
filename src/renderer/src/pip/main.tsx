import { createRoot } from 'react-dom/client'
import PipApp from './PipApp'
import {
  applyPlayerAppearance,
  findAccent,
  findTheme,
  readStoredAccent,
  readStoredTheme
} from '../theme/appearance'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { installErrorReporting } from '../utils/report-error'
import './pip.css'

/**
 * 画中画小窗的入口：先套上播放页那套深色色板再渲染，
 * 避免打开瞬间闪一下别的配色（和播放页的 boot 同一套做法）。
 */
async function boot(): Promise<void> {
  let accentKey = readStoredAccent().key
  let themeKey = readStoredTheme().key
  try {
    const appearance = await window.api.appearance.get()
    if (appearance) {
      accentKey = appearance.accent
      themeKey = appearance.theme
    }
  } catch {
    // 主进程还没上报过外观：沿用本地存的强调色与配色
  }
  applyPlayerAppearance(findAccent(accentKey), findTheme(themeKey))
  // 小窗的报错也进主进程日志（E-07）
  installErrorReporting()
  createRoot(document.getElementById('pip-root')!).render(
    <ErrorBoundary>
      <PipApp initialAccent={accentKey} />
    </ErrorBoundary>
  )
}

void boot()
