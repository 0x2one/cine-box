import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  AppstoreOutlined,
  BorderOutlined,
  CloseOutlined,
  CompassOutlined,
  CompressOutlined,
  FireOutlined,
  HeartOutlined,
  HistoryOutlined,
  MinusOutlined,
  MoreOutlined,
  SearchOutlined,
  SettingOutlined
} from '@ant-design/icons'
import { Dropdown } from 'antd'
import type { MenuProps } from 'antd'
import DownloadIcon from './DownloadIcon'
import logoUrl from '../assets/logo.svg'
import type { AppView } from '../types'

const IS_MAC = window.electron?.process?.platform === 'darwin'

/** 收进「更多」菜单的次级页面：停在其中任意一个时，菜单按钮点亮，指示当前页从哪来 */
const MENU_VIEWS: ReadonlySet<AppView> = new Set<AppView>([
  'favorites',
  'history',
  'downloads',
  'console',
  'settings',
  'about'
])

interface TitleBarProps {
  view: AppView
  onNavigate: (view: AppView) => void
}

/**
 * 自绘窗口操作栏：左侧 Logo + 标题，中间 推荐 / 搜索视频 / 找片看，右侧三点图标按钮 + 窗口按钮。
 * 收藏 / 历史 / 下载 / 控制台 / 设置这些次级入口统一收进三点按钮的下拉：标题栏只剩主次两级，
 * 菜单项带文字和图标，比一排同尺寸的图标更好认（macOS 保留原生红绿灯，不再重复绘制窗口按钮）。
 */
function TitleBar({ view, onNavigate }: TitleBarProps): React.JSX.Element {
  const [maximized, setMaximized] = useState(false)
  /** 首帧量的位置不要过渡，避免导航胶囊从 0 宽度展开 */
  const [pillLive, setPillLive] = useState(false)
  const navRef = useRef<HTMLElement>(null)
  const pillRef = useRef<HTMLSpanElement>(null)
  const homeRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLButtonElement>(null)
  const browseRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let alive = true
    void window.api.windowControls.isMaximized().then((value) => {
      if (alive) setMaximized(value)
    })
    const off = window.api.windowControls.onMaximizeChange(setMaximized)
    return () => {
      alive = false
      off()
    }
  }, [])

  /**
   * 导航胶囊：量当前 tab 的位置 / 宽度，直接写内联样式。
   * 用 DOM 写入而不是 state，切换时只有胶囊自己重新布局，不带着整条导航栏重渲染。
   */
  const placePill = useCallback((): void => {
    const nav = navRef.current
    const pill = pillRef.current
    if (!nav || !pill) return
    const target =
      view === 'home'
        ? homeRef.current
        : view === 'browse'
          ? browseRef.current
          : view === 'search'
            ? searchRef.current
            : null
    if (!target) {
      pill.style.opacity = '0'
      return
    }
    pill.style.opacity = '1'
    pill.style.width = `${target.offsetWidth}px`
    pill.style.transform = `translate3d(${target.offsetLeft}px, 0, 0)`
  }, [view])

  useLayoutEffect(() => {
    placePill()
  }, [placePill])

  useEffect(() => {
    // 字体 / 缩放变化会改变按钮宽度，重新量一次
    const nav = navRef.current
    if (!nav) return
    const observer = new ResizeObserver(() => placePill())
    observer.observe(nav)
    for (const element of [homeRef.current, searchRef.current, browseRef.current]) {
      if (element) observer.observe(element)
    }
    return () => observer.disconnect()
  }, [placePill])

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setPillLive(true))
    return () => window.cancelAnimationFrame(frame)
  }, [])

  const { minimize, maximize, close } = window.api.windowControls

  /**
   * 「更多」菜单：内容类入口（收藏 / 历史 / 下载）排在前面，配置类（控制台 / 设置）在分隔线之后。
   * key 直接复用 AppView，点击即导航；菜单里的文字和图标同时给，不再靠悬停猜图标含义。
   */
  const menuItems: MenuProps['items'] = [
    { key: 'favorites', icon: <HeartOutlined />, label: '收藏' },
    { key: 'history', icon: <HistoryOutlined />, label: '历史记录' },
    { key: 'downloads', icon: <DownloadIcon />, label: '下载中心' },
    { type: 'divider' },
    { key: 'console', icon: <AppstoreOutlined />, label: '控制台', 'data-testid': 'menu-console' },
    { key: 'settings', icon: <SettingOutlined />, label: '设置' }
  ]

  const handleMenuClick: MenuProps['onClick'] = ({ key }) => {
    if (
      key === 'favorites' ||
      key === 'history' ||
      key === 'downloads' ||
      key === 'console' ||
      key === 'settings'
    ) {
      onNavigate(key)
    }
  }

  return (
    <header className={`titlebar${IS_MAC ? ' titlebar--mac' : ''}`}>
      <button
        type="button"
        className="titlebar-brand"
        onClick={() => onNavigate('home')}
        title="返回推荐页"
      >
        <img className="titlebar-logo" src={logoUrl} alt="" draggable={false} />
        <span className="titlebar-name">映盒影院</span>
      </button>

      {/* 拖拽区：双击最大化由主进程的窗口消息处理（拖拽区不会派发 DOM 双击事件） */}
      <div className="titlebar-drag" />

      {/* 展示端导航：居中的两段式胶囊，找片看 = 视频列表页 */}
      <nav className="titlebar-nav" aria-label="展示端导航" ref={navRef}>
        {/* 激活态的滑动胶囊：切换 tab 时在三个入口之间流动 */}
        <span
          className={`titlebar-nav-pill${pillLive ? ' is-live' : ''}`}
          ref={pillRef}
          aria-hidden="true"
        />
        <button
          ref={homeRef}
          type="button"
          className={`titlebar-nav-btn${view === 'home' ? ' is-active' : ''}`}
          aria-current={view === 'home' ? 'page' : undefined}
          onClick={() => onNavigate('home')}
        >
          <FireOutlined className="titlebar-nav-icon" />
          推荐
        </button>
        {/* 长得像输入框的搜索按钮：点开搜索页，真正的搜索框在页面里 */}
        <button
          ref={searchRef}
          type="button"
          className={`titlebar-search${view === 'search' ? ' is-active' : ''}`}
          aria-current={view === 'search' ? 'page' : undefined}
          title="搜索视频"
          onClick={() => onNavigate('search')}
        >
          <span className="titlebar-search-text">搜索视频</span>
          <SearchOutlined />
        </button>
        <button
          ref={browseRef}
          type="button"
          className={`titlebar-nav-btn${view === 'browse' ? ' is-active' : ''}`}
          aria-current={view === 'browse' ? 'page' : undefined}
          onClick={() => onNavigate('browse')}
        >
          <CompassOutlined className="titlebar-nav-icon" />
          找片看
        </button>
      </nav>

      <div className="titlebar-actions">
        <Dropdown
          trigger={['click']}
          placement="bottomRight"
          classNames={{ root: 'titlebar-menu' }}
          menu={{ items: menuItems, onClick: handleMenuClick }}
        >
          <button
            type="button"
            className={`titlebar-more${MENU_VIEWS.has(view) ? ' is-active' : ''}`}
            title="更多功能"
            aria-label="更多功能"
            aria-haspopup="menu"
            data-testid="titlebar-more"
          >
            <MoreOutlined />
          </button>
        </Dropdown>

        {!IS_MAC && (
          <>
            <span className="titlebar-divider" aria-hidden />
            <button
              type="button"
              className="window-btn"
              onClick={() => void minimize()}
              title="最小化"
              aria-label="最小化"
            >
              <MinusOutlined />
            </button>
            <button
              type="button"
              className="window-btn"
              onClick={() => void maximize()}
              title={maximized ? '向下还原' : '最大化'}
              aria-label={maximized ? '向下还原' : '最大化'}
            >
              {maximized ? <CompressOutlined /> : <BorderOutlined />}
            </button>
            <button
              type="button"
              className="window-btn window-btn--close"
              onClick={() => void close()}
              title="关闭"
              aria-label="关闭"
            >
              <CloseOutlined />
            </button>
          </>
        )}
      </div>
    </header>
  )
}

export default TitleBar
