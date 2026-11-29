import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Spin } from 'antd'
import { ArrowLeftOutlined, HistoryOutlined } from '@ant-design/icons'
import HomePicture from '../components/HomePicture'
import { episodeText, remainingText } from '../utils/watch'
import { formatDateTime } from '../utils/format'
import { visibleCategoryIds } from '../lib/category-tree'
import '../assets/browse.css'
import '../assets/history.css'

/** 一页 30 部：按视频去重后历史通常只有几十到几百部，翻两下就到底 */
const PAGE = 30

/** 没有自定义裁剪时按 cover 铺满，和首页卡片一致 */
const FULL_CROP: HomeCrop = { x: 0, y: 0, w: 1, h: 1 }

type DayBucket = '今天' | '昨天' | '更早'

const BUCKET_ORDER: DayBucket[] = ['今天', '昨天', '更早']

/** 按「最后观看时间」落到哪一天：今天 / 昨天 / 更早（历史按视频倒序，所以分组是连续的） */
function dayBucket(iso: string): DayBucket {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '更早'
  const startOfDay = (value: Date): number =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / (24 * 60 * 60 * 1000))
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  return '更早'
}

/**
 * 视频类型那一行：分类 · 类型 · 备注 / 更新时间。
 * 和播放页「简介」里标题下面那行同源（在线分类、采集到的类型、备注），
 * 缓存表里没有年份 / 地区，所以这里只用拿得到的三段。
 */
function typeText(entry: WatchRecentEntry): string {
  const update = entry.note.trim() || (entry.latestTime ? `更新 ${entry.latestTime}` : '')
  return [entry.categoryName, entry.vodClass, update]
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join(' · ')
}

/**
 * 历史记录页：标题栏的时钟图标进来，和收藏页同一套骨架（返回 + 粘性标题 + 骨架屏 + 空状态）。
 *
 * 数据来自 `watch:history`：每个视频一条（最近看的那一集，含已经看完的），
 * 按最后观看时间倒序分页，页面上再按「今天 / 昨天 / 更早」分组。
 * 顶部按本地一级分类筛选（全部 / 电影 / 电视剧 …），分类过滤在主进程做，分页与总数都跟着分类走。
 * 点封面 / 片名 / 「继续观看」都接着上次的位置起播，已看完的从这一集开头重看；
 * 「移除」只删这部片的历史，「清空历史」是全部删掉——两者都会连带清掉续播位置和剧集面板的进度标记。
 */
function History({ onBack }: { onBack: () => void }): React.JSX.Element {
  const { message, modal } = App.useApp()
  const [items, setItems] = useState<WatchRecentEntry[] | null>(null)
  const [total, setTotal] = useState(0)
  const [failed, setFailed] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  /** 后面没有更多了：最后一页不满 30 条，或已经攒够 total */
  const [exhausted, setExhausted] = useState(true)
  /** 一级分类 tab：第一项是「全部」（空串） */
  const [categories, setCategories] = useState<{ id: string; name: string }[]>([])
  const [categoryId, setCategoryId] = useState('')
  /** 下一页的数据库 offset：按原始行数累加（隐藏 / 失效的条目被滤掉也不会错位） */
  const offsetRef = useRef(0)
  const loadingRef = useRef(false)

  // 分类 tab 只列展示端可见的一级分类（隐藏分类连同子树不出现）
  useEffect(() => {
    let alive = true
    void window.api.categories
      .list()
      .then((rows) => {
        if (!alive) return
        const visible = visibleCategoryIds(rows)
        setCategories(
          rows
            .filter((row) => !row.parentId && visible.has(row.id))
            .map((row) => ({ id: row.id, name: row.name }))
        )
      })
      .catch(() => {
        // 分类读不到就只留「全部」，不影响历史本身
      })
    return () => {
      alive = false
    }
  }, [])

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await window.api.watch.history({
        limit: PAGE,
        offset: 0,
        categoryId: categoryId || undefined
      })
      if (!result.ok) {
        setFailed(true)
        return
      }
      setFailed(false)
      setItems(result.items)
      setTotal(result.total)
      offsetRef.current = result.items.length
      setExhausted(result.items.length < PAGE || result.items.length >= result.total)
    } catch {
      setFailed(true)
    }
  }, [categoryId])

  useEffect(() => {
    // setState 在 await 之后；规则按调用点误报，这里显式关闭
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])

  // 从播放窗回来（窗口重新聚焦）时刷新：位置、看完状态、最后观看时间都变了
  useEffect(() => {
    const refresh = (): void => {
      if (document.visibilityState === 'hidden') return
      void load()
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [load])

  const selectCategory = (id: string): void => {
    if (id === categoryId) return
    // 换分类等于换一份数据：先回到骨架屏，别让上一页的行留在屏幕上
    setItems(null)
    setTotal(0)
    setExhausted(true)
    offsetRef.current = 0
    setCategoryId(id)
  }

  const loadMore = async (): Promise<void> => {
    if (loadingRef.current) return
    loadingRef.current = true
    setLoadingMore(true)
    try {
      const result = await window.api.watch.history({
        limit: PAGE,
        offset: offsetRef.current,
        categoryId: categoryId || undefined
      })
      if (result.ok) {
        offsetRef.current += result.items.length
        const known = new Set((items ?? []).map((entry) => entry.videoKey))
        setItems((previous) => [
          ...(previous ?? []),
          ...result.items.filter((entry) => !known.has(entry.videoKey))
        ])
        setTotal(result.total)
        setExhausted(result.items.length < PAGE)
      }
    } catch {
      // 加载下一页失败不打断已经显示的内容，用户再点一次就行
    } finally {
      loadingRef.current = false
      setLoadingMore(false)
    }
  }

  const open = (entry: WatchRecentEntry): void => {
    void window.api.player.open({
      videoId: entry.videoId,
      title: entry.name,
      sourceId: entry.sourceId,
      lineIndex: entry.lineIndex,
      episodeIndex: entry.episodeIndex,
      // 已看完的从这一集开头重看；没看完的接着上次停下的位置
      startTime: entry.finished ? 0 : entry.position
    })
  }

  const remove = (entry: WatchRecentEntry): void => {
    setItems((previous) => (previous ?? []).filter((item) => item.videoKey !== entry.videoKey))
    setTotal((previous) => Math.max(0, previous - 1))
    void window.api.watch.clear({ videoKey: entry.videoKey })
  }

  const clearAll = (): void => {
    modal.confirm({
      title: '清空播放历史',
      content: '全部观看记录会被删除，之后不再续播，剧集面板里的进度标记也会一起消失。',
      okText: '清空',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        const result = await window.api.watch.clear({ all: true })
        setItems([])
        setTotal(0)
        setExhausted(true)
        message.success(
          result.removed > 0 ? `已清空 ${result.removed} 条观看记录` : '历史已经是空的'
        )
      }
    })
  }

  /** 已经取到的行按「今天 / 昨天 / 更早」切段；顺序天然是连续的，不用再排 */
  const groups = useMemo(() => {
    const buckets = new Map<DayBucket, WatchRecentEntry[]>()
    for (const entry of items ?? []) {
      const label = dayBucket(entry.updatedAt)
      const list = buckets.get(label)
      if (list) list.push(entry)
      else buckets.set(label, [entry])
    }
    return BUCKET_ORDER.filter((label) => buckets.has(label)).map((label) => ({
      label,
      rows: buckets.get(label) ?? []
    }))
  }, [items])

  const loading = items === null && !failed

  return (
    <div className="page-inner page-inner--rail history-page">
      <div className="history-head">
        {/* 返回单独一行，但只占按钮宽度（列布局默认 stretch 会把它拉满整行） */}
        <button type="button" className="settings-back" onClick={onBack}>
          <ArrowLeftOutlined />
          <span>返回</span>
        </button>
        <div className="history-head-row">
          <h1 className="history-heading">
            <HistoryOutlined />
            历史记录
          </h1>
          {total > 0 && <span className="history-count">共 {total} 部</span>}
          {(items?.length ?? 0) > 0 && (
            <Button danger size="small" className="history-clear" onClick={clearAll}>
              清空历史
            </Button>
          )}
        </div>
        {categories.length > 0 && (
          <nav className="browse-types history-tabs" aria-label="按视频一级分类筛选">
            <button
              type="button"
              className={`browse-chip${categoryId === '' ? ' is-active' : ''}`}
              aria-pressed={categoryId === ''}
              onClick={() => selectCategory('')}
            >
              全部
            </button>
            {categories.map((category) => (
              <button
                key={category.id}
                type="button"
                className={`browse-chip${categoryId === category.id ? ' is-active' : ''}`}
                aria-pressed={categoryId === category.id}
                onClick={() => selectCategory(category.id)}
              >
                {category.name}
              </button>
            ))}
          </nav>
        )}
      </div>

      {loading ? (
        <div className="history-state">
          <Spin />
        </div>
      ) : failed ? (
        <div className="history-state">
          <p className="history-state-title">历史记录读取失败</p>
          <Button onClick={() => void load()}>重新加载</Button>
        </div>
      ) : (items?.length ?? 0) === 0 ? (
        <div className="history-state">
          <p className="history-state-title">
            {categoryId ? '这个分类还没有播放记录' : '还没有播放记录'}
          </p>
          <p className="history-state-desc">
            {categoryId
              ? '换个分类看看，或者先播放这个分类下的视频'
              : '在推荐 / 找片看里点开视频看一段，这里就会按最后观看时间留下记录'}
          </p>
        </div>
      ) : (
        <>
          {groups.map((group) => (
            <section key={group.label} className="history-group">
              <h2 className="history-group-title">{group.label}</h2>
              <div className="history-list">
                {group.rows.map((entry) => {
                  const percent = entry.finished ? 100 : Math.min(100, Math.max(2, entry.percent))
                  return (
                    <article key={entry.videoKey} className="history-row">
                      <div className="history-cover">
                        <HomePicture
                          item={{
                            pic: entry.pic,
                            picCandidates: entry.picCandidates,
                            crop: FULL_CROP,
                            customPic: false,
                            title: entry.name
                          }}
                        />
                        {/* 透明按钮铺满封面：整张图都能点开续播，键盘也能聚焦 */}
                        <button
                          type="button"
                          className="history-cover-open"
                          title={
                            entry.finished ? `重看《${entry.name}》` : `继续播放《${entry.name}》`
                          }
                          aria-label={
                            entry.finished ? `重看 ${entry.name}` : `继续播放 ${entry.name}`
                          }
                          onClick={() => open(entry)}
                        />
                      </div>

                      <div className="history-main">
                        <button
                          type="button"
                          className="history-name"
                          title={entry.name}
                          onClick={() => open(entry)}
                        >
                          {entry.name}
                        </button>

                        <p className="history-kind" title={typeText(entry)}>
                          {typeText(entry)}
                        </p>

                        <p className="history-meta">
                          <span className="history-episode" title={episodeText(entry)}>
                            {episodeText(entry)}
                          </span>
                          <span className="history-dot" aria-hidden="true" />
                          <span className={entry.finished ? 'history-finished' : undefined}>
                            {entry.finished
                              ? '已看完'
                              : remainingText(entry.position, entry.duration)}
                          </span>
                          <span className="history-dot" aria-hidden="true" />
                          <span className="history-time">{formatDateTime(entry.updatedAt)}</span>
                        </p>

                        {entry.intro && (
                          <p className="history-intro" title={entry.intro}>
                            {entry.intro}
                          </p>
                        )}

                        <div className="history-progress" aria-hidden="true">
                          <i style={{ width: `${percent}%` }} />
                        </div>
                      </div>

                      <div className="history-actions">
                        <button
                          type="button"
                          className="history-play"
                          title={
                            entry.finished ? `重看《${entry.name}》` : `继续播放《${entry.name}》`
                          }
                          aria-label={
                            entry.finished ? `重看《${entry.name}》` : `继续播放《${entry.name}》`
                          }
                          onClick={() => open(entry)}
                        >
                          {entry.finished ? '重看' : '继续观看'}
                        </button>
                        <button
                          type="button"
                          className="history-remove"
                          title={`从历史里移除《${entry.name}》`}
                          aria-label={`从历史里移除《${entry.name}》`}
                          onClick={() => remove(entry)}
                        >
                          移除
                        </button>
                      </div>
                    </article>
                  )
                })}
              </div>
            </section>
          ))}

          {!exhausted && (
            <div className="history-more">
              <Button loading={loadingMore} onClick={() => void loadMore()}>
                加载更多
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

export default History
