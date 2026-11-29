/**
 * 极简 ZIP 打包（只用 store 方式，不压缩）。
 *
 * 诊断包里的内容是日志、JSON、文本，本来就不大；项目里没有 archiver / jszip 之类的依赖，
 * 为了一个「导出诊断信息」引一个打包库不值得，所以这里自己拼 ZIP 结构（本地文件头 + 中央目录
 * + 结束记录）。文件名用 UTF-8（通用标志位 0x0800），Windows / macOS 的解压工具都认。
 */

export interface ZipEntry {
  /** 包内路径，用 `/` 分隔（例如 `logs/main.log`） */
  name: string
  data: Buffer
}

/** CRC-32 查表（IEEE 802.3 多项式），ZIP 每个条目都要带 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** DOS 时间：秒只精确到 2 秒，年份从 1980 起算 */
function dosStamp(at: Date): { time: number; date: number } {
  const time =
    (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2)
  const date =
    ((Math.max(at.getFullYear(), 1980) - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate()
  return { time, date }
}

export function createZip(entries: ZipEntry[], at = new Date()): Buffer {
  const { time, date } = dosStamp(at)
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf-8')
    const crc = crc32(entry.data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0) // 本地文件头签名
    local.writeUInt16LE(20, 4) // 解压所需版本
    local.writeUInt16LE(0x0800, 6) // 通用标志位：文件名是 UTF-8
    local.writeUInt16LE(0, 8) // 压缩方式：0 = store
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(entry.data.byteLength, 18) // 压缩后大小
    local.writeUInt32LE(entry.data.byteLength, 22) // 原始大小
    local.writeUInt16LE(name.byteLength, 26)
    local.writeUInt16LE(0, 28) // 扩展字段长度
    locals.push(local, name, entry.data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0) // 中央目录头签名
    central.writeUInt16LE(20, 4) // 创建版本
    central.writeUInt16LE(20, 6) // 解压所需版本
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(entry.data.byteLength, 20)
    central.writeUInt32LE(entry.data.byteLength, 24)
    central.writeUInt16LE(name.byteLength, 28)
    central.writeUInt16LE(0, 30) // 扩展字段
    central.writeUInt16LE(0, 32) // 注释
    central.writeUInt16LE(0, 34) // 起始磁盘号
    central.writeUInt16LE(0, 36) // 内部属性
    central.writeUInt32LE(0, 38) // 外部属性
    central.writeUInt32LE(offset, 42) // 本地文件头偏移
    centrals.push(central, name)

    offset += local.byteLength + name.byteLength + entry.data.byteLength
  }

  const centralSize = centrals.reduce((total, buffer) => total + buffer.byteLength, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0) // 中央目录结束记录
  end.writeUInt16LE(0, 4) // 当前磁盘号
  end.writeUInt16LE(0, 6) // 中央目录起始磁盘号
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20) // 注释长度

  return Buffer.concat([...locals, ...centrals, end])
}
