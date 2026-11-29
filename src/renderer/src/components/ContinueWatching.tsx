import { useCallback, useEffect, useRef, useState } from 'react'
import { CloseOutlined } from '@ant-design/icons'
import ArrowIcon from './ArrowIcon'
import HomePicture from './HomePicture'
import { episodeText, remainingText } from '../utils/watch'
import '../assets/home.css'

/** 继续观看最多铺 20 部：再往后翻也没意义，找片看看就行（按视频去重后仍然是 20 部） */
const LIMIT = 20

/** 没有自定义裁剪时按 cover 铺满，和 VideoCard 一致 */
const FULL_CROP: HomeCrop = { x: 0, y: 0, w: 1, h: 1 }

/** 卡片宽度 + 轨道 gap，见 home.css 的 `.continue-rail`；翻页箭头按这个步长走 3 张 */
const CARD_STEP = 168 + 14

/**
 * 首页「继续观看」轨道（A-04）。
 *
 * 数据来自 `watch:recent`，不写进 `home.json`：避免污染推荐配置、备份与 feed 缓存。
 * 空数据 / 全部看完 / 缓存不可用时整块不渲染；点击卡片带 `startTime` 起播（不受
 * 「打开视频时自动续播」开关影响，这个入口永远是续播）。
 * 这里只铺最近 20 部，更早的记录在「历史记录」页：头部右侧的「更多」直接过去。
 */
function ContinueWatching({
  active,
  onItemsChange,
  onOpenHistory
}: {
  active: boolean
  /** 有无可显示条目：推荐页据此决定要不要显示「还没有内容」的空状态 */
  onItemsChange?: (has: boolean) => void
  /** 打开历史记录页 */
  onOpenHistory?: () => void
}): React.JSX.Element | null {
  const [items, setItems] = useState<WatchRecentEntry[] | null>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ left: false, right: false })
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{ id: number; x: number; scroll: number; moved: boolean } | null>(null)
  const dragEndAt = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await window.api.watch.recent({ limit: LIMIT })
      const next = result.ok ? result.items : []
      setItems(next)
      onItemsChange?.(next.length > 0)
    } catch {
      setItems((previous) => previous ?? [])
    }
  }, [onItemsChange])

  useEffect(() => {
    // setState 在 await 之后；规则按调用点误报，这里显式关闭
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])

  // 切回推荐页、播放窗关掉（窗口重新聚焦）时刷新：进度 / 看完状态都可能变了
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

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (active) void load()
  }, [active, load])

  /** 两个翻页箭头按「还有没有得划」置灰：轨道本身不循环，20 部划到头就停 */
  const update = useCallback((): void => {
    const rail = railRef.current
    if (!rail) return
    const max = rail.scrollWidth - rail.clientWidth
    setEdges({
      left: rail.scrollLeft > 1,
      right: max > 1 && rail.scrollLeft < max - 1
    })
  }, [])

  useEffect(() => {
    update()
    const rail = railRef.current
    if (!rail) return
    // 窗口变宽 / 载入完成后一张卡都没滚出去时，箭头要保持置灰
    const observer = new ResizeObserver(update)
    observer.observe(rail)
    return () => observer.disconnect()
  }, [update, items?.length])

  const step = (direction: number): void => {
    railRef.current?.scrollBy({ left: direction * 3 * CARD_STEP, behavior: 'smooth' })
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    const rail = railRef.current
    if (!rail || event.button !== 0) return
    // 先不捕获指针：捕获会把松手后的 click 挪到轨道上，卡片就点不开了
    dragRef.current = {
      id: event.pointerId,
      x: event.clientX,
      scroll: rail.scrollLeft,
      moved: false
    }
    setDragging(true)
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const state = dragRef.current
    const rail = railRef.current
    if (!state || !rail || state.id !== event.pointerId) return
    const dx = event.clientX - state.x
    // 确认是在拖动才捕获，之后拖出轨道也能跟手
    if (Math.abs(dx) > 6) {
      state.moved = true
      if (!rail.hasPointerCapture(event.pointerId)) rail.setPointerCapture(event.pointerId)
    }
    // 直接写 scrollLeft（不是 scrollBy），这样拖到一半停住不会继续滑
    rail.scrollLeft = state.scroll - dx
  }

  const endDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    const state = dragRef.current
    if (!state || state.id !== event.pointerId) return
    dragRef.current = null
    if (state.moved) dragEndAt.current = performance.now()
    setDragging(false)
    const rail = railRef.current
    if (rail?.hasPointerCapture(event.pointerId)) rail.releasePointerCapture(event.pointerId)
  }

  const remove = (item: WatchRecentEntry): void => {
    const next = (items ?? []).filter((entry) => entry.videoKey !== item.videoKey)
    setItems(next)
    onItemsChange?.(next.length > 0)
    void window.api.watch.clear({ videoKey: item.videoKey })
  }

  const open = (item: WatchRecentEntry): void => {
    void window.api.player.open({
      videoId: item.videoId,
      title: item.name,
      sourceId: item.sourceId,
      lineIndex: item.lineIndex,
      episodeIndex: item.episodeIndex,
      startTime: item.position
    })
  }

  if (!items || items.length === 0) return null

  return (
    <section className="home-section continue-section" aria-label="继续观看">
      <div className="home-section-head">
        <h2 className="home-section-title">
          <span className="continue-title">继续观看</span>
        </h2>
        <div className="home-section-tools">
          {onOpenHistory && (
            <button
              type="button"
              className="home-section-more"
              title="打开历史记录，查看全部观看记录"
              onClick={onOpenHistory}
            >
              更多
            </button>
          )}
          <button
            type="button"
            className="home-rail-btn"
            aria-label="向前"
            disabled={!edges.left}
            onClick={() => step(-1)}
          >
            <ArrowIcon dir="left" box={26} size={14} />
          </button>
          <button
            type="button"
            className="home-rail-btn"
            aria-label="向后"
            disabled={!edges.right}
            onClick={() => step(1)}
          >
            <ArrowIcon dir="right" box={26} size={14} />
          </button>
        </div>
      </div>

      <div
        className={`continue-rail${dragging ? ' is-dragging' : ''}`}
        ref={railRef}
        onScroll={update}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        // 拖动结束后浏览器补的那一下 click 不再当成「继续播放」
        onClickCapture={(event) => {
          if (performance.now() - dragEndAt.current > 200) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onDragStart={(event) => event.preventDefault()}
      >
        {items.map((item) => (
          <article key={item.videoKey} className="continue-card" title={item.name}>
            <div className="continue-poster">
              <HomePicture
                item={{
                  pic: item.pic,
                  picCandidates: item.picCandidates,
                  crop: FULL_CROP,
                  customPic: false,
                  title: item.name
                }}
              />
              <button
                type="button"
                className="continue-open"
                title={`继续播放《${item.name}》`}
                aria-label={`继续播放 ${item.name}`}
                onClick={() => open(item)}
              />
              {/* 进度信息压在封面下沿：左边集名、右边剩余时长，进度条再往下贴边 */}
              <span className="continue-osd">
                <span className="continue-episode">{episodeText(item)}</span>
                <span className="continue-left">{remainingText(item.position, item.duration)}</span>
              </span>
              <span className="continue-progress" aria-hidden="true">
                <i style={{ width: `${Math.min(99, Math.max(2, item.percent))}%` }} />
              </span>
              <button
                type="button"
                className="continue-remove"
                title="从继续观看移除"
                aria-label={`从继续观看移除《${item.name}》`}
                onClick={() => remove(item)}
              >
                <CloseOutlined />
              </button>
            </div>
            <button
              type="button"
              className="continue-name"
              title={item.name}
              onClick={() => open(item)}
            >
              {item.name}
            </button>
          </article>
        ))}
      </div>
    </section>
  )
}

export default ContinueWatching
