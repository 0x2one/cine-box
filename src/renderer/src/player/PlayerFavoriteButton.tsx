import { useCallback, useEffect, useState } from 'react'
import { HeartFilled, HeartOutlined } from '@ant-design/icons'

/**
 * 播放窗标题栏的收藏按钮（A-06 的播放页入口）。
 *
 * 收藏按片名合并键 `name_key` 存，渲染层只拿得到 `videoId`，所以初始状态走
 * `favorites:get`（主进程用 `getVideoIdentity` 换成 name_key 再查），点了直接调
 * `favorites:toggle`——它顺手让推荐页那份 feed 失效，主窗口的卡片心形不会留着旧状态。
 *
 * 播放窗和主窗口是两个渲染进程：这边点了收藏，主窗口的推荐 / 收藏页要等它自己重新
 * 聚焦 / 拉数据才会更新，所以这里也监听 focus，在主窗口里改完收藏再回到播放窗时重新读一次。
 */
function PlayerFavoriteButton({ videoId }: { videoId: number }): React.JSX.Element {
  /** null = 还没读到（按未收藏画，读回来再修正） */
  const [favorited, setFavorited] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await window.api.favorites.get(videoId)
      setFavorited(result.ok ? result.favorited : null)
    } catch {
      setFavorited(null)
    }
  }, [videoId])

  useEffect(() => {
    // setState 在 await 之后；规则按调用点误报，这里显式关闭
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])

  // 在主窗口里收藏 / 取消同一部片之后切回播放窗，心形要跟着变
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

  const toggle = (): void => {
    if (busy) return
    setBusy(true)
    void window.api.favorites
      .toggle({ videoId })
      .then((result) => {
        if (result.ok) setFavorited(result.favorited)
      })
      .catch(() => undefined)
      .finally(() => setBusy(false))
  }

  const on = favorited === true
  return (
    <button
      type="button"
      className={`player-fav-btn${on ? ' is-on' : ''}`}
      onClick={toggle}
      disabled={busy}
      title={on ? '取消收藏这部视频' : '收藏这部视频'}
      aria-label={on ? '取消收藏' : '收藏'}
      aria-pressed={on}
    >
      {on ? <HeartFilled /> : <HeartOutlined />}
    </button>
  )
}

export default PlayerFavoriteButton
