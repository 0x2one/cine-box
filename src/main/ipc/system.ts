import { app, dialog, shell } from 'electron'
import { mkdirSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { buildDiagnosticsEntries, estimateEntriesBytes, type DiagnosticsInfo } from '../diagnostics'
import { ensureScreenshotDirectory, saveScreenshot, type ScreenshotSaveInput } from '../screenshot'
import { createZip } from '../zip'
import type { IpcContext } from './context'

/**
 * 系统杂项：缓存管理、播放页截图、渲染层错误日志、诊断包导出。
 * 这些通道不直接改业务数据，放在单独模块里，避免和视频 / 站点域混在一起。
 */
export function registerSystem(ctx: IpcContext): void {
  const { handleIpc } = ctx.registry

  /* ── IPC：缓存管理 ── */

  handleIpc('cache:scan', (event) =>
    ctx.cacheManager.scan((progress) => {
      if (!event.sender.isDestroyed()) event.sender.send('cache:progress', progress)
    })
  )

  handleIpc('cache:clear', (event) =>
    ctx.cacheManager.clear((progress) => {
      if (!event.sender.isDestroyed()) event.sender.send('cache:progress', progress)
    })
  )

  /**
   * 播放页截图（C-04）：渲染层把 `canvas.toDataURL('image/png')` 丢过来，
   * 这里落到 `<下载目录>/截图/片名-集名-时间.png`，返回真实路径给播放页做提示。
   */
  handleIpc('player:saveScreenshot', async (_event, input?: ScreenshotSaveInput) => {
    return saveScreenshot(ctx.appSettingsStore.get().downloadPath, input ?? {})
  })

  /** 打开截图目录（没有就先建出来）：截图保存提示上的「打开文件夹」 */
  handleIpc('player:openScreenshotFolder', async () => {
    try {
      const directory = await ensureScreenshotDirectory(ctx.appSettingsStore.get().downloadPath)
      const error = await shell.openPath(directory)
      return { ok: error === '' }
    } catch {
      return { ok: false }
    }
  })

  /* ── IPC：日志与诊断（E-07） ── */

  /** 渲染层报上来的错误：一分钟最多收 20 条，避免错误循环把日志刷爆 */
  let rendererErrorBudget = 20
  let rendererErrorWindow = Date.now()

  handleIpc(
    'log:error',
    (_event, input?: { message?: unknown; stack?: unknown; source?: unknown }) => {
      const now = Date.now()
      if (now - rendererErrorWindow > 60_000) {
        rendererErrorWindow = now
        rendererErrorBudget = 20
      }
      if (rendererErrorBudget <= 0) return { ok: false, error: 'RATE_LIMITED' }
      rendererErrorBudget -= 1
      ctx.logger.error(
        'renderer',
        typeof input?.message === 'string' && input.message
          ? input.message.slice(0, 500)
          : '渲染层错误',
        {
          source: typeof input?.source === 'string' ? input.source.slice(0, 200) : '',
          stack: typeof input?.stack === 'string' ? input.stack.slice(0, 4000) : ''
        }
      )
      return { ok: true }
    }
  )

  /** 汇总给诊断包用的运行信息：只读、不做重活（不扫详情目录） */
  function collectDiagnostics(ctx): DiagnosticsInfo {
    const settings = ctx.appSettingsStore.get()
    const lan = ctx.lanService.state()
    const memory = process.memoryUsage()
    const dataDirectory = join(app.getPath('userData'), 'Data')
    const databaseFiles: Record<string, number> = {}
    for (const name of [
      'cine-box.db',
      'cine-box.db-wal',
      'cine-box.db-shm',
      'video-cache.db',
      'video-cache.db-wal',
      'video-cache.db-shm'
    ]) {
      try {
        databaseFiles[name] = statSync(join(dataDirectory, name)).size
      } catch {
        databaseFiles[name] = 0
      }
    }
    const downloads = ctx.downloadStore.list()
    const windows: { kind: string; width: number; height: number }[] = []
    const mainWindow = ctx.appWindow.getMainWindow()
    if (mainWindow && !mainWindow.isDestroyed()) {
      const [width, height] = mainWindow.getSize()
      windows.push({ kind: 'main', width, height })
    }
    return {
      name: '映盒影院',
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      v8: process.versions.v8,
      platform: process.platform,
      arch: process.arch,
      packaged: app.isPackaged,
      locale: app.getLocale(),
      startedAt: ctx.startedAt,
      updatedAt: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      memory: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal },
      paths: {
        userData: app.getPath('userData'),
        downloadPath: settings.downloadPath,
        logs: ctx.logger.paths().directory,
        crashDumps: app.getPath('crashDumps')
      },
      windows,
      services: {
        lan: { running: lan.running, host: lan.host, port: lan.port, authEnabled: lan.authEnabled },
        mcp: {
          enabled: settings.mcp.enabled,
          host: settings.mcp.host,
          port: settings.mcp.port,
          hasToken: Boolean(settings.mcp.token)
        },
        network: {
          mode: settings.network.mode,
          type: settings.network.type,
          host: settings.network.host,
          port: settings.network.port,
          authEnabled: settings.network.authEnabled
        },
        updater: { canUpdate: ctx.updater.canUpdate(), state: ctx.updater.getStatus().state }
      },
      settings,
      stats: {
        videos: ctx.state.videoCacheReady
          ? ctx.videoStore.stats()
          : { videoCount: 0, sourceCount: 0, lastCollectedAt: '' },
        sites: ctx.siteStore.list().length,
        categories: ctx.categoryStore.list().length,
        schedules: ctx.scheduleStore.list().length,
        favorites: ctx.favoriteStore.list().length,
        watchRows: ctx.watchStore.count(),
        downloads: {
          total: downloads.length,
          done: downloads.filter((item) => item.status === 'done').length,
          failed: downloads.filter((item) => item.status === 'failed').length,
          bytes: downloads.reduce((total, item) => total + (item.totalBytes || 0), 0)
        },
        databaseFiles
      }
    }
  }

  handleIpc('diagnostics:export', async () => {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..+$/, '')
      .replace('T', '-')
    const options: Electron.SaveDialogOptions = {
      title: '保存诊断信息',
      defaultPath: join(app.getPath('downloads'), `映盒影院-诊断-${stamp}.zip`),
      filters: [{ name: '诊断信息', extensions: ['zip'] }]
    }
    const mainWindow = ctx.appWindow.getMainWindow()
    const result = mainWindow
      ? await dialog.showSaveDialog(mainWindow, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    try {
      const entries = buildDiagnosticsEntries(collectDiagnostics(ctx), ctx.logger)
      writeFileSync(result.filePath, createZip(entries))
      const bytes = estimateEntriesBytes(entries)
      ctx.logger.info('diagnostics', '导出诊断信息', { path: result.filePath, bytes })
      return { ok: true, path: result.filePath, bytes }
    } catch (error) {
      ctx.logger.error('diagnostics', '导出诊断信息失败', error)
      return { ok: false, error: 'WRITE_FAILED' }
    }
  })

  handleIpc('diagnostics:openLogs', async () => {
    try {
      mkdirSync(ctx.logger.paths().directory, { recursive: true })
      const error = await shell.openPath(ctx.logger.paths().directory)
      return { ok: error === '' }
    } catch {
      return { ok: false }
    }
  })
}
