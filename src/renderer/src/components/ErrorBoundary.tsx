import { Component, type ErrorInfo, type ReactNode } from 'react'
import { reportRendererError } from '../utils/report-error'

/**
 * 顶层错误边界（E-07）：任何一个页面组件抛错时，别让整个窗口变成空白 ——
 * 换成一张「出错了」的卡片，带上「重新加载」和「导出诊断信息」，同时把错误写进日志。
 *
 * 样式全部内联：这个组件要在主窗口、播放窗、画中画三个入口都能用，
 * 不依赖各自的 CSS 包（播放窗只有 player.css），也不指望主题变量已经就绪。
 */
const overlayStyle: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 9999,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 24,
  background: 'rgba(12, 15, 19, 0.94)',
  color: '#eef2f8',
  fontFamily: 'inherit'
}

const cardStyle: React.CSSProperties = {
  width: '100%',
  maxWidth: 460,
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  padding: '26px 24px 22px',
  border: '1px solid rgba(255, 255, 255, 0.12)',
  borderRadius: 18,
  background: '#131a23',
  boxShadow: '0 24px 60px rgba(0, 0, 0, 0.45)'
}

const buttonStyle: React.CSSProperties = {
  padding: '9px 16px',
  border: '1px solid rgba(255, 255, 255, 0.16)',
  borderRadius: 10,
  background: 'transparent',
  color: '#eef2f8',
  fontFamily: 'inherit',
  fontSize: 13,
  cursor: 'pointer'
}

const primaryButtonStyle: React.CSSProperties = {
  ...buttonStyle,
  border: 'none',
  background: '#1296db',
  color: '#fff',
  fontWeight: 600
}

export class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: ReactNode }) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    reportRendererError({
      message: error.message,
      stack: `${error.stack ?? ''}\n--- componentStack ---\n${info.componentStack ?? ''}`,
      source: 'ErrorBoundary'
    })
  }

  private reload = (): void => {
    window.location.reload()
  }

  private exportDiagnostics = (): void => {
    void window.api.diagnostics.export()
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div style={overlayStyle}>
        <div style={cardStyle}>
          <span
            aria-hidden="true"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 34,
              height: 34,
              borderRadius: '50%',
              background: 'rgba(240, 86, 62, 0.18)',
              color: '#ff9b8a',
              fontSize: 18,
              fontWeight: 700
            }}
          >
            !
          </span>
          <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>界面出了点问题</h1>
          <p style={{ margin: 0, color: '#a1adbe', fontSize: 12.5, lineHeight: 1.7 }}>
            这一块没能正常渲染。可以先重新加载；如果反复出现，导出诊断信息发给开发者，日志里会有完整的报错。
          </p>
          <pre
            style={{
              margin: 0,
              padding: '10px 12px',
              maxHeight: 120,
              overflow: 'auto',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: 10,
              background: '#0f141c',
              color: '#ffb4a8',
              fontSize: 11.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word'
            }}
          >
            {error.message}
          </pre>
          <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
            <button type="button" style={primaryButtonStyle} onClick={this.reload}>
              重新加载
            </button>
            <button type="button" style={buttonStyle} onClick={this.exportDiagnostics}>
              导出诊断信息
            </button>
          </div>
        </div>
      </div>
    )
  }
}
