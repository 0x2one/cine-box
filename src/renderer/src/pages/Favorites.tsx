import { useCallback, useEffect, useState } from 'react'
import { ArrowLeftOutlined, HeartOutlined, PlayCircleOutlined } from '@ant-design/icons'
import { Button, Spin } from 'antd'
import VideoCard from '../components/VideoCard'
import '../assets/browse.css'
import '../assets/favorites.css'

/** 连播一次最多带 50 部：再多队列面板也不好用 */
const QUEUE_LIMIT = 50

/**
 * 收藏页（A-06）：按收藏时间倒序，卡片复用 `VideoCard`，
 * 右上角心形取消收藏后立刻从列表移除；缓存被清 / 视频已删的收藏显示占位（仍可移除）。
 *
 * 标题栏的「收藏」入口进来，返回走设置页同款左上角按钮。
 */
function Favorites({ onBack }: { onBack: () => void }): React.JSX.Element {
  const [items, setItems] = useState<FavoriteEntry[] | null>(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await window.api.favorites.list()
      if (!result.ok) {
        setFailed(true)
        return
      }
      setFailed(false)
      setItems(result.items)
    } catch {
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    // setState 在 await 之后；规则按调用点误报，这里显式关闭
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])

  // 从播放窗回来（窗口重新聚焦）时刷新：更新角标可能已经被打开播放清掉、进度也变了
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

  const remove = (videoKey: string): void => {
    setItems((previous) => (previous ?? []).filter((item) => item.videoKey !== videoKey))
    void window.api.favorites.remove(videoKey)
  }

  const open = (entry: FavoriteEntry): void => {
    const item = entry.item
    if (!item) return
    // 「继续观看」直接接着上次的位置；没有进度就从头播
    void window.api.watch
      .latest(item.id)
      .then((latest) => {
        if (latest.ok && latest.item) {
          const row = latest.item
          return window.api.player.open({
            videoId: item.id,
            title: item.name,
            sourceId: row.sourceId,
            lineIndex: row.lineIndex,
            episodeIndex: row.episodeIndex,
            startTime: row.position
          })
        }
        return window.api.player.open({ videoId: item.id, title: item.name })
      })
      .catch(() => {
        void window.api.player.open({ videoId: item.id, title: item.name })
      })
  }

  /** 连播：把可用收藏按当前顺序带成一个队列，从第一部开始 */
  const playAll = (): void => {
    const playable = (items ?? [])
      .filter((entry) => entry.available && entry.item)
      .slice(0, QUEUE_LIMIT)
    if (playable.length === 0) return
    const queue: PlayerQueueItem[] = playable.map((entry) => ({
      videoId: entry.item?.id ?? entry.videoId,
      title: entry.item?.name || entry.name
    }))
    void window.api.player.open({
      videoId: queue[0].videoId,
      title: queue[0].title,
      queue,
      queueIndex: 0
    })
  }

  const playableCount = (items ?? []).filter((entry) => entry.available).length
  const loading = items === null

  return (
    <div className="page-inner page-inner--rail favorites-page">
      <div className="favorites-head">
        <button type="button" className="settings-back" onClick={onBack}>
          <ArrowLeftOutlined />
          <span>返回</span>
        </button>
        <div className="favorites-title-row">
          <h1 className="favorites-title">
            <HeartOutlined />
            收藏
          </h1>
          {items && items.length > 0 && (
            <span className="favorites-count">共 {items.length} 部</span>
          )}
          {playableCount > 1 && (
            <Button
              type="primary"
              size="small"
              icon={<PlayCircleOutlined />}
              className="favorites-playall"
              onClick={playAll}
            >
              连播全部
            </Button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="favorites-state">
          <Spin />
        </div>
      ) : failed ? (
        <div className="favorites-state">
          <p className="favorites-state-title">收藏读取失败</p>
          <Button onClick={() => void load()}>重新加载</Button>
        </div>
      ) : (items?.length ?? 0) === 0 ? (
        <div className="favorites-state">
          <p className="favorites-state-title">还没有收藏</p>
          <p className="favorites-state-desc">
            在推荐 / 找片看的卡片右上角点心形，或在播放页收藏这部剧
          </p>
        </div>
      ) : (
        <div className="browse-grid favorites-grid">
          {items?.map((entry) => {
            const item = entry.item
            if (!item) {
              return (
                <article key={entry.videoKey} className="favorites-stale" title={entry.name}>
                  <div className="favorites-stale-cover" aria-hidden="true">
                    <span>{entry.name.trim().slice(0, 1) || '映'}</span>
                  </div>
                  <p className="favorites-stale-name">{entry.name}</p>
                  <p className="favorites-stale-hint">视频已失效（缓存被清或来源已删）</p>
                  <button
                    type="button"
                    className="favorites-stale-remove"
                    onClick={() => remove(entry.videoKey)}
                  >
                    移除收藏
                  </button>
                </article>
              )
            }
            const badge = entry.hasUpdate
              ? `更新至 ${entry.episodeCount > 0 ? `${entry.episodeCount} 集` : '新一集'}`
              : item.note || (item.latestTime ? `更新 ${item.latestTime.split(' ')[0]}` : '')
            return (
              <div key={entry.videoKey} className="favorites-card">
                <VideoCard
                  videoId={item.id}
                  title={item.name}
                  pic={item.pic}
                  picCandidates={item.picCandidates}
                  note={badge}
                  intro={item.introExcerpt}
                  actors={item.vodActor}
                  latestTime={entry.hasUpdate ? '' : item.latestTime}
                  favorited
                  onFavoriteChange={(favorited) => {
                    // 卡片自己的心形已经走 favorites:toggle 落库，这里只把卡片移出列表；
                    // 不要在这里再调一次 remove，两次 IPC 的先后顺序会让 `toggle` 把它加回来
                    if (favorited) {
                      void load()
                      return
                    }
                    setItems((previous) =>
                      (previous ?? []).filter((item) => item.videoKey !== entry.videoKey)
                    )
                  }}
                />
                <div className="favorites-card-meta">
                  <span>收藏于 {entry.createdAt.slice(0, 10)}</span>
                  {entry.hasUpdate && <span className="favorites-update-dot">有新集</span>}
                </div>
                <button type="button" className="favorites-watch" onClick={() => open(entry)}>
                  {entry.hasProgress ? '继续观看' : '播放'}
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default Favorites
