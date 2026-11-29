import { useState } from 'react'
import { HeartFilled, HeartOutlined } from '@ant-design/icons'
import HomePicture from './HomePicture'
import '../assets/home.css'

/** 没有自定义裁剪时按 cover 铺满，和首页条目一致 */
const FULL_CROP: HomeCrop = { x: 0, y: 0, w: 1, h: 1 }

interface VideoCardProps {
  title: string
  pic: string
  /** 当前封面加载失败时依次尝试的其它来源封面 */
  picCandidates?: string[]
  note: string
  intro: string
  actors: string
  latestTime: string
  crop?: HomeCrop
  /** 是否使用自定义图片（决定要不要按 crop 裁剪） */
  customPic?: boolean
  /** 首页轨道复制第二份时用：屏幕阅读器忽略重复卡片 */
  ariaHidden?: boolean
  /** 有 id 时封面和片名都能点开独立播放窗口 */
  videoId?: number
  /** 已收藏：卡片右上角显示实心 / 空心心形 */
  favorited?: boolean
  /** 收藏状态变化：收藏页用它把取消收藏的卡片立刻移出列表 */
  onFavoriteChange?: (favorited: boolean) => void
}

/**
 * 展示端的视频卡片：首页轨道与视频列表页共用这一份结构，
 * 封面、更新角标、片名与简介的排版因此在两处完全一致。
 * 点封面或片名直接打开独立播放窗口，卡片不跳详情页。
 */
function VideoCard({
  title,
  pic,
  picCandidates,
  note,
  intro,
  actors,
  latestTime,
  crop,
  customPic = false,
  ariaHidden,
  videoId,
  favorited = false,
  onFavoriteChange
}: VideoCardProps): React.JSX.Element {
  const openable = videoId !== undefined
  /**
   * 心形的本地翻转值：null 表示「跟 props 走」。
   * 不用 effect 同步 props（会在 effect 里同步 setState），改由渲染时取合并值。
   */
  const [localFav, setLocalFav] = useState<boolean | null>(null)
  const fav = localFav ?? favorited

  const toggleFavorite = (): void => {
    if (videoId === undefined) return
    // 先按乐观值翻转，失败再翻回来：心形这种轻操作不该等一次 IPC
    const next = !fav
    setLocalFav(next)
    onFavoriteChange?.(next)
    void window.api.favorites
      .toggle({ videoId })
      .then((result) => {
        if (!result.ok) {
          setLocalFav(!next)
          onFavoriteChange?.(!next)
          return
        }
        setLocalFav(result.favorited)
        onFavoriteChange?.(result.favorited)
      })
      .catch(() => {
        setLocalFav(!next)
        onFavoriteChange?.(!next)
      })
  }

  const open = (): void => {
    if (videoId === undefined) return
    void window.api.player.open({ videoId, title })
  }

  return (
    <article
      className={`home-item${openable ? ' is-openable' : ''}`}
      title={title}
      aria-hidden={ariaHidden || undefined}
    >
      <div className="home-item-poster">
        <HomePicture item={{ pic, picCandidates, crop: crop ?? FULL_CROP, customPic, title }} />
        {/* 更新进度压在封面右下角，卡片下方只留片名和简介 */}
        {(note || latestTime) && (
          <span className="home-item-badge">{note || `更新 ${latestTime}`}</span>
        )}
        {/* 右上角收藏：空心 / 实心，悬停出现，键盘也能聚焦 */}
        {openable && (
          <button
            type="button"
            className={`home-item-fav${fav ? ' is-on' : ''}`}
            title={fav ? `取消收藏《${title}》` : `收藏《${title}》`}
            aria-label={fav ? `取消收藏 ${title}` : `收藏 ${title}`}
            aria-pressed={fav}
            onClick={toggleFavorite}
          >
            {fav ? <HeartFilled /> : <HeartOutlined />}
          </button>
        )}
        {/* 透明按钮铺满封面：整张图都能点，键盘也能聚焦，且不用把 <div> 塞进 <button> */}
        {openable && (
          <button
            type="button"
            className="home-item-open"
            title={`播放《${title}》`}
            aria-label={`播放 ${title}`}
            onClick={open}
          />
        )}
      </div>
      {openable ? (
        <button
          type="button"
          className="home-item-title home-item-title-btn"
          title={title}
          onClick={open}
        >
          {title}
        </button>
      ) : (
        <p className="home-item-title" title={title}>
          {title}
        </p>
      )}
      <p className="home-item-sub">{intro || (actors ? `主演 ${actors}` : '')}</p>
    </article>
  )
}

export default VideoCard
