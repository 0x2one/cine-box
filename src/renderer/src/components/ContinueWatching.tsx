import { useCallback, useEffect, useState } from 'react'
import { CloseOutlined } from '@ant-design/icons'
import HomePicture from './HomePicture'
import { episodeText, remainingText } from '../utils/watch'
import '../assets/home.css'

/** 继续观看最多铺 20 部：再往后翻也没意义，找片看看就行（按视频去重后仍然是 20 部） */
const LIMIT = 20

/** 没有自定义裁剪时按 cover 铺满，和 VideoCard 一致 */
const FULL_CROP: HomeCrop = { x: 0, y: 0, w: 1, h: 1 }

/**
 * 首页「继续观看」轨道（A-04）。
 *
 * 数据来自 `watch:recent`，不写进 `home.json`：避免污染推荐配置、备份与 feed 缓存。
 * 空数据 / 全部看完 / 缓存不可用时整块不渲染；点击卡片带 `startTime` 起播（不受
 * 「打开视频时自动续播」开关影响，这个入口永远是续播）。
 * 这里只铺最近 20 部，更早的记录在「历史记录」页（标题栏的时钟图标）。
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
          <span className="continue-hint">从上次停下的位置接着看</span>
          {onOpenHistory && (
            <button type="button" className="home-section-more" onClick={onOpenHistory}>
              全部历史
            </button>
          )}
        </div>
      </div>

      <div className="continue-rail">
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
            <p className="continue-meta">
              <span className="continue-episode">{episodeText(item)}</span>
              <span className="continue-dot" aria-hidden="true">
                ·
              </span>
              <span>{remainingText(item.position, item.duration)}</span>
            </p>
          </article>
        ))}
      </div>
    </section>
  )
}

export default ContinueWatching
