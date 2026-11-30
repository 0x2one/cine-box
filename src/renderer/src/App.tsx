import { useEffect, useRef, useState, type ReactNode } from 'react'
import TitleBar from './components/TitleBar'
import BrowseView from './pages/Browse'
import Favorites from './pages/Favorites'
import HistoryPage from './pages/History'
import HomeView from './pages/Home'
import SearchView from './pages/Search'
import Settings from './pages/Settings'
import Console from './pages/Console'
import Downloads from './pages/Downloads'
import AboutPage from './pages/About'
import type { AppView } from './types'

/** 展示端的三个常驻页面：tab 之间切换只改显隐，不重建 */
type DisplayView = 'home' | 'browse' | 'search'

/** 展示端页面：控制台 / 设置的返回回到最近停留的这一个 */
function isDisplayView(view: AppView): view is DisplayView {
  return view === 'home' || view === 'browse' || view === 'search'
}

/** 展示端页面全部卸载时的记录（进控制台 / 设置 / 下载中心 / 关于） */
const NO_DISPLAY: Record<DisplayView, boolean> = { home: false, browse: false, search: false }

/** 标题栏 / 系统通知里可以跳转的一级页面 */
const APP_VIEWS: AppView[] = [
  'home',
  'browse',
  'search',
  'favorites',
  'history',
  'downloads',
  'console',
  'settings',
  'about'
]

function isAppView(value: string): value is AppView {
  return (APP_VIEWS as string[]).includes(value)
}

/**
 * 常驻页面的外壳：非活动页只是「看不见」，不销毁。
 *
 * 这里用 `visibility: hidden` 而不是 `display: none`：后者会把滚动容器从布局里摘掉，
 * `scrollTop` 归零、`clientHeight / scrollHeight` 变 0，隐藏页里的滚动加载还会误判成
 * 「已经到底」而一路预取下去。visibility 保留完整布局，滚动位置、吸顶状态、
 * ResizeObserver 的量测都还在，所以切回来就是离开时的样子。
 *
 * `inert` 让隐藏页不能 Tab / 点击到，也不会被读屏软件念出来（visibility 本身也不进无障碍树）；
 * 切走时再主动 blur 一次，免得焦点还停在隐藏页的搜索框里、输入跑到看不见的地方去。
 */
function DisplayPage({
  active,
  children
}: {
  active: boolean
  children: ReactNode
}): React.JSX.Element {
  const pageRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (active) return
    const page = pageRef.current
    const focused = document.activeElement
    if (page && focused instanceof HTMLElement && page.contains(focused)) focused.blur()
  }, [active])

  return (
    <div ref={pageRef} className={`page page-keep${active ? ' is-active' : ''}`} inert={!active}>
      {children}
    </div>
  )
}

function App({ startView = 'home' }: { startView?: AppStartView }): React.JSX.Element {
  const [view, setView] = useState<AppView>(startView)
  /** 已经打开过的展示端页面：第一次进入时才挂载，之后一直留着（切 tab 不重建） */
  const [mounted, setMounted] = useState<Record<DisplayView, boolean>>(() => ({
    ...NO_DISPLAY,
    [startView === 'search' ? 'search' : 'home']: true
  }))
  /** 从首页 / 搜索页点分类进列表页时要默认选中的一级分类 */
  const [browseCategoryId, setBrowseCategoryId] = useState<string | null>(null)
  /** 每次「显式导航」进列表页都换一个 key：落到新分类、列表回到第一页（tab 切换不会走这里） */
  const [browseEntry, setBrowseEntry] = useState(0)
  /** 搜索页当前提交的关键词：重进搜索页时用它接着显示上次的结果 */
  const [searchKeyword, setSearchKeyword] = useState('')
  /** 去控制台 / 设置之前停留在哪个展示端页面，返回时用它（而不是固定回推荐页） */
  const lastDisplayRef = useRef<DisplayView>(isDisplayView(startView) ? startView : 'home')
  /**
   * 找片看当前选中的分类。放在 ref 里而不是 state：用户在列表页切分类时
   * 不需要重新挂载整页，只有页面被卸载过（进控制台 / 设置）再回来时才用它当初始值。
   */
  const browsePickRef = useRef<string | null>(null)

  const mountDisplay = (target: DisplayView): void => {
    setMounted((previous) => (previous[target] ? previous : { ...previous, [target]: true }))
  }

  /** 显式导航到列表页（首页轨道的分类 / 搜索页的分类入口）：重挂载并落到指定分类 */
  const openBrowse = (categoryId: string | null): void => {
    lastDisplayRef.current = 'browse'
    browsePickRef.current = categoryId
    setBrowseCategoryId(categoryId)
    setBrowseEntry((entry) => entry + 1)
    mountDisplay('browse')
    setView('browse')
  }

  /**
   * 标题栏导航。
   *
   * 推荐 / 找片看 / 搜索视频是三个常驻 tab：切过去只是把对应页面显示出来，
   * 列表、搜索词、滚动位置、海报翻到第几张都留着，不重新初始化。
   * 控制台 / 设置 / 下载中心 / 关于会改数据，进这些页面时把展示端页面卸载掉，
   * 返回（backToDisplay）时再按上次的分类与搜索词重建，拿到的就是新数据。
   */
  const navigate = (next: AppView): void => {
    if (!isDisplayView(next)) {
      setMounted(NO_DISPLAY)
      setView(next)
      return
    }
    lastDisplayRef.current = next
    if (next === 'browse' && !mounted.browse) {
      // 第一次进找片看（含从控制台回来后的第一次）：恢复到上次停留的分类
      setBrowseCategoryId(browsePickRef.current)
    }
    mountDisplay(next)
    setView(next)
  }

  /** 控制台 / 设置的返回：回到进来之前的展示端页面，并恢复列表页的分类与搜索词 */
  const backToDisplay = (): void => {
    const target = lastDisplayRef.current
    if (target === 'browse') setBrowseCategoryId(browsePickRef.current)
    mountDisplay(target)
    setView(target)
  }

  /** 系统通知点击后主进程推来 route：切到对应页面（渲染层只认一级页面列表） */
  const navigateRef = useRef(navigate)
  useEffect(() => {
    navigateRef.current = navigate
  })
  useEffect(() => {
    return window.api.app.onNavigate((route) => {
      if (isAppView(route)) navigateRef.current(route)
    })
  }, [])

  return (
    <div className="app-shell" data-testid="app-root">
      <TitleBar view={view} onNavigate={navigate} />
      <main className="app-body">
        {isDisplayView(view) ? (
          <>
            {mounted.home && (
              <DisplayPage active={view === 'home'}>
                <HomeView
                  active={view === 'home'}
                  onOpenConsole={() => navigate('console')}
                  onOpenBrowse={openBrowse}
                  onOpenHistory={() => navigate('history')}
                />
              </DisplayPage>
            )}
            {mounted.browse && (
              <DisplayPage active={view === 'browse'}>
                <BrowseView
                  key={browseEntry}
                  initialCategoryId={browseCategoryId}
                  onCategoryChange={(categoryId) => {
                    browsePickRef.current = categoryId
                  }}
                />
              </DisplayPage>
            )}
            {mounted.search && (
              <DisplayPage active={view === 'search'}>
                <SearchView
                  active={view === 'search'}
                  initialKeyword={searchKeyword}
                  onKeywordChange={setSearchKeyword}
                  onOpenBrowse={openBrowse}
                />
              </DisplayPage>
            )}
          </>
        ) : (
          // key 保证在控制台 / 设置 / 下载中心之间切换时重放一次轻微的淡入
          <div className="page" key={view}>
            {view === 'console' && <Console onBack={backToDisplay} />}
            {view === 'favorites' && <Favorites onBack={backToDisplay} />}
            {view === 'history' && <HistoryPage onBack={backToDisplay} />}
            {view === 'downloads' && <Downloads onBack={backToDisplay} />}
            {view === 'settings' && <Settings onBack={backToDisplay} />}
            {view === 'about' && <AboutPage onBack={backToDisplay} />}
          </div>
        )}
      </main>
    </div>
  )
}

export default App
