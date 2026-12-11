import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import { downloadFile, downloadMultiPart, downloadConcurrency } from './downloader'
import { RGL_UA } from './ua'
import { log } from '../log'
import type { ActiveDownload } from '../../shared/types'

/**
 * 设置页「下载」栏里的通用文件下载：
 * - http/https：先探测大小，够大就走多通道切片（并发取启动器设置），否则单流
 * - magnet：交给 WebTorrent（种子里的文件落到目标目录）
 * 进度统一走 report()，最终进左下角下载面板，展开能看到每条连接走哪个源、多快。
 */

export interface FileDlUpdate {
  percent: number
  message: string
  speed?: number
  active?: ActiveDownload[]
}

/** 正在跑的任务：key = taskId，用来取消 */
const running = new Map<string, { cancel: () => void }>()
/** 惰性创建的 BT 客户端（只在第一次下磁力时加载，避免拖慢启动） */
let torrentClient: any = null

function getTorrentClient(): any {
  if (torrentClient) return torrentClient
  // webtorrent 是 CJS 包，运行时 require，构建时不当依赖分析
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const WebTorrent = require('webtorrent')
  torrentClient = new WebTorrent()
  torrentClient.on('error', (e: unknown) => log.warn('BT 客户端错误', String(e)))
  return torrentClient
}

export function defaultDownloadDir(): string {
  try {
    return app.getPath('downloads')
  } catch {
    return app.getPath('home')
  }
}

function safeName(name: string): string {
  const clean = name.replace(/[\\/:*?"<>|]/g, '_').trim()
  return clean && clean !== '.' && clean !== '..' ? clean.slice(0, 120) : `download-${Date.now()}`
}

function nameFromUrl(u: string): string {
  try {
    const url = new URL(u)
    const base = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '')
    return safeName(base || `download-${Date.now()}`)
  } catch {
    return `download-${Date.now()}`
  }
}

/** 目标目录里挑一个不覆盖已有文件的文件名 */
async function uniqueDest(dir: string, name: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true })
  const ext = path.extname(name)
  const stem = path.basename(name, ext)
  let dest = path.join(dir, name)
  let i = 1
  while (fs.existsSync(dest)) {
    dest = path.join(dir, `${stem}(${i++})${ext}`)
  }
  return dest
}

async function probeSize(url: string): Promise<number> {
  try {
    const res = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': RGL_UA } })
    const len = Number(res.headers.get('content-length') ?? 0)
    if (res.ok && len > 0) return len
  } catch {
    /* 有些源不支持 HEAD，退回 Range 探测 */
  }
  try {
    const res = await fetch(url, { headers: { 'User-Agent': RGL_UA, Range: 'bytes=0-0' } })
    const range = res.headers.get('content-range')
    const m = range?.match(/\/(\d+)$/)
    if (m) return Number(m[1])
    const len = Number(res.headers.get('content-length') ?? 0)
    if (res.ok && len > 0) return len
  } catch {
    /* 探测失败就交给下载器自己判断 */
  }
  return 0
}

/** 计算实时速度的采样器 */
function makeSpeed() {
  let lastT = Date.now()
  let lastB = 0
  let speed = 0
  return (bytes: number): number => {
    const now = Date.now()
    const dt = now - lastT
    if (dt > 400) {
      const inst = ((bytes - lastB) / dt) * 1000
      speed = speed ? speed * 0.6 + inst * 0.4 : inst
      lastT = now
      lastB = bytes
    }
    return Math.max(0, speed)
  }
}

async function downloadHttp(taskId: string, url: string, dir: string, report: (u: FileDlUpdate) => void): Promise<string> {
  const name = nameFromUrl(url)
  const dest = await uniqueDest(dir, name)
  const size = await probeSize(url)
  const speedOf = makeSpeed()
  const threads = Math.min(32, downloadConcurrency())

  // 每条连接的实时明细：哪个源、哪一段、已收多少、多快
  const conns = new Map<string, { name: string; host: string; bytes: number; total: number; speed: number; lastB: number; lastT: number; part: boolean }>()
  const snapshot = (): ActiveDownload[] => {
    const now = Date.now()
    const out: ActiveDownload[] = []
    for (const c of conns.values()) {
      const dt = now - c.lastT
      if (dt > 300) {
        const inst = ((c.bytes - c.lastB) / dt) * 1000
        c.speed = c.speed ? c.speed * 0.5 + inst * 0.5 : inst
        c.lastB = c.bytes
        c.lastT = now
      }
      out.push({ name: c.name, host: c.host, bytes: c.bytes, total: c.total, speed: Math.max(0, c.speed), part: c.part })
    }
    return out.sort((a, b) => b.speed - a.speed)
  }

  let cancelled = false
  running.set(taskId, { cancel: () => (cancelled = true) })

  const onProgress = (received: number, total: number): void => {
    if (cancelled) throw new Error('已取消')
    const pct = total > 0 ? Math.min(1, received / total) : 0
    report({
      percent: pct,
      message: `${name} · ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`,
      speed: speedOf(received),
      active: snapshot()
    })
  }

  const multiOk = await downloadMultiPart([url], dest, {
    threads,
    expectedSize: size || undefined,
    label: name,
    onProgress,
    onConn: {
      begin: (c) => {
        const key = `${c.name}@${Date.now()}-${Math.random()}`
        conns.set(key, {
          name: c.name,
          host: c.host,
          bytes: c.bytes ?? 0,
          total: c.total ?? 0,
          speed: 0,
          lastB: c.bytes ?? 0,
          lastT: Date.now(),
          part: Boolean(c.part)
        })
        return key
      },
      bytes: (key, n) => {
        const c = conns.get(key)
        if (c) c.bytes = n
      },
      end: (key) => conns.delete(key)
    }
  }).catch((e) => {
    log.warn('切片下载失败，回退单流', String(e))
    return false
  })

  if (!multiOk) {
    const singleKey = `single-${Date.now()}`
    conns.set(singleKey, {
      name,
      host: (() => {
        try {
          return new URL(url).host
        } catch {
          return url
        }
      })(),
      bytes: 0,
      total: size,
      speed: 0,
      lastB: 0,
      lastT: Date.now(),
      part: false
    })
    await downloadFile(url, dest, (received, total) => {
      const c = conns.get(singleKey)
      if (c) c.bytes = received
      onProgress(received, total || size)
    }, size || undefined)
    conns.delete(singleKey)
  }

  running.delete(taskId)
  return dest
}

async function downloadMagnet(
  taskId: string,
  magnet: string,
  dir: string,
  report: (u: FileDlUpdate) => void
): Promise<string> {
  await fsp.mkdir(dir, { recursive: true })
  const client = getTorrentClient()

  return new Promise<string>((resolve, reject) => {
    let done = false
    let timer: NodeJS.Timeout | undefined
    const torrent: any = client.add(magnet, { path: dir })

    running.set(taskId, {
      cancel: () => {
        done = true
        if (timer) clearInterval(timer)
        try {
          torrent.destroy()
        } catch {
          /* ignore */
        }
        reject(new Error('已取消'))
      }
    })

    const tick = (): void => {
      if (done) return
      const name = torrent.name || '磁力任务'
      const total = torrent.length ?? 0
      const got = torrent.downloaded ?? 0
      const active: ActiveDownload[] = (torrent.wires ?? []).slice(0, 40).map((w: any, i: number) => ({
        name: `${name} · 连接 ${i + 1}`,
        host: w.remoteAddress ? `${w.remoteAddress}:${w.remotePort}` : 'peer',
        bytes: 0,
        total: 0,
        speed: (w.downloadSpeed?.() ?? 0) as number,
        part: true
      }))
      report({
        percent: total ? Math.min(1, got / total) : 0,
        message: `${name} · ${(got / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB · ${torrent.numPeers ?? 0} 个节点`,
        speed: torrent.downloadSpeed ?? 0,
        active
      })
    }
    timer = setInterval(tick, 800)
    tick()

    torrent.on('done', () => {
      done = true
      if (timer) clearInterval(timer)
      running.delete(taskId)
      // 单文件种子直接给文件路径，多文件给目录
      const files: any[] = torrent.files ?? []
      if (files.length === 1) resolve(path.join(torrent.path ?? dir, files[0].path))
      else resolve(torrent.path ?? dir)
      setTimeout(() => {
        try {
          client.remove(torrent)
        } catch {
          /* ignore */
        }
      }, 1000)
    })
    torrent.on('error', (e: unknown) => {
      done = true
      if (timer) clearInterval(timer)
      running.delete(taskId)
      reject(new Error(`磁力下载失败：${String((e as Error)?.message ?? e)}`))
    })
  })
}

/** 统一下载入口：按链接协议分流 */
export async function downloadAny(
  taskId: string,
  input: string,
  dir: string,
  report: (u: FileDlUpdate) => void
): Promise<string> {
  const url = input.trim()
  if (!url) throw new Error('请填写下载链接')
  if (/^magnet:\?/i.test(url)) return downloadMagnet(taskId, url, dir, report)
  if (!/^https?:\/\//i.test(url)) throw new Error('只支持 http / https / 磁力链接')
  try {
    return await downloadHttp(taskId, url, dir, report)
  } finally {
    running.delete(taskId)
  }
}

export function cancelFileDownload(taskId: string): boolean {
  const job = running.get(taskId)
  if (!job) return false
  job.cancel()
  return true
}
