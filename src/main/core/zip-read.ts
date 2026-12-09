import fsp from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { inflateRawSync } from 'node:zlib'

/**
 * 定向读取 zip 内的少量条目。
 *
 * 老的写法 `new AdmZip(jar)` 会把整个 jar 读进内存（整合包的模组 jar 动辄 20–80MB，
 * 500 个模组就是十几 GB 的读盘 + 解析），主进程直接被卡住。
 * 这里只读「文件尾部 EOCD → 中央目录 → 命中条目的本地头 + 数据」，
 * 单次只碰几百字节到几 KB，并且全部走异步文件句柄。
 */

const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_ZIP64_LOC = 0x07064b50
const SIG_CEN = 0x02014b50
const SIG_LOC = 0x04034b50

export interface ZipReadOptions {
  /** 单个条目解压后允许的最大字节数，超过就跳过（防止把超大文件读进来） */
  maxEntryBytes?: number
}

/**
 * 读取 zip 中名字匹配的条目。
 * @param wanted 需要的条目名（大小写不敏感，忽略开头的 `/`）
 * @returns key 为小写条目名的 Map，value 为解压后的内容
 */
export async function readZipEntries(
  file: string,
  wanted: string[],
  options: ZipReadOptions = {}
): Promise<Map<string, Buffer>> {
  const maxEntryBytes = options.maxEntryBytes ?? 4 * 1024 * 1024
  const out = new Map<string, Buffer>()
  if (wanted.length === 0) return out
  const wantedSet = new Set(wanted.map((w) => w.replace(/^\//, '').toLowerCase()))
  const fh = await fsp.open(file, 'r')
  try {
    const { size } = await fh.stat()
    if (size < 22) return out

    // 1) EOCD 在文件尾部（后面可能跟最多 64KB 的注释）
    const tailLen = Math.min(size, 66_000)
    const tail = Buffer.allocUnsafe(tailLen)
    await fh.read(tail, 0, tailLen, size - tailLen)
    let eocd = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) {
        eocd = i
        break
      }
    }
    if (eocd < 0) return out

    let cdSize = tail.readUInt32LE(eocd + 12)
    let cdOffset = tail.readUInt32LE(eocd + 16)

    // 2) Zip64：EOCD 字段溢出时改用 Zip64 记录
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      const z = await readZip64Directory(fh, size, tail, tailLen, eocd)
      if (!z) return out
      cdSize = z.cdSize
      cdOffset = z.cdOffset
    }
    if (!cdSize || cdOffset + cdSize > size) return out

    // 3) 中央目录整体读入（一般只有几十 KB）
    const cd = Buffer.allocUnsafe(cdSize)
    await fh.read(cd, 0, cdSize, cdOffset)

    let p = 0
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === SIG_CEN) {
      const method = cd.readUInt16LE(p + 10)
      let compSize = cd.readUInt32LE(p + 20)
      let uncompSize = cd.readUInt32LE(p + 24)
      const nameLen = cd.readUInt16LE(p + 28)
      const extraLen = cd.readUInt16LE(p + 30)
      const commentLen = cd.readUInt16LE(p + 32)
      let localOffset = cd.readUInt32LE(p + 42)
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen)
      const key = name.replace(/^\//, '').toLowerCase()
      const extraStart = p + 46 + nameLen

      // Zip64 扩展字段：0x0001
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
        let q = extraStart
        const extraEnd = extraStart + extraLen
        while (q + 4 <= extraEnd) {
          const id = cd.readUInt16LE(q)
          const len = cd.readUInt16LE(q + 2)
          if (id === 0x0001) {
            let r = q + 4
            const end = r + len
            if (uncompSize === 0xffffffff && r + 8 <= end) {
              uncompSize = Number(cd.readBigUInt64LE(r))
              r += 8
            }
            if (compSize === 0xffffffff && r + 8 <= end) {
              compSize = Number(cd.readBigUInt64LE(r))
              r += 8
            }
            if (localOffset === 0xffffffff && r + 8 <= end) {
              localOffset = Number(cd.readBigUInt64LE(r))
            }
            break
          }
          q += 4 + len
        }
      }

      p = extraStart + extraLen + commentLen

      if (!wantedSet.has(key) || out.has(key)) continue
      if (uncompSize > maxEntryBytes) continue

      const data = await readLocalEntry(fh, localOffset, method, compSize, uncompSize)
      if (data) out.set(key, data)
    }
    return out
  } finally {
    await fh.close()
  }
}

async function readZip64Directory(
  fh: FileHandle,
  size: number,
  tail: Buffer,
  tailLen: number,
  eocd: number
): Promise<{ cdSize: number; cdOffset: number } | null> {
  // Zip64 EOCD 定位器就在 EOCD 前 20 字节
  const locPos = eocd - 20
  if (locPos < 0) return null
  if (tail.readUInt32LE(locPos) !== SIG_ZIP64_LOC) return null
  const z64Offset = Number(tail.readBigUInt64LE(locPos + 8))
  if (z64Offset + 56 > size) return null
  const rec = Buffer.allocUnsafe(56)
  await fh.read(rec, 0, 56, z64Offset)
  if (rec.readUInt32LE(0) !== SIG_ZIP64_EOCD) return null
  return {
    cdSize: Number(rec.readBigUInt64LE(40)),
    cdOffset: Number(rec.readBigUInt64LE(48))
  }
}

async function readLocalEntry(
  fh: FileHandle,
  localOffset: number,
  method: number,
  compSize: number,
  uncompSize: number
): Promise<Buffer | null> {
  const head = Buffer.allocUnsafe(30)
  const { bytesRead } = await fh.read(head, 0, 30, localOffset)
  if (bytesRead < 30 || head.readUInt32LE(0) !== SIG_LOC) return null
  // 本地头的名字/扩展长度可能与中央目录不同（数据描述符场景），必须按本地头算偏移
  const nameLen = head.readUInt16LE(26)
  const extraLen = head.readUInt16LE(28)
  const dataStart = localOffset + 30 + nameLen + extraLen
  if (!compSize) return Buffer.alloc(0)
  const raw = Buffer.allocUnsafe(compSize)
  const r = await fh.read(raw, 0, compSize, dataStart)
  if (r.bytesRead < compSize) return null
  if (method === 0) return raw
  if (method === 8) {
    try {
      const inflated = inflateRawSync(raw)
      if (inflated.length > uncompSize + 1024 && uncompSize > 0) return inflated.subarray(0, uncompSize)
      return inflated
    } catch {
      return null
    }
  }
  // bzip2 / lzma 等少见压缩方式：留给调用方兜底
  return null
}

/** 简单并发池：按 limit 并发跑任务，保持结果顺序 */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}
