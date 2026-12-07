import { dialog, shell } from 'electron'
import { existsSync, mkdirSync, unlinkSync } from 'fs'
import { isAbsolute, join } from 'path'
import { downloadMediaUrl } from '../download-media'
import { resolveDownloadDetailTarget } from '../download-play-detail'
import type { DownloadRecord, DownloadStatus } from '../download-store'
import { readDownloadUsage } from '../download-usage'
import { PARTIAL_PLAYLIST_NAME } from '../hls-playlist'
import type { IpcContext } from './context'
import { isAdultVideoId, markDownloadPlayed } from './shared'
import { resolveCacheEpisodes } from './videos'

/** 边下边看（F-06）：下载中、且已经写出可播 partial playlist 的 hls 记录 */
function hasPartialPlaylist(record: DownloadRecord): boolean {
  if (record.kind !== 'hls' || record.status !== 'downloading' || !record.packageDir) return false
  return existsSync(join(record.packageDir, PARTIAL_PLAYLIST_NAME))
}

export function registerDownloads(ctx: IpcContext): void {
  const { handleIpc, handleIpcValidated } = ctx.registry
  const { state } = ctx

  /* ── IPC：播放窗 ── */

  // player:open 的入参由 shared schema 白名单收敛：只放行库内视频的定位字段，
  // 本机文件只能走 downloads:play，渲染层不能借这个通道播任意路径。
  handleIpcValidated('player:open', (input) => ctx.playerWindows.open(input))

  /**
   * 暂停 / 失败后继续下载前，尽量拿一次新鲜地址：站点的 m3u8 常带时效签名，
   * 拿着几小时前的旧地址续传会直接 403。解析失败仍用记录里的旧地址兜底。
   */
  async function refreshDownloadUrl(record: DownloadRecord): Promise<void> {
    if (
      typeof record.videoId !== 'number' ||
      typeof record.sourceId !== 'number' ||
      typeof record.lineIndex !== 'number' ||
      typeof record.episodeIndex !== 'number'
    ) {
      return
    }
    try {
      const resolved = await resolveCacheEpisodes(ctx, {
        videoId: record.videoId,
        sourceId: record.sourceId,
        lineIndex: record.lineIndex,
        episodeIndexes: [record.episodeIndex]
      })
      if (resolved.ok && resolved.items[0]) {
        ctx.downloadStore.update(record.id, { url: resolved.items[0].url }, { persist: true })
      }
    } catch {
      // 详情缓存拿不到就继续用旧地址
    }
  }

  handleIpc('downloads:list', () => ctx.downloadStore.list())

  // 目录占用 + 磁盘容量：设置页的「下载」分区用它画概览，扫描放在 IPC 里不堵界面
  handleIpc('downloads:usage', async () => {
    try {
      return { ok: true, usage: await readDownloadUsage(ctx.downloadStore.ensureDirectory()) }
    } catch {
      return { ok: false }
    }
  })

  handleIpc('downloads:pickPath', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '选择下载目录',
      defaultPath: ctx.appSettingsStore.get().downloadPath,
      properties: ['openDirectory', 'createDirectory']
    }
    const mainWindow = ctx.appWindow.getMainWindow()
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return { ok: false, canceled: true }
    return { ok: true, path: result.filePaths[0] }
  })

  handleIpcValidated('downloads:setPath', (input) => {
    const next = input.path
    if (!next || !isAbsolute(next)) {
      return { ok: false, error: 'INVALID_PATH', settings: ctx.appSettingsStore.get() }
    }
    try {
      // 目录不存在时直接建出来：用户选的目录可能刚被删掉，没必要让他先去资源管理器建
      mkdirSync(next, { recursive: true })
    } catch {
      return { ok: false, error: 'NOT_WRITABLE', settings: ctx.appSettingsStore.get() }
    }
    return { ok: true, settings: ctx.appSettingsStore.setDownloadPath(next) }
  })

  handleIpc('downloads:setConcurrency', (_event, value: number) => {
    // 下载引擎每次填槽都读一次设置：这里落盘后立刻补槽，不打断正在下载的任务
    const settings = ctx.appSettingsStore.setDownloadConcurrency(value)
    ctx.downloadEngine.wake()
    return settings
  })

  handleIpc('downloads:setSegmentConcurrency', (_event, value: number) => {
    // 每个缓存任务开始时读一次：正在跑的任务不受影响，下一次开始缓存时用新值
    return ctx.appSettingsStore.setDownloadSegmentConcurrency(value)
  })

  handleIpc('downloads:setSpeedLimit', (_event, value: number) => {
    // 全局限速（KB/s，0 = 不限）：令牌桶每次发令牌都读一次，改完立刻生效，不打断在下载的任务
    return ctx.appSettingsStore.setDownloadSpeedLimit(value)
  })

  /* ── IPC：下载自动清理（F-03） ── */

  handleIpc('downloads:cleanup:status', () => ctx.downloadCleanup.status())

  handleIpc('downloads:cleanup:run', () => ctx.downloadCleanup.run('manual'))

  handleIpcValidated('downloads:remove', async (input) => {
    const ids = input.ids.map(String)
    // 先让导出 / 在跑的任务停下来、把文件句柄放掉，再删记录和文件
    await ctx.mp4Export.cancel(ids)
    await ctx.downloadEngine.cancelMany(ids)
    return ctx.downloadStore.remove(ids, { deleteFiles: input.deleteFiles === true })
  })

  handleIpc('downloads:clearFinished', async (_event, input?: { deleteFiles?: boolean }) => {
    // 已结束的记录里可能还有正在导出的：先取消，避免删完记录 ffmpeg 还在写
    const finishedIds = ctx.downloadStore
      .list()
      .filter(
        (record) =>
          record.status === 'done' || record.status === 'failed' || record.status === 'canceled'
      )
      .map((record) => record.id)
    await ctx.mp4Export.cancel(finishedIds)
    return ctx.downloadStore.clearFinished({ deleteFiles: Boolean(input?.deleteFiles) })
  })

  handleIpc('downloads:openFolder', async (_event, id?: string) => {
    const record = id ? ctx.downloadStore.find(String(id)) : null
    // 文件还在就定位到它；hls 缓存包在写 playlist 之前先打开包目录
    if (record && existsSync(record.path)) {
      shell.showItemInFolder(record.path)
      return { ok: true }
    }
    if (record?.kind === 'hls' && record.packageDir && existsSync(record.packageDir)) {
      try {
        const error = await shell.openPath(record.packageDir)
        return { ok: error === '' }
      } catch {
        return { ok: false }
      }
    }
    try {
      const error = await shell.openPath(ctx.downloadStore.ensureDirectory())
      return { ok: error === '' }
    } catch {
      return { ok: false }
    }
  })

  handleIpc('downloads:play', async (_event, id: string) => {
    const record = ctx.downloadStore.find(String(id))
    if (!record) return { ok: false, error: 'NOT_FOUND' }
    // 关闭 18+ 时，缓存好的 18+ 视频也不在播放窗里出现
    if (
      state.adultHidden &&
      typeof record.videoId === 'number' &&
      isAdultVideoId(ctx, record.videoId)
    ) {
      return { ok: false, error: 'ADULT_HIDDEN' }
    }
    const hlsPlayable = record.kind === 'hls'
    /**
     * 边下边看（F-06）：还没下完但已经有连续完成的分片时，播 partial playlist。
     * 只认 downloading：排队 / 暂停 / 失败都没有可播的分片，别把「未完成」当成「已完成」。
     */
    const live = hlsPlayable && !existsSync(record.path) && hasPartialPlaylist(record)
    if (!live && !existsSync(record.path)) return { ok: false, error: 'FILE_MISSING' }
    // 自动清理期间不能删正在播的这条记录
    markDownloadPlayed(record.id)
    /**
     * 设置 › 播放里的「下载中心播放时打开带详情的播放页」：走库内视频的完整播放页。
     * 播放页会按「优先缓存」自己选中这一集的离线缓存，播的仍是本机文件，
     * 只是额外能看简介 / 剧集面板 / 投屏之类的入口。
     * 定位不完整（老的单文件记录）、视频已被清出缓存库、边下边看都留在最小播放页。
     */
    const detailTarget = resolveDownloadDetailTarget({
      record,
      enabled: ctx.appSettingsStore.get().downloadPlayWithDetail,
      live,
      videoAvailable:
        typeof record.videoId === 'number' &&
        ctx.videoStore.getVideoIdentity(record.videoId) !== null
    })
    if (detailTarget) {
      return ctx.playerWindows.open({
        ...detailTarget,
        title: record.title,
        episodeName: record.episodeName
      })
    }
    if (hlsPlayable) {
      // 缓存包走本机 http 服务，播放页按 HLS 播
      const url = live
        ? await ctx.downloadHlsServer.liveUrlFor(record.id)
        : await ctx.downloadHlsServer.urlFor(record.id)
      if (!url) return { ok: false, error: 'SERVICE_FAILED' }
      return ctx.playerWindows.open({
        fileUrl: url,
        hls: true,
        downloadId: record.id,
        fileName: record.fileName,
        title: record.title,
        episodeName: record.episodeName
      })
    }
    // 本机文件在播放窗里直接播，不按 videoId 取详情
    return ctx.playerWindows.open({
      fileUrl: downloadMediaUrl(record.path),
      fileName: record.fileName,
      title: record.title,
      episodeName: record.episodeName
    })
  })

  /* ── IPC：播放页离线缓存 ── */

  handleIpcValidated('downloads:cache', async (input) => {
    const resolved = await resolveCacheEpisodes(ctx, input)
    if (!resolved.ok) return resolved
    try {
      const result = await ctx.downloadEngine.enqueueMany(resolved.items)
      return { ok: true, ...result }
    } catch (error) {
      console.error('加入缓存队列失败', error)
      return { ok: false, error: 'NOT_WRITABLE' }
    }
  })

  // 播放页按视频取已缓存 / 缓存中的集：只查内存，不逐条 stat
  handleIpc('downloads:cachedEpisodes', (_event, videoId: number) => {
    const id = Number(videoId)
    if (!Number.isInteger(id) || id <= 0) return { ok: false, items: [] }
    const items: {
      recordId: string
      sourceId: number
      lineIndex: number
      episodeIndex: number
      status: DownloadStatus
      progress: number
      speed: number
      live: boolean
    }[] = []
    for (const record of ctx.downloadStore.listByVideo(id)) {
      if (record.kind !== 'hls') continue
      if (
        typeof record.sourceId !== 'number' ||
        typeof record.lineIndex !== 'number' ||
        typeof record.episodeIndex !== 'number'
      ) {
        continue
      }
      items.push({
        recordId: record.id,
        sourceId: record.sourceId,
        lineIndex: record.lineIndex,
        episodeIndex: record.episodeIndex,
        status: record.status,
        progress: record.progress,
        speed: record.speed,
        // 边下边看：只在下载中且 partial 已经存在时为真（播放页据此显示「边下边看」动作）
        live: hasPartialPlaylist(record)
      })
    }
    return { ok: true, items }
  })

  /**
   * 播放页 / 下载中心取本机地址。
   * - 默认（mode 省略或 'done'）：只给已下完的正式 playlist，语义与以前完全一致；
   * - mode 'live'：优先给下载中的 partial playlist，已经下完则退回正式 playlist，
   *   返回值里的 mode 说明这次拿到的是哪一种（调用方据此决定要不要等下载完再切一次）。
   */
  handleIpc('downloads:playbackUrl', async (_event, id: string, mode?: 'done' | 'live') => {
    const record = ctx.downloadStore.find(String(id))
    if (!record || record.kind !== 'hls') return { ok: false, error: 'NOT_FOUND' }
    if (mode === 'live' && hasPartialPlaylist(record)) {
      const liveUrl = await ctx.downloadHlsServer.liveUrlFor(record.id)
      if (liveUrl) {
        markDownloadPlayed(record.id)
        return { ok: true, url: liveUrl, mode: 'live' }
      }
    }
    if (record.status !== 'done') return { ok: false, error: 'NOT_READY' }
    if (!existsSync(record.path)) return { ok: false, error: 'FILE_MISSING' }
    const url = await ctx.downloadHlsServer.urlFor(record.id)
    if (url) markDownloadPlayed(record.id)
    return url ? { ok: true, url, mode: 'done' } : { ok: false, error: 'SERVICE_FAILED' }
  })

  handleIpc('downloads:cancel', async (_event, id: string) => {
    await ctx.downloadEngine.cancel(String(id))
    return { ok: true }
  })

  handleIpcValidated('downloads:pause', (input) => ctx.downloadEngine.pause(input.id))

  handleIpcValidated('downloads:resume', async (input) => {
    const record = ctx.downloadStore.find(input.id)
    if (!record) return { ok: false, error: 'NOT_FOUND' }
    if (record.status !== 'paused') return { ok: false, error: 'NOT_PAUSED' }
    await refreshDownloadUrl(record)
    return ctx.downloadEngine.resume(record.id)
  })

  handleIpc('downloads:retry', async (_event, id: string) => {
    const record = ctx.downloadStore.find(String(id))
    if (!record) return { ok: false, error: 'NOT_FOUND' }
    // 失败 / 取消的记录重试前也刷一次地址；已暂停走 resume，不走这里
    if (record.status === 'failed' || record.status === 'canceled') {
      await refreshDownloadUrl(record)
    }
    return ctx.downloadEngine.restart(record.id)
  })

  /* ── IPC：缓存导出 MP4 ── */

  handleIpc('downloads:exportMp4', (_event, input?: { ids?: string[]; force?: boolean }) => {
    const ids = Array.isArray(input?.ids) ? input.ids.map(String) : []
    return ctx.mp4Export.enqueue(ids, { force: Boolean(input?.force) })
  })

  handleIpc('downloads:exportMp4:cancel', async (_event, ids?: string[]) => {
    await ctx.mp4Export.cancel(Array.isArray(ids) ? ids.map(String) : [])
    return { ok: true }
  })

  handleIpc('downloads:openMp4Folder', async (_event, id: string) => {
    const record = ctx.downloadStore.find(String(id))
    if (!record?.mp4Path || !existsSync(record.mp4Path)) {
      return { ok: false, error: 'FILE_MISSING' }
    }
    shell.showItemInFolder(record.mp4Path)
    return { ok: true }
  })

  handleIpc('downloads:removeMp4', async (_event, id: string) => {
    const record = ctx.downloadStore.find(String(id))
    if (!record) return { ok: false, error: 'NOT_FOUND' }
    await ctx.mp4Export.cancel([record.id])
    if (record.mp4Path) {
      try {
        if (existsSync(record.mp4Path)) unlinkSync(record.mp4Path)
      } catch {
        return { ok: false, error: 'DELETE_FAILED' }
      }
    }
    ctx.downloadStore.update(
      record.id,
      {
        mp4Status: 'idle',
        mp4Path: '',
        mp4Size: 0,
        mp4Progress: 0,
        mp4Error: '',
        mp4Note: '',
        mp4UpdatedAt: ''
      },
      { persist: true }
    )
    return { ok: true }
  })
}
