import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import AdmZip from 'adm-zip'
import { isMirrorBadStatus, mirrorUrl, noteSourceFail, noteSourceOk, penalizeMirror, sourceCandidates, sourceSpeed } from './http'
import { store } from '../store'
import { log } from '../log'
import { RGL_UA } from './ua'

export interface DownloadItem {
  url: string
  dest: string
  sha1?: string
  size?: number
  /** 允许失败：资源文件、个别已被 Mojang 下架的库，缺了不阻断整个安装 */
  optional?: boolean
  /** 下载后需要执行的额外动作（例如解压 natives） */
  meta?: unknown
}

export interface DownloadProgress {
  done: number
  total: number
  bytes: number
  totalBytes: number
  current: string
  /** 近几秒的平均速度（字节/秒），界面用来显示 MB/s */
  speed?: number
}

export function sha1File(file: string): Promise<string> {
  const hash = createHash('sha1')
  return pipeline(fs.createReadStream(file), hash).then(() => hash.digest('hex'))
}

/** 速度显示：小于 1KB/s 给 KB/s，避免出现 0.0 MB/s */
export function fmtSpeed(bps: number | undefined): string {
  if (!bps || bps <= 0) return ''
  if (bps >= 1024 * 1024) return `${(bps / 1048576).toFixed(1)} MB/s`
  return `${Math.max(1, Math.round(bps / 1024))} KB/s`
}

/**
 * 按设置里的「下载并发数」换算实际连接数。资源文件是几十 KB 的小文件，
 * 瓶颈在往返延迟，并发越高越快（HMCL 也是几十路），所以这类给 2 倍。
 */
export function downloadConcurrency(multiplier = 1): number {
  const base = Number(store.settings.concurrency) || 32
  return Math.max(4, Math.min(160, Math.round(base * multiplier)))
}

async function fileOk(item: DownloadItem): Promise<boolean> {
  try {
    const st = await fsp.stat(item.dest)
    if (item.size && st.size !== item.size) return false
    if (!item.sha1) return st.size > 0
    return (await sha1File(item.dest)) === item.sha1
  } catch {
    return false
  }
}

export class Downloader {
  private aborted = false
  /** 当前的活跃连接数上限（遇 429 会自动降，之后慢慢回升） */
  private limit = 0
  private inFlight = 0
  private samples: { t: number; bytes: number }[] = []

  constructor(
    private opts: {
      concurrency?: number
      onProgress?: (p: DownloadProgress) => void
      label?: string
    } = {}
  ) {}

  abort(): void {
    this.aborted = true
  }

  /** 限速：并发打满时镜像/官方都会 429，减半后过 20 秒无 429 再逐格回升 */
  private throttle(): void {
    const next = Math.max(4, Math.floor(this.limit / 2))
    if (next < this.limit) {
      this.limit = next
      this.lastThrottleAt = Date.now()
      log.warn(`下载被限流（429），并发降到 ${this.limit}`)
    }
  }

  private lastThrottleAt = 0

  private speed(): number {
    const now = Date.now()
    this.samples.push({ t: now, bytes: this.bytesNow })
    while (this.samples.length > 2 && now - this.samples[0].t > 3000) this.samples.shift()
    const first = this.samples[0]
    const dt = now - first.t
    if (dt < 400) return 0
    return Math.max(0, (this.bytesNow - first.bytes) / (dt / 1000))
  }

  private bytesNow = 0

  async run(items: DownloadItem[]): Promise<{ downloaded: number; skipped: number; failed: { dest: string; url: string; error: string }[] }> {
    const concurrency = Math.max(1, this.opts.concurrency ?? 16)
    this.limit = concurrency
    const total = items.length
    const totalBytes = items.reduce((s, i) => s + (i.size ?? 0), 0)
    let done = 0
    let bytes = 0
    let downloaded = 0
    let skipped = 0
    let cursor = 0
    let lastEmit = 0
    const failed: { dest: string; url: string; error: string }[] = []

    const emit = (current: string, force = false) => {
      const now = Date.now()
      if (!force && now - lastEmit < 120) return
      lastEmit = now
      this.opts.onProgress?.({
        done,
        total,
        bytes,
        totalBytes,
        current,
        speed: this.speed()
      })
    }

    const worker = async (): Promise<void> => {
      while (true) {
        if (this.aborted) return
        // 超出当前允许的连接数就先等一下，避免 429 时所有 worker 还在硬冲
        if (this.inFlight >= this.limit) {
          await new Promise((r) => setTimeout(r, 120))
          // 长时间没被限流就慢慢把并发加回去
          if (this.limit < concurrency && Date.now() - this.lastThrottleAt > 20_000) this.limit++
          continue
        }
        const idx = cursor++
        if (idx >= total) return
        const item = items[idx]
        this.inFlight++
        try {
          if (await fileOk(item)) {
            skipped++
            done++
            bytes += item.size ?? 0
            emit(item.dest)
            continue
          }
          await this.fetchOne(item)
          downloaded++
          done++
          bytes += item.size ?? 0
          this.bytesNow += item.size ?? 0
          emit(path.basename(item.dest))
        } catch (e) {
          const msg = String(e)
          // optional 资源、以及被 Mojang 下架的库（404）不阻断安装：记下来继续
          const harmless = item.optional || /HTTP 404/.test(msg)
          if (harmless) {
            log.warn('跳过下载', item.url, msg)
            failed.push({ dest: item.dest, url: item.url, error: msg })
            done++
            emit(path.basename(item.dest))
            continue
          }
          // 官方 CDN 会按 IP 限流（429）。这时候直接报错会让整个安装失败，
          // 退避几秒再单独重试这个文件即可，不需要重来整批。
          if (/HTTP 429/.test(msg)) {
            this.throttle()
            let recovered = false
            let lastMsg = msg
            for (let k = 0; k < 3 && !recovered && !this.aborted; k++) {
              await new Promise((r) => setTimeout(r, 4000 + k * 4000 + Math.random() * 1500))
              try {
                await this.fetchOne(item)
                recovered = true
              } catch (e2) {
                lastMsg = String(e2)
              }
            }
            if (recovered) {
              log.info('限流退避后下载成功', path.basename(item.dest))
              downloaded++
              done++
              bytes += item.size ?? 0
              this.bytesNow += item.size ?? 0
              emit(path.basename(item.dest))
              continue
            }
            log.error('下载失败（限流重试仍未成功）', item.url, lastMsg)
            throw new Error(`下载失败: ${path.basename(item.dest)} (${item.url}) - ${lastMsg}`)
          }
          log.error('下载失败', item.url, msg)
          throw new Error(`下载失败: ${path.basename(item.dest)} (${item.url}) - ${msg}`)
        } finally {
          this.inFlight--
        }
      }
    }

    emit(this.opts.label ?? '准备中', true)
    await this.warmup(items)
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(total, 1)) }, worker))
    emit('完成', true)
    if (this.aborted) throw new Error('已取消')
    return { downloaded, skipped, failed }
  }

  /**
   * 开跑前先给「镜像 / 官方」各测一小段：镜像有时候能连上但几乎不给数据，
   * 不预热的话前几十个文件都会耗在慢源上。只对批量任务做（几十个文件以上）。
   */
  private async warmup(items: DownloadItem[]): Promise<void> {
    if (items.length < 40 || this.aborted) return
    const sample = items.filter((i) => (i.size ?? 0) > 8 * 1024 && i.sha1).slice(0, 2)
    if (!sample.length) return
    const probe = async (url: string): Promise<void> => {
      const t0 = Date.now()
      try {
        const res = await fetch(url, {
          headers: { Range: 'bytes=0-65535', 'User-Agent': RGL_UA, 'Accept-Encoding': 'identity' },
          signal: AbortSignal.timeout(8000)
        })
        if (!res.ok && res.status !== 206) {
          noteSourceFail(url)
          return
        }
        const buf = Buffer.from(await res.arrayBuffer())
        noteSourceOk(url, buf.length, Math.max(1, Date.now() - t0))
      } catch {
        noteSourceFail(url)
      }
    }
    const tasks: Promise<void>[] = []
    for (const item of sample) {
      for (const url of sourceCandidates(item.url)) tasks.push(probe(url))
    }
    await Promise.all(tasks)
    const order = sourceCandidates(sample[0].url)
    log.info(
      '下载源测速：' +
        order
          .map((u) => {
            const host = (() => {
              try {
                return new URL(u).host
              } catch {
                return u
              }
            })()
            return `${host} ${(sourceSpeed(u) / 1024).toFixed(0)}KB/s`
          })
          .join(' / ')
    )
  }

  private async fetchOne(item: DownloadItem): Promise<void> {
    await fsp.mkdir(path.dirname(item.dest), { recursive: true })
    // 镜像失败时回退官方源（item.url 本身可能已经是镜像地址，所以两种顺序都试）
    const candidates = (): string[] => sourceCandidates(item.url)
    const urls = candidates()
    let lastErr: unknown
    for (let attempt = 0; attempt < 6; attempt++) {
      const list = candidates()
      const url = list[attempt % list.length]
      const isMirrorTarget = url !== item.url
      const tmp = `${item.dest}.part`
      try {
        // 客户端 jar、java 运行时这类大文件走分段下载，避免单连接被限速
        if ((item.size ?? 0) >= 3 * 1024 * 1024) {
          const ok = await downloadMultiPart(url, item.dest, {
            threads: (item.size ?? 0) >= 8 * 1024 * 1024 ? 10 : 6,
            minSize: 3 * 1024 * 1024,
            expectedSize: item.size,
            expectedSha1: item.sha1
          })
          if (ok) return
        }
        const startedAt = Date.now()
        const res = await fetch(url, {
          headers: { 'User-Agent': RGL_UA, Connection: 'keep-alive' },
          signal: AbortSignal.timeout(60_000)
        })
        if (isMirrorBadStatus(res.status) && isMirrorTarget) penalizeMirror()
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
        const expected = Number(res.headers.get('content-length') ?? 0)
        await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(tmp))
        // 连接中途断开时 pipeline 不一定报错，用实际大小兜底，避免留下半截 jar
        const actualSize = (await fsp.stat(tmp)).size
        // 记录这条源的实测速度：镜像「能连但不给数据」时靠它自动让位给官方
        noteSourceOk(url, actualSize, Date.now() - startedAt)
        if (expected && actualSize !== expected) {
          await fsp.rm(tmp, { force: true })
          throw new Error(`文件不完整 (${actualSize}/${expected} 字节)`)
        }
        if (item.size && actualSize !== item.size) {
          await fsp.rm(tmp, { force: true })
          throw new Error(`大小不符 (期望 ${item.size}, 实际 ${actualSize})`)
        }
        if (item.sha1) {
          const actual = await sha1File(tmp)
          if (actual !== item.sha1) {
            await fsp.rm(tmp, { force: true })
            throw new Error(`校验失败 (期望 ${item.sha1}, 实际 ${actual})`)
          }
        }
        await fsp.rename(tmp, item.dest)
        return
      } catch (e) {
        lastErr = e
        noteSourceFail(url)
        // 429 是限流不是故障：降并发 + 退避，别把镜像熔断掉（否则整批转官方源，官方也会 429）
        if (/HTTP 429/.test(String(e))) {
          slowDown()
          await fsp.rm(`${item.dest}.part`, { force: true }).catch(() => undefined)
          await new Promise((r) => setTimeout(r, Math.min(1500 * 2 ** attempt, 12_000)))
          continue
        }
        if (isMirrorTarget && /aborted|timeout|fetch failed|ECONN|ETIMEDOUT|HTTP 503/i.test(String(e))) {
          penalizeMirror()
        }
        await fsp.rm(`${item.dest}.part`, { force: true }).catch(() => undefined)
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1) + Math.random() * 300))
      }
    }
    throw lastErr ?? new Error('下载失败')
  }
}

/** 单文件下载（返回 Buffer） */
export async function fetchBuffer(url: string): Promise<Buffer> {
  const res = await fetch(mirrorUrl(url), { headers: { 'User-Agent': RGL_UA } })
  if (!res.ok) throw new Error(`HTTP ${res.status} @ ${url}`)
  return Buffer.from(await res.arrayBuffer())
}

/**
 * 压缩包完整性检查：有些 CDN 节点用 chunked 传输、不给 content-length，
 * 连接中途被掐断也不会报错，最后得到一个「头是 PK、中央目录被截断」的 zip，
 * 解压时报 ADM-ZIP: Invalid CEN header (bad signature)。
 * 这里读文件尾找中央目录结尾（EOCD），并核对目录偏移与大小是否都落在文件内。
 */
async function assertZipComplete(file: string): Promise<void> {
  const st = await fsp.stat(file)
  if (st.size < 22) throw new Error('压缩包不完整（文件过小）')
  const tailLen = Math.min(st.size, 66_000)
  const fd = await fsp.open(file, 'r')
  const buf = Buffer.alloc(tailLen)
  await fd.read(buf, 0, tailLen, st.size - tailLen)
  await fd.close()
  const idx = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (idx < 0) throw new Error('压缩包不完整（找不到中央目录结尾）')
  const cdSize = buf.readUInt32LE(idx + 12)
  const cdOffset = buf.readUInt32LE(idx + 16)
  // zip64 的这两个字段是 0xFFFFFFFF，交给上层库去处理
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) return
  const eocdPos = st.size - tailLen + idx
  if (cdOffset + cdSize > eocdPos) throw new Error('压缩包不完整（中央目录被截断）')
}

/**
 * 分段并发上限：Mojang / 镜像都会按 IP 限流（HTTP 429）。
 * 一旦观测到 429 就把上限减半，后续分段下载自动变慢；一段时间没再限流再慢慢加回来。
 */
let multiPartLimit = 10
let last429At = 0

export function multiPartCap(): number {
  return multiPartLimit
}

function slowDown(): void {
  last429At = Date.now()
  // 下限留 4：降到 2 时一个 20MB 的文件要等一分多钟，限流缓解后回升又太慢
  if (multiPartLimit > 4) {
    multiPartLimit = Math.max(4, Math.floor(multiPartLimit / 2))
    log.warn(`下载被限流（429），分段并发降到 ${multiPartLimit}`)
  }
}

setInterval(() => {
  if (multiPartLimit < 10 && Date.now() - last429At > 30_000) multiPartLimit = Math.min(10, multiPartLimit + 1)
}, 15_000).unref?.()

const UA = RGL_UA

/** 用 Range 探测服务器是否支持分段，并拿到真实大小 */
async function probeRanges(url: string): Promise<{ total: number; ranged: boolean }> {
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-0', 'User-Agent': UA, 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(20_000)
    })
    const cr = res.headers.get('content-range') ?? ''
    const len = Number(res.headers.get('content-length') ?? 0)
    try {
      await res.body?.cancel()
    } catch {
      /* ignore */
    }
    if (res.status === 206) {
      const m = /bytes 0-0\/(\d+)/i.exec(cr)
      if (m) return { total: Number(m[1]), ranged: true }
      if (len > 0) return { total: len, ranged: true }
    }
    if (res.ok && len > 0) return { total: len, ranged: false }
  } catch {
    /* ignore */
  }
  return { total: 0, ranged: false }
}

/**
 * 多线程分段下载：把文件切成若干段各开一条连接，最后合并。
 * 国内直连 Mojang/piston 经常被压到几十 KB/s，单连接下一个 8MB 的映射文件要几十分钟；
 * 分段后同一网络能跑满十几倍（实测 27KB/s → 1.7MB/s）。
 * 服务器不支持 Range 或文件太小时返回 false，交给调用方走单线程逻辑。
 */
export async function downloadMultiPart(
  url: string,
  dest: string,
  opts: {
    threads?: number
    onProgress?: (received: number, total: number) => void
    expectedSize?: number
    expectedSha1?: string
    deepZipValidation?: boolean
    minSize?: number
  } = {}
): Promise<boolean> {
  const probe = await probeRanges(url)
  const minSize = opts.minSize ?? 4 * 1024 * 1024
  if (!probe.ranged || probe.total < minSize) return false
  const total = probe.total
  const threads = Math.max(
    1,
    Math.min(opts.threads ?? 8, multiPartCap(), Math.ceil(total / (512 * 1024)))
  )
  if (threads < 2) return false

  const dir = `${dest}.mp`
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  await fsp.mkdir(dir, { recursive: true })
  const chunk = Math.ceil(total / threads)
  const have = new Array<number>(threads).fill(0)
  let lastEmit = 0
  const emit = (): void => {
    const now = Date.now()
    if (now - lastEmit < 150) return
    lastEmit = now
    opts.onProgress?.(have.reduce((a, b) => a + b, 0), total)
  }

  const onePart = async (i: number): Promise<void> => {
    const start = i * chunk
    const end = Math.min(total - 1, start + chunk - 1)
    const len = end - start + 1
    const file = path.join(dir, `p${i}`)
    let done = fs.existsSync(file) ? (await fsp.stat(file)).size : 0
    if (done > len) {
      await fsp.rm(file, { force: true })
      done = 0
    }
    have[i] = Math.min(done, len)
    if (done === len) return
    let lastErr: unknown
    for (let attempt = 0; attempt < 5; attempt++) {
      const ctrl = new AbortController()
      let stallTimer: NodeJS.Timeout | undefined
      const armStall = (): void => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = setTimeout(() => ctrl.abort(), 30_000)
      }
      let partAt = 0
      let partBytes = 0
      let limitedTries = 0
      try {
        armStall()
        partAt = Date.now()
        partBytes = done
        const res = await fetch(url, {
          headers: {
            Range: `bytes=${start + done}-${end}`,
            'User-Agent': UA,
            'Accept-Encoding': 'identity'
          },
          signal: ctrl.signal
        })
        if (res.status === 416 && done >= len) return
        if (res.status === 416) throw new Error('Range 被拒绝')
        if (res.status === 429) throw new Error('HTTP 429')
        if (isMirrorBadStatus(res.status)) penalizeMirror()
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
        const counter = new Transform({
          transform(c: Buffer, _e, cb) {
            done += c.length
            have[i] = Math.min(done, len)
            armStall()
            emit()
            cb(null, c)
          }
        })
        await pipeline(
          Readable.fromWeb(res.body as any),
          counter,
          fs.createWriteStream(file, { flags: 'a' })
        )
        if (done === len) {
          noteSourceOk(url, Math.max(0, done - partBytes), Math.max(1, Date.now() - partAt))
          emit()
          return
        }
        throw new Error(`分段不完整 (${done}/${len})`)
      } catch (e) {
        lastErr = e
        noteSourceFail(url)
        // 429 说明「同时开的连接太多」：把分段并发降下来，并指数退避，
        // 否则所有分段一起硬冲，只会一直 429。
        const limited = /HTTP 429/.test(String(e))
        if (limited) {
          slowDown()
          limitedTries++
          // 同一个源连续 429 两次就别再耗它了，直接交给上层换源（官方/镜像）
          if (limitedTries >= 2) throw lastErr
          await new Promise((r) => setTimeout(r, Math.min(800 * 2 ** attempt, 5000) + Math.random() * 400))
        } else {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
        }
      } finally {
        if (stallTimer) clearTimeout(stallTimer)
      }
    }
    throw lastErr ?? new Error('分段下载失败')
  }

  try {
    await Promise.all(Array.from({ length: threads }, (_, i) => onePart(i)))
    const merged = `${dest}.mp-build`
    await fsp.rm(merged, { force: true }).catch(() => undefined)
    for (let i = 0; i < threads; i++) {
      await pipeline(fs.createReadStream(path.join(dir, `p${i}`)), fs.createWriteStream(merged, { flags: i ? 'a' : 'w' }))
    }
    const size = (await fsp.stat(merged)).size
    if (size !== total) throw new Error(`分段合并后大小不符（${size}/${total}）`)
    if (opts.expectedSize && size !== opts.expectedSize) {
      throw new Error(`大小不符（期望 ${opts.expectedSize}，实际 ${size}）`)
    }
    if (/\.(jar|zip|mrpack)$/i.test(dest)) {
      const fd = await fsp.open(merged, 'r')
      const head = Buffer.alloc(2)
      await fd.read(head, 0, 2, 0)
      await fd.close()
      if (head.toString('latin1') !== 'PK') throw new Error('不是有效的压缩包')
      await assertZipComplete(merged)
      if (opts.deepZipValidation) assertZipReadable(merged)
    }
    if (opts.expectedSha1 && (await sha1File(merged)) !== opts.expectedSha1) {
      throw new Error('SHA-1 校验失败')
    }
    await fsp.rename(merged, dest)
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    opts.onProgress?.(total, total)
    log.info(`分段下载完成 ${path.basename(dest)}：${threads} 段 / ${(total / 1048576).toFixed(1)}MB`)
    return true
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    await fsp.rm(`${dest}.mp-build`, { force: true }).catch(() => undefined)
    throw e
  }
}

/**
 * 直接下载一个文件到目标路径（带进度回调）
 * 会校验 content-length，失败时换源重试；避免把半截 jar 当安装器用（那会报 Invalid or corrupt jarfile）
 */
export async function downloadFile(
  url: string | string[],
  dest: string,
  onProgress?: (received: number, total: number) => void,
  expectedSize?: number,
  deepZipValidation = false,
  expectedSha1?: string
): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  const inputUrls = Array.isArray(url) ? url : [url]
  // 每次重试都重新算候选：镜像被熔断后会自动切回官方源
  const targets = (): string[] => [...new Set(inputUrls.flatMap((item) => sourceCandidates(item)))]
  const urls = targets()
  if (!urls.length) throw new Error('下载地址为空')
  const tmp = `${dest}.part`

  // 已完成的文件直接复用；上次中断留下的 .part 则继续断点续传
  if (fs.existsSync(dest)) {
    try {
      const size = (await fsp.stat(dest)).size
      if ((!expectedSize || size === expectedSize) && size > 0) {
        if (/\.(jar|zip|mrpack)$/i.test(dest)) await assertZipComplete(dest)
        if (deepZipValidation) assertZipReadable(dest)
        if (expectedSha1 && (await sha1File(dest)) !== expectedSha1) throw new Error('SHA-1 校验失败')
        onProgress?.(size, expectedSize || size)
        return
      }
    } catch {
      // 已落盘但校验不通过，删掉重下
    }
    await fsp.rm(dest, { force: true })
  }

  let lastErr: unknown
  // 大文件优先分段下载：单连接被限速时能快十倍以上；不支持 Range 或失败再回退单线程
  if (process.env.RGL_NO_MULTIPART !== '1') {
    for (const target of urls) {
      try {
        const ok = await downloadMultiPart(target, dest, {
          onProgress,
          expectedSize,
          expectedSha1,
          deepZipValidation,
          // 安装器/模组这类几 MB 的文件也分段，别让它们卡在单连接上
          minSize: 1.5 * 1024 * 1024,
          threads: Math.max(4, Math.min(16, downloadConcurrency() / 2))
        })
        if (ok) return
      } catch (e) {
        log.warn('分段下载失败，回退单线程', target, String(e))
      }
    }
  }
  const attempts = Math.max(6, urls.length * 2)
  for (let attempt = 0; attempt < attempts; attempt++) {
    const candidates = targets()
    const target = candidates[attempt % candidates.length]
    const isMirrorTarget = !inputUrls.includes(target)
    const ctrl = new AbortController()
    let stallTimer: NodeJS.Timeout | undefined
    let completed = false
    let expectedTotal = expectedSize ?? 0
    const armStall = (ms: number): void => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => ctrl.abort(), ms)
    }
    try {
      let start = fs.existsSync(tmp) ? (await fsp.stat(tmp)).size : 0
      if (expectedSize && start > expectedSize) {
        await fsp.rm(tmp, { force: true })
        start = 0
      }
      const headers: Record<string, string> = {
        'User-Agent': RGL_UA,
        'Accept-Encoding': 'identity'
      }
      if (start > 0) headers.Range = `bytes=${start}-`
      // 连接与响应头阶段也计入停滞超时，不能等收到第一个字节后才开始计时
      armStall(35_000)
      const singleAt = Date.now()
      const res = await fetch(target, { headers, signal: ctrl.signal })
      if (process.env.RGL_DEBUG_DOWNLOAD) {
        log.info(
          `下载响应 ${path.basename(dest)} 第${attempt + 1}次 start=${start} status=${res.status} ` +
            `length=${res.headers.get('content-length') ?? '-'} range=${res.headers.get('content-range') ?? '-'}`
        )
      }
      // 文件刚好已下完时，部分 CDN 会对 Range 返回 416，直接进入校验
      if (res.status === 416 && expectedSize && start === expectedSize) {
        completed = true
      } else {
        if (isMirrorBadStatus(res.status) && isMirrorTarget) penalizeMirror()
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} @ ${target}`)
        const resumed = res.status === 206 && start > 0
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(res.headers.get('content-range') ?? '')
        if (resumed && (!range || Number(range[1]) !== start)) {
          throw new Error(`CDN 返回了错误的 Range 起点（请求 ${start}，响应 ${range?.[1] ?? '无'}）`)
        }
        if (!resumed) start = 0
        expectedTotal = Number(range?.[3] ?? 0) || expectedSize || start + Number(res.headers.get('content-length') ?? 0)
        let received = start
        onProgress?.(received, expectedTotal)
        const body = Readable.fromWeb(res.body as any)
        // 进度统计必须放在管道内部。额外给 body 挂 data 监听会让流提前进入
        // flowing 状态，Electron 界面繁忙时可能出现缺块/重块，最终 zip 字节错位。
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            received += chunk.length
            armStall(35_000)
            onProgress?.(received, expectedTotal)
            callback(null, chunk)
          }
        })
        await pipeline(body, counter, fs.createWriteStream(tmp, { flags: resumed ? 'a' : 'w' }))
        noteSourceOk(target, Math.max(0, received - start), Math.max(1, Date.now() - singleAt))
        completed = true
      }

      const actual = (await fsp.stat(tmp)).size
      if (expectedTotal && actual !== expectedTotal) {
        throw new Error(`文件不完整 (${actual}/${expectedTotal} 字节)`)
      }
      if (expectedSize && actual !== expectedSize) {
        throw new Error(`文件不完整 (${actual}/${expectedSize} 字节)`)
      }
      if (actual === 0) throw new Error('文件为空')
      if (/\.(jar|zip|mrpack)$/i.test(dest)) {
        const fd = await fsp.open(tmp, 'r')
        const head = Buffer.alloc(2)
        await fd.read(head, 0, 2, 0)
        await fd.close()
        if (head.toString('latin1') !== 'PK') throw new Error('不是有效的压缩包')
        await assertZipComplete(tmp)
        if (deepZipValidation) assertZipReadable(tmp)
      }
      if (expectedSha1) {
        const actualSha1 = await sha1File(tmp)
        if (actualSha1 !== expectedSha1) throw new Error(`SHA-1 校验失败（期望 ${expectedSha1}，实际 ${actualSha1}）`)
      }
      await fsp.rename(tmp, dest)
      return
    } catch (e) {
      lastErr = e
      noteSourceFail(target)
      log.warn(`下载重试(${attempt + 1}/${attempts})`, target, String(e))
      // 镜像连接被挂住/超时也要熔断，否则整批文件都在这条源上等超时
      if (isMirrorTarget && /aborted|timeout|fetch failed|ECONN|ETIMEDOUT/i.test(String(e))) {
        penalizeMirror()
      }
      if (process.env.RGL_DEBUG_DOWNLOAD && fs.existsSync(tmp)) {
        await fsp.copyFile(tmp, `${dest}.debug-${attempt + 1}`).catch(() => undefined)
      }
      // 网络中断时保留半文件供下次续传；完整文件校验失败则必须删掉，避免坏档循环复用
      try {
        const partial = fs.existsSync(tmp) ? (await fsp.stat(tmp)).size : 0
        const completeSize = expectedTotal
          ? partial >= expectedTotal
          : expectedSize
            ? partial >= expectedSize
            : completed
        if (completeSize) await fsp.rm(tmp, { force: true })
      } catch {
        /* ignore */
      }
      // 429 是限流而不是文件损坏，退避久一点再试，别把它当网络故障猛冲
      const wait = /HTTP 429/.test(String(e)) ? Math.min(2000 * (attempt + 1), 10_000) : 500 * (attempt + 1)
      await new Promise((r) => setTimeout(r, wait))
    } finally {
      if (stallTimer) clearTimeout(stallTimer)
    }
  }
  throw lastErr ?? new Error('下载失败')
}

/** 逐个读取压缩包条目，强制完成解压与 CRC 校验；能拦住“大小正确但内容损坏”的包 */
export function assertZipReadable(file: string): void {
  const zip = new AdmZip(file)
  for (const entry of zip.getEntries()) {
    if (!entry.isDirectory) entry.getData()
  }
}
