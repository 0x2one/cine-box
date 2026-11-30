import { BrowserWindow, ipcMain } from 'electron'
import { ipcSchemas, type IpcInputs, type IpcOutputs } from '../../shared/ipc'

type InternalIpcHandler = (event: Electron.IpcMainInvokeEvent, ...args: never[]) => unknown

/**
 * IPC 注册基础设施。
 *
 * `handleIpc` / `handleIpcValidated` 在注册到 ipcMain 的同时把 listener 留一份在
 * `internalIpcHandlers` 里；MCP 工具通过 `invokeInternal` 复用同一份逻辑，保证界面与
 * MCP 的副作用（缓存失效、推荐重算、采集唤醒等）完全一致。
 */
export interface IpcRegistry {
  handleIpc<Args extends unknown[]>(
    channel: string,
    listener: (event: Electron.IpcMainInvokeEvent, ...args: Args) => unknown
  ): void
  handleIpcValidated<K extends keyof IpcInputs>(
    channel: K,
    handler: (input: IpcInputs[K]) => IpcOutputs[K] | Promise<IpcOutputs[K]>
  ): void
  invokeInternal(channel: string, ...args: unknown[]): Promise<unknown>
  /** 通道是否已经注册（MCP 启动自检用） */
  has(channel: string): boolean
  /** 从给定通道里找出还没注册的（保持传入顺序） */
  missing(channels: readonly string[]): string[]
  /** 同时发给主窗口和播放窗：下载进度、缓存增删都要让播放页的缓存状态跟上 */
  broadcastRenderer(channel: string, ...args: unknown[]): void
}

export function createIpcRegistry(
  sendToRenderer: (channel: string, ...args: unknown[]) => void
): IpcRegistry {
  const internalIpcHandlers = new Map<string, InternalIpcHandler>()
  const registerIpcHandler = ipcMain.handle.bind(ipcMain)

  /**
   * 注册 IPC handler 的同时留一份引用。MCP 工具通过 invokeInternal 调用同一份逻辑。
   */
  function handleIpc<Args extends unknown[]>(
    channel: string,
    listener: (event: Electron.IpcMainInvokeEvent, ...args: Args) => unknown
  ): void {
    internalIpcHandlers.set(channel, listener as unknown as InternalIpcHandler)
    registerIpcHandler(channel, listener)
  }

  /**
   * 带 zod 校验的 IPC 注册：迁移通道的入参统一是一个对象（多参数通道包成
   * `{ id, input }` 这类形状），非法输入直接返回 INVALID_INPUT，不进 handler。
   *
   * listener 同样记录到 internalIpcHandlers，MCP 的 invokeInternal 复用同一条
   * 校验链路，不会绕过 schema。
   */
  function handleIpcValidated<K extends keyof IpcInputs>(
    channel: K,
    handler: (input: IpcInputs[K]) => IpcOutputs[K] | Promise<IpcOutputs[K]>
  ): void {
    const listener = (_event: Electron.IpcMainInvokeEvent, raw: unknown): unknown => {
      const parsed = ipcSchemas[channel].safeParse(raw)
      if (!parsed.success) return { ok: false, error: 'INVALID_INPUT' }
      return handler(parsed.data as IpcInputs[K])
    }
    internalIpcHandlers.set(channel, listener as unknown as InternalIpcHandler)
    registerIpcHandler(channel, listener)
  }

  /**
   * MCP 侧没有真实 IpcMainInvokeEvent：给一个只实现进度推送所需方法的桩。
   * 目前只有 cache / 封面同步这类 handler 用 event.sender，MCP 不暴露它们；
   * 桩仍然把 send 转发到主窗口，避免以后复用这些通道时丢事件。
   */
  const internalEvent = {
    sender: {
      isDestroyed: (): boolean => false,
      send: (channel: string, ...args: unknown[]): void => sendToRenderer(channel, ...args)
    }
  } as unknown as Electron.IpcMainInvokeEvent

  async function invokeInternal(channel: string, ...args: unknown[]): Promise<unknown> {
    const listener = internalIpcHandlers.get(channel)
    if (!listener) throw new Error(`未注册的 IPC 通道：${channel}`)
    return await (listener as (event: Electron.IpcMainInvokeEvent, ...rest: unknown[]) => unknown)(
      internalEvent,
      ...args
    )
  }

  function has(channel: string): boolean {
    return internalIpcHandlers.has(channel)
  }

  function missing(channels: readonly string[]): string[] {
    return channels.filter((channel) => !internalIpcHandlers.has(channel))
  }

  function broadcastRenderer(channel: string, ...args: unknown[]): void {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      window.webContents.send(channel, ...args)
    }
  }

  return { handleIpc, handleIpcValidated, invokeInternal, has, missing, broadcastRenderer }
}
