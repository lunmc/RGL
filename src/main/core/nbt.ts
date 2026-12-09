import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'

/**
 * 极简 NBT 读取器（仅用于读取 level.dat 的根复合标签）
 * Minecraft 使用大端序、GZip 压缩
 */

export type NbtValue =
  | number
  | string
  | NbtValue[]
  | { [key: string]: NbtValue }
  | bigint

export type NbtTag = { type: number; value: NbtValue }

export function parseNbt(buffer: Buffer, offset = 0): { tag: NbtTag; end: number } {
  let pos = offset
  const readU8 = (): number => buffer[pos++]
  const readI16 = (): number => {
    const v = buffer.readInt16BE(pos)
    pos += 2
    return v
  }
  const readU16 = (): number => {
    const v = buffer.readUInt16BE(pos)
    pos += 2
    return v
  }
  const readI32 = (): number => {
    const v = buffer.readInt32BE(pos)
    pos += 4
    return v
  }
  const readI64 = (): bigint => {
    const v = buffer.readBigInt64BE(pos)
    pos += 8
    return v
  }
  const readF32 = (): number => {
    const v = buffer.readFloatBE(pos)
    pos += 4
    return v
  }
  const readF64 = (): number => {
    const v = buffer.readDoubleBE(pos)
    pos += 8
    return v
  }
  const readStr = (): string => {
    const len = readU16()
    const s = buffer.toString('utf8', pos, pos + len)
    pos += len
    return s
  }
  const readPayload = (type: number): NbtValue => {
    switch (type) {
      case 1:
        return readByte()
      case 2:
        return readI16()
      case 3:
        return readI32()
      case 4:
        return readI64()
      case 5:
        return readF32()
      case 6:
        return readF64()
      case 7: {
        const len = readI32()
        const arr = buffer.subarray(pos, pos + len)
        pos += len
        return Array.from(arr)
      }
      case 8:
        return readStr()
      case 9: {
        const itemType = readU8()
        const len = readI32()
        const arr: NbtValue[] = []
        for (let i = 0; i < len; i++) arr.push(readPayload(itemType))
        return arr
      }
      case 10: {
        const obj: { [key: string]: NbtValue } = {}
        while (true) {
          const t = readU8()
          if (t === 0) break
          const name = readStr()
          obj[name] = readPayload(t)
        }
        return obj
      }
      case 11: {
        const len = readI32()
        const arr: number[] = []
        for (let i = 0; i < len; i++) arr.push(readI32())
        return arr
      }
      case 12: {
        const len = readI32()
        const arr: bigint[] = []
        for (let i = 0; i < len; i++) arr.push(readI64())
        return arr as unknown as NbtValue[]
      }
      default:
        throw new Error(`未知 NBT 类型 ${type}`)
    }
  }
  const readByte = (): number => {
    const v = buffer.readInt8(pos)
    pos += 1
    return v
  }

  const rootType = readU8()
  if (rootType !== 10) throw new Error('level.dat 根标签不是复合标签')
  readStr() // 根名称
  const value = readPayload(10) as { [key: string]: NbtValue }
  return { tag: { type: 10, value }, end: pos }
}

export function readLevelDat(file: string): {
  levelName: string
  versionName: string
  lastPlayed: number
  gameMode?: string
  cheats?: boolean
  icon?: string
  sizeOnDisk?: number
} | null {
  try {
    const raw = fs.readFileSync(file)
    const data = zlib.gunzipSync(raw)
    const { tag } = parseNbt(data)
    const root = tag.value as Record<string, NbtValue>
    const d = (root.Data ?? {}) as Record<string, NbtValue>
    const version = (d.Version ?? {}) as Record<string, NbtValue>
    const difficulty = d.Difficulty
    const gameType = typeof d.GameType === 'number' ? d.GameType : undefined
    const modes = ['生存', '创造', '冒险', '旁观']
    return {
      levelName: typeof d.LevelName === 'string' ? d.LevelName : path.basename(path.dirname(file)),
      versionName: typeof version.Name === 'string' ? version.Name : '未知',
      lastPlayed: typeof d.LastPlayed === 'bigint' ? Number(d.LastPlayed) : Number(d.LastPlayed ?? 0),
      gameMode: gameType !== undefined ? modes[gameType] : undefined,
      cheats: d.allowCommands === 1,
      sizeOnDisk: typeof d.SizeOnDisk === 'bigint' ? Number(d.SizeOnDisk) : undefined
    }
  } catch {
    return null
  }
}

export function dirSize(dir: string): number {
  let total = 0
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) total += dirSize(p)
      else if (ent.isFile()) total += fs.statSync(p).size
    }
  } catch {
    /* ignore */
  }
  return total
}

/** 异步版目录大小：大存档（几百 MB）不会再阻塞主进程事件循环 */
export async function dirSizeAsync(dir: string): Promise<number> {
  let total = 0
  try {
    const ents = await fsp.readdir(dir, { withFileTypes: true })
    for (const ent of ents) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) total += await dirSizeAsync(p)
      else if (ent.isFile()) total += (await fsp.stat(p)).size
    }
  } catch {
    /* ignore */
  }
  return total
}
