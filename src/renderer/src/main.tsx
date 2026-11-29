import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'
import App from './App'
import ThemeProvider from './theme/ThemeProvider'
import { applyStoredAppearance } from './theme/appearance'
import { ErrorBoundary } from './components/ErrorBoundary'
import { installErrorReporting } from './utils/report-error'

// 本项目仅支持中文：全局固定中文语言包，不做语言切换
dayjs.locale('zh-cn')

// 首帧前写入主题，避免深色模式下先闪一下浅色
applyStoredAppearance()

// 全局错误钩子先挂上：之后的任何报错都会进主进程日志（E-07）
installErrorReporting()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <ThemeProvider>
        <App startView={window.api.app.startView()} />
      </ThemeProvider>
    </ErrorBoundary>
  </StrictMode>
)
