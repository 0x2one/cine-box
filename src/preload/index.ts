import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { IpcInputs, IpcOutputs } from '../shared/ipc'

/** 迁移通道统一入口：入参是一个已校验对象，返回类型与主进程的 IpcOutputs 对齐 */
function invoke<K extends keyof IpcInputs>(
  channel: K,
  input: IpcInputs[K]
): Promise<IpcOutputs[K]> {
  return ipcRenderer.invoke(channel, input) as Promise<IpcOutputs[K]>
}

/** 主进程通过 additionalArguments 传入的启动页面，同步读取，首帧就能渲染正确的页面 */
function readStartView(): AppStartView {
  return process.argv.includes('--cinebox-start-view=search') ? 'search' : 'home'
}

// 暴露给渲染进程的自定义 API
const api = {
  app: {
    info: (): Promise<AppInfo> => ipcRenderer.invoke('app:info'),
    startView: (): AppStartView => readStartView(),
    /** 点击系统通知后主进程推来的页面（下载中心 / 收藏 / 控制台） */
    onNavigate: (callback: (route: string) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, route: string): void => callback(route)
      ipcRenderer.on('app:navigate', handler)
      return () => {
        ipcRenderer.removeListener('app:navigate', handler)
      }
    }
  },
  player: {
    /** 打开独立播放窗：已打开时把新的一集推过去，不另开窗口 */
    open: (input: PlayerOpenInput): Promise<PlayerOpenResult> => invoke('player:open', input),
    /** 播放页挂载时取当前载荷（窗口是复用的，可能已经切到别的集） */
    payload: (): Promise<PlayerPayload | null> => ipcRenderer.invoke('player:payload'),
    onLoad: (callback: (payload: PlayerPayload) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: PlayerPayload): void =>
        callback(payload)
      ipcRenderer.on('player:load', handler)
      return () => {
        ipcRenderer.removeListener('player:load', handler)
      }
    },
    /** 截图（C-04）：PNG data URL 交给主进程落盘，返回真实路径 */
    saveScreenshot: (input: ScreenshotSaveInput): Promise<ScreenshotSaveResult> =>
      ipcRenderer.invoke('player:saveScreenshot', input),
    /** 打开「截图」目录（没有就先建） */
    openScreenshotFolder: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('player:openScreenshotFolder'),
    /**
     * E-06：把远程 m3u8 换成本机代理入口。只有播放窗 / 画中画窗调得动
     * （main 按 event.sender 鉴权），失败时渲染层回退原始地址。
     */
    streamUrl: (url: string): Promise<PlayerStreamUrlResult> =>
      ipcRenderer.invoke('player:streamUrl', { url })
  },
  /** 观看进度（A-01 / A-02）：播放页上报、首页「继续观看」、剧集面板标记 */
  watch: {
    /** 常规上报（invoke，带返回值）；关窗最后一下用 report（send，不等返回） */
    progress: (input: WatchProgressInput): Promise<WatchSaveResult> =>
      invoke('watch:progress', input),
    report: (input: WatchProgressInput): void => ipcRenderer.send('watch:progress', input),
    /** 最近在看（未看完）的，每个视频只留最后一集 */
    recent: (options?: { limit?: number }): Promise<WatchRecentResult> =>
      ipcRenderer.invoke('watch:recent', options),
    /** 播放历史：每个视频最近一集（含已看完），按视频分页；categoryId 传本地一级分类 */
    history: (options?: {
      limit?: number
      offset?: number
      categoryId?: string
    }): Promise<WatchHistoryResult> => ipcRenderer.invoke('watch:history', options),
    /** 某个视频所有集的进度：剧集面板画进度条 */
    forVideo: (videoId: number): Promise<WatchForVideoResult> =>
      ipcRenderer.invoke('watch:forVideo', videoId),
    /** 最近一条未看完的进度（自动续播 / 继续播放按钮） */
    latest: (videoId: number): Promise<WatchLatestResult> =>
      ipcRenderer.invoke('watch:latest', videoId),
    /** 清除单个视频 / 全部进度 */
    clear: (input: WatchClearInput): Promise<{ ok: boolean; removed: number }> =>
      ipcRenderer.invoke('watch:clear', input)
  },
  /** 收藏（A-06）与追剧更新（A-07） */
  favorites: {
    list: (): Promise<FavoriteListResult> => ipcRenderer.invoke('favorites:list'),
    /** 一次取全部收藏 key：列表页给卡片打标 */
    keys: (): Promise<{ ok: boolean; keys: string[] }> => ipcRenderer.invoke('favorites:keys'),
    /** 有没有收藏这部片：播放窗标题栏的心形要按 videoId 读初始状态 */
    get: (videoId: number): Promise<FavoriteGetResult> =>
      ipcRenderer.invoke('favorites:get', videoId),
    toggle: (input: { videoId: number }): Promise<FavoriteToggleResult> =>
      invoke('favorites:toggle', input),
    /** 按 name_key 取消收藏（缓存里已经找不到的占位条目用） */
    remove: (videoKey: string): Promise<{ ok: boolean; removed: number }> =>
      ipcRenderer.invoke('favorites:remove', videoKey),
    /** 打开播放后清除更新角标 */
    markSeen: (videoId: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('favorites:markSeen', videoId)
  },
  /** 画中画小窗：自己的置顶窗口，标题条写片名 + 集数（浏览器原生画中画改不了那颗来源标签） */
  pip: {
    open: (input: PipOpenInput): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('pip:open', input),
    /** 关掉小窗；position 交回播放页续播，notify: false 表示只关窗不续播 */
    close: (input: PipCloseInput): Promise<void> => ipcRenderer.invoke('pip:close', input),
    /** 小窗挂载时取当前载荷 */
    payload: (): Promise<PipPayload | null> => ipcRenderer.invoke('pip:payload'),
    /** 小窗里的播放位置：被 Alt+F4 关掉时主进程只能靠它把进度带回去 */
    report: (position: number): void => ipcRenderer.send('pip:position', position),
    onLoad: (callback: (payload: PipPayload) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: PipPayload): void =>
        callback(payload)
      ipcRenderer.on('pip:load', handler)
      return () => {
        ipcRenderer.removeListener('pip:load', handler)
      }
    },
    /** 播放页：小窗关了，按带回来的位置续播 */
    onClosed: (callback: (info: { position: number }) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, info: { position: number }): void =>
        callback(info)
      ipcRenderer.on('pip:closed', handler)
      return () => {
        ipcRenderer.removeListener('pip:closed', handler)
      }
    }
  },
  appearance: {
    get: (): Promise<PlayerAppearance | null> => ipcRenderer.invoke('appearance:get'),
    set: (value: PlayerAppearance): Promise<void> => ipcRenderer.invoke('appearance:set', value),
    onChange: (callback: (value: PlayerAppearance) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: PlayerAppearance): void =>
        callback(value)
      ipcRenderer.on('appearance:change', handler)
      return () => {
        ipcRenderer.removeListener('appearance:change', handler)
      }
    }
  },
  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
    setOpenAtLogin: (value: boolean): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setOpenAtLogin', value),
    setCloseToTray: (value: boolean): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setCloseToTray', value),
    setAutoDownload: (value: boolean): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setAutoDownload', value),
    /** 是否显示 18+ 内容：关闭时展示端与共享页都看不到标记过的内容 */
    setAllowAdult: (value: boolean): Promise<AppSettings> =>
      invoke('settings:setAllowAdult', { value }),
    setShowShortcut: (value: string | null): Promise<SetShortcutResult> =>
      ipcRenderer.invoke('settings:setShowShortcut', value),
    resetShowShortcut: (): Promise<SetShortcutResult> =>
      ipcRenderer.invoke('settings:resetShowShortcut'),
    setStartView: (value: AppStartView): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setStartView', value),
    setWindowSize: (value: AppWindowSize): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setWindowSize', value),
    setDefaultPicSite: (value: string): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setDefaultPicSite', value),
    setCollectConcurrency: (value: number): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setCollectConcurrency', value),
    /** 打开视频时自动续播（普通卡片入口），下一次打开视频生效 */
    setAutoResume: (value: boolean): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setAutoResume', value),
    /** 下载中心播放时打开带详情的播放页，下一次点「播放」生效 */
    setDownloadPlayWithDetail: (value: boolean): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setDownloadPlayWithDetail', value),
    /** 系统通知总开关 */
    setNotifications: (value: boolean): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:setNotifications', value),
    /** 仅在夜间下载（23:00–07:00）：关掉开关后排队中的任务立刻开始 */
    setDownloadNightOnly: (value: boolean): Promise<AppSettings> =>
      invoke('settings:setDownloadNightOnly', { value }),
    /** 下载自动清理：开关 / 保留天数 / 总量上限；打开或调小阈值后立刻跑一轮 */
    setDownloadCleanup: (value: DownloadCleanupPatch): Promise<AppSettings> =>
      invoke('settings:setDownloadCleanup', value),
    /** 详情缓存自动清理：开关 / 总量上限 / 保留天数；启用时保存后立刻跑一轮 */
    setCacheLimits: (value: DetailCleanupPatch): Promise<AppSettings> =>
      invoke('settings:setCacheLimits', value),
    setNetwork: (value: NetworkSettings): Promise<SetNetworkResult> =>
      invoke('settings:setNetwork', value),
    testNetwork: (input: NetworkTestInput): Promise<NetworkTestResult> =>
      ipcRenderer.invoke('settings:testNetwork', input)
  },
  mcp: {
    /** 服务配置 + 运行状态（含监听地址与访问 URL） */
    get: (): Promise<McpSnapshot> => ipcRenderer.invoke('mcp:get'),
    /** 保存并应用 enabled / host / port / token */
    set: (patch: Partial<McpSettings>): Promise<McpConfigureResult> =>
      ipcRenderer.invoke('mcp:set', patch),
    /** 服务启动 / 停止 / 启动失败时推送最新快照 */
    onChange: (callback: (snapshot: McpSnapshot) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: McpSnapshot): void =>
        callback(snapshot)
      ipcRenderer.on('mcp:changed', handler)
      return () => {
        ipcRenderer.removeListener('mcp:changed', handler)
      }
    }
  },
  downloads: {
    list: (): Promise<DownloadRecordView[]> => ipcRenderer.invoke('downloads:list'),
    /** 下载目录占用（文件数 / 字节数）与所在磁盘的容量，设置页的「下载」分区用 */
    usage: (): Promise<{ ok: boolean; usage?: DownloadUsage }> =>
      ipcRenderer.invoke('downloads:usage'),
    /** 用独立播放窗播本机文件；文件被删 / 记录不存在时 ok 为假 */
    play: (id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('downloads:play', id),
    /** 不带 id：打开下载目录；带 id：在资源管理器里定位这个文件 */
    openFolder: (id?: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('downloads:openFolder', id),
    remove: (input: { ids: string[]; deleteFiles?: boolean }): Promise<DownloadRemoveResult> =>
      invoke('downloads:remove', input),
    clearFinished: (input?: { deleteFiles?: boolean }): Promise<DownloadRemoveResult> =>
      ipcRenderer.invoke('downloads:clearFinished', input),
    pickPath: (): Promise<{ ok: boolean; canceled?: boolean; path?: string }> =>
      ipcRenderer.invoke('downloads:pickPath'),
    setPath: (value: string): Promise<DownloadPathResult> =>
      invoke('downloads:setPath', { path: value }),
    setConcurrency: (value: number): Promise<AppSettings> =>
      ipcRenderer.invoke('downloads:setConcurrency', value),
    /** 单集内部的分片并发（1–6），对之后开始的缓存任务生效 */
    setSegmentConcurrency: (value: number): Promise<AppSettings> =>
      ipcRenderer.invoke('downloads:setSegmentConcurrency', value),
    /** 全局限速（KB/s，0 = 不限）：立即生效，不打断在下载的任务 */
    setSpeedLimit: (value: number): Promise<AppSettings> =>
      ipcRenderer.invoke('downloads:setSpeedLimit', value),
    /** 下载自动清理的状态：开关、是否在跑、上次结果 */
    cleanupStatus: (): Promise<DownloadCleanupStatus> =>
      ipcRenderer.invoke('downloads:cleanup:status'),
    /** 立刻按当前设置跑一轮自动清理 */
    runCleanup: (): Promise<DownloadCleanupResult> => ipcRenderer.invoke('downloads:cleanup:run'),
    /** 播放页缓存当前集 / 多选批量：主进程按详情解析地址并入队 */
    cache: (input: DownloadCacheInput): Promise<DownloadCacheResult> =>
      invoke('downloads:cache', input),
    /** 某部视频已缓存 / 缓存中的集（播放页状态与优先缓存用） */
    cachedEpisodes: (videoId: number): Promise<DownloadCachedEpisodesResult> =>
      ipcRenderer.invoke('downloads:cachedEpisodes', videoId),
    /** 缓存的 hls 包取本机播放地址；文件缺失 / 服务失败时 ok 为假 */
    playbackUrl: (id: string, mode?: 'done' | 'live'): Promise<DownloadPlaybackResult> =>
      ipcRenderer.invoke('downloads:playbackUrl', id, mode),
    /** 取消一条等待 / 下载中 / 暂停的任务，返回时任务已停下 */
    cancel: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('downloads:cancel', id),
    /** 暂停下载；已下载的分片保留，继续时从断点接着下 */
    pause: (id: string): Promise<{ ok: boolean; error?: string }> =>
      invoke('downloads:pause', { id }),
    /** 继续暂停的任务，从断点接着下 */
    resume: (id: string): Promise<{ ok: boolean; error?: string }> =>
      invoke('downloads:resume', { id }),
    /** 用记录里保存的地址重试失败 / 已取消的任务 */
    retry: (id: string): Promise<DownloadRetryResult> => ipcRenderer.invoke('downloads:retry', id),
    /** 把已完成的缓存包导出成 MP4（只换容器，不重编码）；force 覆盖已导出的文件 */
    exportMp4: (input: { ids: string[]; force?: boolean }): Promise<DownloadExportResult> =>
      ipcRenderer.invoke('downloads:exportMp4', input),
    /** 取消排队 / 转换中的 MP4 导出 */
    cancelExport: (ids: string[]): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('downloads:exportMp4:cancel', ids),
    /** 在文件管理器里定位导出的 MP4 */
    openMp4Folder: (id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('downloads:openMp4Folder', id),
    /** 删除导出的 MP4，缓存包保留 */
    removeMp4: (id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('downloads:removeMp4', id),
    /** 记录有增删改时通知（进度不推，避免高频刷新列表） */
    onChange: (callback: () => void): (() => void) => {
      const handler = (): void => callback()
      ipcRenderer.on('downloads:changed', handler)
      return () => {
        ipcRenderer.removeListener('downloads:changed', handler)
      }
    },
    /** 进度 / 状态更新：按记录 id 就地打补丁，不整页重拉 */
    onProgress: (callback: (record: DownloadRecordView) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, record: DownloadRecordView): void =>
        callback(record)
      ipcRenderer.on('downloads:progress', handler)
      return () => {
        ipcRenderer.removeListener('downloads:progress', handler)
      }
    },
    /** 自动清理跑完一轮（含手动）时推送结果，设置页 / 下载中心用来更新提示 */
    onCleanup: (callback: (result: DownloadCleanupResult) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, result: DownloadCleanupResult): void =>
        callback(result)
      ipcRenderer.on('downloads:cleanup', handler)
      return () => {
        ipcRenderer.removeListener('downloads:cleanup', handler)
      }
    }
  },
  sites: {
    list: (): Promise<Site[]> => ipcRenderer.invoke('sites:list'),
    add: (input: SiteInput): Promise<AddSiteResult> => invoke('sites:add', input),
    update: (id: string, input: SiteInput): Promise<UpdateSiteResult> =>
      invoke('sites:update', { id, input }),
    remove: (id: string): Promise<RemoveSiteResult> => invoke('sites:remove', { id }),
    /** 在线检索自检：真实发一次 wd 请求，只解析不写缓存库 */
    testSearch: (input: { siteId: string; keyword: string }): Promise<SiteSearchTestResult> =>
      ipcRenderer.invoke('sites:search:test', input),
    categories: (id: string): Promise<SiteCategoriesResult> =>
      ipcRenderer.invoke('sites:categories', id),
    refreshCategories: (id: string): Promise<SiteCategoriesRefreshResult> =>
      ipcRenderer.invoke('sites:categories:refresh', id),
    applyCategories: (
      id: string,
      mode: 'incremental' | 'full'
    ): Promise<SiteCategoriesApplyResult> => ipcRenderer.invoke('sites:categories:apply', id, mode)
  },
  categories: {
    /** 控制台传 { includeAdult: true } 才能看到 18+ 分类（展示端默认看不到） */
    list: (options?: { includeAdult?: boolean }): Promise<VideoCategory[]> =>
      ipcRenderer.invoke('categories:list', options),
    create: (input: VideoCategoryInput): Promise<VideoCategoryResult> =>
      invoke('categories:create', input),
    update: (id: string, input: VideoCategoryInput): Promise<VideoCategoryResult> =>
      invoke('categories:update', { id, input }),
    setVisible: (id: string, visible: boolean): Promise<VideoCategoryResult> =>
      invoke('categories:setVisible', { id, visible }),
    /** 切换 18+ 标记：父分类打开后整棵子树都按 18+ 处理 */
    setAdult: (id: string, adult: boolean): Promise<VideoCategoryResult> =>
      invoke('categories:setAdult', { id, adult }),
    move: (
      id: string,
      targetId: string | null,
      placement: CategoryPlacement
    ): Promise<VideoCategoryResult> => invoke('categories:move', { id, targetId, placement }),
    remove: (id: string): Promise<VideoCategoryResult> => invoke('categories:remove', { id })
  },
  bindings: {
    forSite: (siteId: string): Promise<SiteCategoryBinding[]> =>
      ipcRenderer.invoke('bindings:forSite', siteId),
    forCategory: (categoryId: string): Promise<CategoryBinding[]> =>
      ipcRenderer.invoke('bindings:forCategory', categoryId),
    counts: (): Promise<Record<string, number>> => ipcRenderer.invoke('bindings:counts'),
    bind: (items: BindingTarget[], categoryId: string): Promise<BindingResult> =>
      invoke('bindings:bind', { items, categoryId }),
    unbind: (items: BindingTarget[]): Promise<BindingResult> => invoke('bindings:unbind', { items })
  },
  backup: {
    list: (): Promise<BackupListResult> => ipcRenderer.invoke('backup:list'),
    create: (): Promise<BackupCreateResult> => ipcRenderer.invoke('backup:create'),
    remove: (id: string): Promise<BackupRemoveResult> => ipcRenderer.invoke('backup:remove', id),
    export: (id: string): Promise<BackupExportResult> => ipcRenderer.invoke('backup:export', id),
    openFolder: (): Promise<boolean> => ipcRenderer.invoke('backup:openFolder'),
    pick: (): Promise<BackupPickResult> => ipcRenderer.invoke('backup:pick'),
    restore: (source: RestoreSource): Promise<BackupRestoreResult> =>
      invoke('backup:restore', source)
  },
  home: {
    /** 推荐页传 { view: 'display' }（默认），控制台「推荐」页不传，要完整数据 */
    get: (options?: { view?: HomeFeedView }): Promise<HomeFeedResult> =>
      ipcRenderer.invoke('home:get', options),
    addPoster: (videoId: number): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:posters:add', videoId),
    updatePoster: (videoId: number, patch: HomeItemPatch): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:posters:update', videoId, patch),
    removePoster: (videoId: number): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:posters:remove', videoId),
    reorderPosters: (videoIds: number[]): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:posters:reorder', videoIds),
    saveSection: (categoryId: string, patch: HomeSectionPatch): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:sections:save', categoryId, patch),
    addSectionItem: (categoryId: string, videoId: number): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:sections:addItem', categoryId, videoId),
    updateSectionItem: (
      categoryId: string,
      videoId: number,
      patch: HomeItemPatch
    ): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:sections:updateItem', categoryId, videoId, patch),
    removeSectionItem: (categoryId: string, videoId: number): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:sections:removeItem', categoryId, videoId),
    restoreSectionItem: (categoryId: string, videoId: number): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:sections:restoreItem', categoryId, videoId),
    reorderSectionItems: (categoryId: string, videoIds: number[]): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:sections:reorder', categoryId, videoIds),
    clearSectionItems: (categoryId: string): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:sections:clear', categoryId),
    /** 调整一级分类在推荐页上的先后顺序（控制台「分类推荐」拖动排序） */
    reorderSections: (categoryIds: string[]): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:sections:reorderCategories', categoryIds),
    getSearch: (options?: { view?: HomeFeedView }): Promise<HomeSearchResult> =>
      ipcRenderer.invoke('home:search:get', options),
    saveSearch: (patch: HomeSearchPatch): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:search:save', patch),
    addSearchItem: (videoId: number): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:search:addItem', videoId),
    updateSearchItem: (videoId: number, patch: HomeItemPatch): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:search:updateItem', videoId, patch),
    removeSearchItem: (videoId: number): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:search:removeItem', videoId),
    restoreSearchItem: (videoId: number): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:search:restoreItem', videoId),
    reorderSearchItems: (videoIds: number[]): Promise<HomeActionResult> =>
      ipcRenderer.invoke('home:search:reorder', videoIds),
    clearSearchItems: (): Promise<HomeActionResult> => ipcRenderer.invoke('home:search:clear'),
    /** 弹系统文件选择框，把选中的图片复制进配置目录，返回 cine-img:// 地址 */
    pickImage: (): Promise<HomeImageResult> => ipcRenderer.invoke('home:image:pick')
  },
  videos: {
    list: (query: VideoListQuery): Promise<VideoListResult> =>
      ipcRenderer.invoke('videos:list', query),
    /** 只问数量、不取行（概览的「隐藏了多少」）：比取一页拿 total 快两个数量级 */
    count: (query: VideoListQuery): Promise<VideoCountResult> =>
      ipcRenderer.invoke('videos:count', query),
    update: (videoId: number, patch: VideoUpdateInput): Promise<VideoUpdateResult> =>
      invoke('videos:update', { videoId, patch }),
    detail: (
      videoId: number,
      options?: { autoFetch?: boolean; includeAdult?: boolean }
    ): Promise<VideoDetailResult> => ipcRenderer.invoke('videos:detail', videoId, options),
    /** 只补一个来源的详情（播放页先起播已缓存的那个来源，其余来源后台补） */
    detailSource: (videoId: number, sourceId: number): Promise<VideoDetailSourceResult> =>
      ipcRenderer.invoke('videos:detail:source', videoId, sourceId),
    refreshDetail: (
      videoId: number,
      options?: { force?: boolean; includeAdult?: boolean }
    ): Promise<VideoDetailRefreshResult> =>
      ipcRenderer.invoke('videos:detail:refresh', videoId, options),
    stats: (): Promise<VideoStats> => ipcRenderer.invoke('videos:stats'),
    /** { sites: false } 跳过按站点分组的统计（概览用不到，能省 100ms 上下） */
    capacity: (options?: { sites?: boolean }): Promise<VideoCapacity> =>
      ipcRenderer.invoke('videos:capacity', options),
    scanCapacity: (options?: { fixMissing?: boolean }): Promise<VideoCapacityScanResult> =>
      ipcRenderer.invoke('videos:capacity:scan', options),
    /** 整理缓存库（E-09）：wal_checkpoint + VACUUM，跑在 worker 线程里 */
    vacuum: (): Promise<VideoVacuumResult> => ipcRenderer.invoke('videos:capacity:vacuum'),
    /** 清掉没有任何来源的视频（容量页的手动修复入口） */
    clearOrphans: (): Promise<VideoOrphanPurgeResult> => ipcRenderer.invoke('videos:orphans:clear'),
    clearDetails: (options?: { siteId?: string }): Promise<DetailClearResult> =>
      ipcRenderer.invoke('videos:details:clear', options),
    /** 详情缓存自动清理的状态：开关、是否在跑、上次结果 */
    detailCleanupStatus: (): Promise<DetailCleanupStatus> =>
      ipcRenderer.invoke('videos:detail:cleanup:status'),
    /** 立刻按当前设置清理一轮详情缓存 */
    runDetailCleanup: (): Promise<DetailCleanupResult> =>
      ipcRenderer.invoke('videos:detail:cleanup:run'),
    /** 后台清理完成时推送结果（容量页 / 设置页刷新状态） */
    onDetailCleanup: (callback: (result: DetailCleanupResult) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, result: DetailCleanupResult): void =>
        callback(result)
      ipcRenderer.on('videos:detail:cleanup', handler)
      return () => ipcRenderer.removeListener('videos:detail:cleanup', handler)
    },
    /** 按选定来源批量重写 videos.pic */
    cleanPics: (input?: { siteId?: string }): Promise<PicCleanResult> =>
      ipcRenderer.invoke('videos:pics:clean', input),
    cancelPicsClean: (): Promise<void> => ipcRenderer.invoke('videos:pics:clean:cancel'),
    onPicsCleanProgress: (callback: (progress: PicCleanProgress) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: PicCleanProgress): void =>
        callback(progress)
      ipcRenderer.on('videos:pics:clean:progress', handler)
      return () => ipcRenderer.removeListener('videos:pics:clean:progress', handler)
    },
    /** 同步任务状态：页面重新进入时回填进度与上次结果 */
    picsCleanStatus: (): Promise<PicCleanStatus> => ipcRenderer.invoke('videos:pics:clean:status'),
    /** 封面规则统计 + 效果抽样；siteId 可以传未保存的候选来源 */
    picsStats: (options?: { siteId?: string }): Promise<PicCleanStats> =>
      ipcRenderer.invoke('videos:pics:stats', options),
    /** 删除一个站点的全部缓存数据（来源 / 视频 / 详情 / 进度 / 日志） */
    purgeSite: (input: { siteId: string }): Promise<VideoSitePurgeResult> =>
      ipcRenderer.invoke('videos:site:purge', input),
    progress: (siteId?: string): Promise<VideoCollectProgress[]> =>
      ipcRenderer.invoke('videos:progress', siteId),
    /** 一键清空采集进度（含检索关键词）；有任务在跑 / 排队时返回 BUSY */
    clearProgress: (): Promise<{ ok: boolean; removed?: number; error?: string }> =>
      ipcRenderer.invoke('videos:progress:clear'),
    /** 展示端搜索页「在线」模式：只查开启在线检索的站点，每站 1 页 20 条，合并排序后返回 */
    searchOnline: (input: { keyword: string }): Promise<VideoOnlineSearchResult> =>
      ipcRenderer.invoke('videos:search:online', input),
    collect: (input: VideoCollectStartInput): Promise<VideoCollectStartResult> =>
      ipcRenderer.invoke('videos:collect:start', input),
    cancelCollect: (input: {
      siteId: string
      mode?: CollectMode
      fetchRange?: FetchRange
    }): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('videos:collect:cancel', input),
    schedules: (): Promise<VideoScheduleListResult> => ipcRenderer.invoke('videos:schedules:list'),
    saveSchedule: (input: VideoScheduleInput): Promise<VideoScheduleSaveResult> =>
      ipcRenderer.invoke('videos:schedules:save', input),
    removeSchedule: (siteId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('videos:schedules:remove', siteId),
    logs: (query?: VideoLogQuery): Promise<VideoLogListResult> =>
      ipcRenderer.invoke('videos:logs:list', query),
    clearLogs: (options?: { siteId?: string }): Promise<{ ok: boolean; removed?: number }> =>
      ipcRenderer.invoke('videos:logs:clear', options),
    clear: (): Promise<VideoCacheClearResult> => ipcRenderer.invoke('videos:clear'),
    onProgress: (callback: (progress: VideoCollectProgress) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: VideoCollectProgress): void =>
        callback(progress)
      ipcRenderer.on('videos:collect:progress', handler)
      return () => {
        ipcRenderer.removeListener('videos:collect:progress', handler)
      }
    },
    onLogAppend: (callback: (log: VideoCollectLog) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, log: VideoCollectLog): void =>
        callback(log)
      ipcRenderer.on('videos:logs:onAppend', handler)
      return () => {
        ipcRenderer.removeListener('videos:logs:onAppend', handler)
      }
    }
  },
  cache: {
    scan: (): Promise<CacheSummary> => ipcRenderer.invoke('cache:scan'),
    clear: (): Promise<CacheClearResult> => ipcRenderer.invoke('cache:clear'),
    onProgress: (callback: (progress: CacheProgress) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: CacheProgress): void =>
        callback(progress)
      ipcRenderer.on('cache:progress', handler)
      return () => {
        ipcRenderer.removeListener('cache:progress', handler)
      }
    }
  },
  updater: {
    check: (): Promise<UpdaterStatus> => ipcRenderer.invoke('updater:check'),
    download: (): Promise<UpdaterStatus> => ipcRenderer.invoke('updater:download'),
    install: (): Promise<boolean> => ipcRenderer.invoke('updater:install'),
    getStatus: (): Promise<UpdaterStatus> => ipcRenderer.invoke('updater:getStatus'),
    onStatus: (callback: (status: UpdaterStatus) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, status: UpdaterStatus): void =>
        callback(status)
      ipcRenderer.on('updater:status', handler)
      return () => {
        ipcRenderer.removeListener('updater:status', handler)
      }
    }
  },
  /** 日志与诊断（E-07）：渲染层报错误 + 导出诊断包 */
  log: {
    /** 渲染层的 window.onerror / unhandledrejection / ErrorBoundary 上报到这里 */
    error: (input: RendererErrorInput): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('log:error', input)
  },
  diagnostics: {
    /** 导出诊断信息（zip：版本、设置快照、库统计、日志）；用户在保存框里取消返回 canceled */
    export: (): Promise<DiagnosticsExportResult> => ipcRenderer.invoke('diagnostics:export'),
    /** 打开日志目录 */
    openLogs: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('diagnostics:openLogs')
  },
  lan: {
    state: (): Promise<LanServiceState> => ipcRenderer.invoke('lan:state'),
    start: (input: { host: string; port: number }): Promise<LanStartResult> =>
      ipcRenderer.invoke('lan:start', input),
    stop: (): Promise<LanServiceState> => ipcRenderer.invoke('lan:stop'),
    /** 访问保护（D-01）：开关 PIN / 设新 PIN / 重置 */
    setAuth: (input: LanSetAuthInput): Promise<LanSetAuthResult> =>
      ipcRenderer.invoke('lan:setAuth', input),
    open: (): Promise<boolean> => ipcRenderer.invoke('lan:open'),
    onChange: (callback: (state: LanServiceState) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: LanServiceState): void =>
        callback(state)
      ipcRenderer.on('lan:changed', handler)
      return () => {
        ipcRenderer.removeListener('lan:changed', handler)
      }
    }
  },
  cast: {
    /** 搜索局域网 MediaRenderer；refresh 忽略 15 秒缓存 */
    devices: (input?: { refresh?: boolean }): Promise<CastDeviceListResult> =>
      ipcRenderer.invoke('cast:devices', input),
    /** 开始投屏：在线集传 videoId + 当前 URL，缓存集传下载记录 id */
    start: (input: CastStartInput): Promise<CastStartResult> =>
      ipcRenderer.invoke('cast:start', input),
    stop: (): Promise<CastState> => ipcRenderer.invoke('cast:stop'),
    pause: (): Promise<CastState> => ipcRenderer.invoke('cast:pause'),
    resume: (): Promise<CastState> => ipcRenderer.invoke('cast:resume'),
    seek: (seconds: number): Promise<CastState> => ipcRenderer.invoke('cast:seek', seconds),
    state: (): Promise<CastState> => ipcRenderer.invoke('cast:state'),
    /** 会话状态变化：起播 / 暂停 / 停止 / 设备离线 */
    onChange: (callback: (state: CastState) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: CastState): void => callback(state)
      ipcRenderer.on('cast:changed', handler)
      return () => {
        ipcRenderer.removeListener('cast:changed', handler)
      }
    }
  },
  windowControls: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    maximize: (): Promise<void> => ipcRenderer.invoke('window:maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized'),
    onMaximizeChange: (callback: (maximized: boolean) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, maximized: boolean): void =>
        callback(maximized)
      ipcRenderer.on('window:maximize-change', handler)
      return () => {
        ipcRenderer.removeListener('window:maximize-change', handler)
      }
    }
  }
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
