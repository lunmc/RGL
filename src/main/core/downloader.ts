import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import AdmZip from 'adm-zip'
import {
  candidateWeight,
  isMirrorBadStatus,
  mirrorUrl,
  noteSourceFail,
  noteSourceOk,
  penalizeMirror,
  sourceCandidates,
  sourceSpeed,
  spreadCandidates
} from './http'
import { store } from '../store'
import { log } from '../log'
import { RGL_UA } from './ua'
import type { ActiveDownload } from '../../shared/types'

export interface DownloadItem {
  url: string
  dest: string
  sha1?: string
  size?: number
  /** 界面上显示的友好名字（资源对象名、库坐标等）；缺省用文件名 */
  label?: string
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
  /** 正在进行的连接明细（文件/分段 + 源 + 实时速度），界面展开后能看到 */
  active?: ActiveDownload[]
}

/** 一条正在跑的连接（下载器内部统计用） */
interface ConnRec {
  name: string
  host: string
  part: boolean
  bytes: number
  total: number
  /** 上一次采样时的字节与时间，用来算实时速度 */
  lastB: number
  lastT: number
  speed: number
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
  const base = Number(store.settings.concurrency) || 80
  return Math.max(4, Math.min(160, Math.round(base * multiplier)))
}

/** 取 URL 的主机名，界面里用来显示「这个文件走的是哪个源」 */
function hostOf(u: string): string {
  try {
    return new URL(u).host
  } catch {
    return u
  }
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
  /** 小文件分摊到多源时的轮转计数 */
  private rr = 0
  private samples: { t: number; bytes: number }[] = []

  constructor(
    private opts: {
      concurrency?: number
      onProgress?: (p: DownloadProgress) => void
      label?: string
      /** 允许个别文件失败（资源类）：失败只记录，不打断整批 */
      softFail?: boolean
      /** 第一轮失败的文件自动换源再拉一遍（最后官方源兜底） */
      retryFailed?: boolean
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

  /** 正在跑的连接：key → 统计记录（界面展开后靠它显示「哪个文件 / 哪一段走哪个源、多快」） */
  private conns = new Map<string, ConnRec>()
  private connSeq = 0
  /** 定时把连接明细推给界面的回调，pass() 里挂上 */
  private liveEmit: ((cur: string) => void) | null = null
  private liveCur = '下载中'

  /** 开始记录一条连接 */
  connBegin(info: {
    name: string
    host: string
    part?: boolean
    bytes?: number
    total?: number
  }): string {
    const key = `c${++this.connSeq}`
    const now = Date.now()
    this.conns.set(key, {
      name: info.name,
      host: info.host,
      part: Boolean(info.part),
      bytes: info.bytes ?? 0,
      total: info.total ?? 0,
      lastB: info.bytes ?? 0,
      lastT: now,
      speed: 0
    })
    return key
  }

  /** 更新这条连接已收字节 */
  connBytes(key: string, bytes: number): void {
    const r = this.conns.get(key)
    if (r) r.bytes = bytes
  }

  /** 连接结束（下完、换源、失败都走这里） */
  connEnd(key: string): void {
    this.conns.delete(key)
  }

  /** 当前连接明细快照：速度按与上次采样的差值算，再平滑一下避免数字乱跳 */
  private connSnapshot(): ActiveDownload[] {
    const now = Date.now()
    const out: ActiveDownload[] = []
    for (const r of this.conns.values()) {
      const dt = now - r.lastT
      if (dt > 250) {
        const inst = ((r.bytes - r.lastB) / dt) * 1000
        r.speed = r.speed ? r.speed * 0.5 + inst * 0.5 : inst
        r.lastB = r.bytes
        r.lastT = now
      }
      out.push({
        name: r.name,
        host: r.host,
        bytes: r.bytes,
        total: r.total,
        speed: Math.max(0, r.speed),
        part: r.part
      })
    }
    return out.sort((a, b) => b.speed - a.speed).slice(0, 40)
  }

  async run(
    items: DownloadItem[]
  ): Promise<{ downloaded: number; skipped: number; failed: { dest: string; url: string; error: string }[] }> {
    const total = items.length
    const ctx = {
      done: 0,
      bytes: 0,
      total,
      totalBytes: items.reduce((s, i) => s + (i.size ?? 0), 0)
    }
    const first = await this.pass(items, ctx, true)
    let downloaded = first.downloaded
    let skipped = first.skipped
    let failed = first.failed
    // 第二轮：第一轮没下到的（多半是某个源对这几个文件限流、或者一直「能连但不给数据」）
    // 统统换源再拉一遍，镜像都不行时队尾还有官方源兜底。这是「最后校验 + 补下载」那一步。
    if (!this.aborted && failed.length && this.opts.retryFailed) {
      log.warn(`${failed.length} 个文件第一轮没下到，换源重试`)
      // 轮转指针错开一格，第二轮会先挑别的源
      this.rr += 1
      const second = await this.pass(
        failed.map((f) => f.item),
        { ...ctx, done: first.done, bytes: first.bytes },
        false
      )
      downloaded += second.downloaded
      skipped += second.skipped
      failed = second.failed
    }
    if (this.aborted) throw new Error('已取消')
    return { downloaded, skipped, failed: failed.map((f) => f.info) }
  }

  private async pass(
    items: DownloadItem[],
    ctx: { done: number; bytes: number; total: number; totalBytes: number },
    firstPass: boolean
  ): Promise<{
    downloaded: number
    skipped: number
    done: number
    bytes: number
    failed: { item: DownloadItem; info: { dest: string; url: string; error: string } }[]
  }> {
    const concurrency = Math.max(1, this.opts.concurrency ?? 16)
    this.limit = concurrency
    this.inFlight = 0
    // count 是本轮队列长度；进度仍按整批的 total 报，第二轮补下载时进度条不会跳回 0
    const count = items.length
    let done = ctx.done
    let bytes = ctx.bytes
    let downloaded = 0
    let skipped = 0
    let cursor = 0
    let lastEmit = 0
    const failed: { item: DownloadItem; info: { dest: string; url: string; error: string } }[] = []
    const record = (item: DownloadItem, error: string): void => {
      failed.push({ item, info: { dest: item.dest, url: item.url, error } })
    }

    const emit = (current: string, force = false) => {
      const now = Date.now()
      if (!force && now - lastEmit < 120) return
      lastEmit = now
      if (current) this.liveCur = current
      this.opts.onProgress?.({
        done: Math.min(ctx.total, done),
        total: ctx.total,
        bytes,
        totalBytes: ctx.totalBytes,
        current,
        speed: this.speed(),
        active: this.connSnapshot()
      })
    }
    // 文件都很大时，光靠「下完一个才报一次」界面会一格不动；
    // 这里每 600ms 主动推一次连接明细（哪个文件/分段、哪个源、多快）
    const liveTimer = setInterval(() => {
      if (this.conns.size) this.liveEmit?.(this.liveCur)
    }, 600)
    this.liveEmit = (cur) => emit(cur, true)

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
        if (idx >= count) return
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
            record(item, msg)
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
            if (this.opts.softFail) {
              // 资源这类缺了也能启动的东西：记下来，最后一轮换源补下载，不打断整批
              record(item, lastMsg)
              done++
              emit(path.basename(item.dest))
              continue
            }
            throw new Error(`下载失败: ${path.basename(item.dest)} (${item.url}) - ${lastMsg}`)
          }
          log.error('下载失败', item.url, msg)
          if (this.opts.softFail) {
            record(item, msg)
            done++
            emit(path.basename(item.dest))
            continue
          }
          throw new Error(`下载失败: ${path.basename(item.dest)} (${item.url}) - ${msg}`)
        } finally {
          this.inFlight--
        }
      }
    }

    emit(this.opts.label ?? '准备中', true)
    // 预热只做一次：第二轮重试时测速数据已经有了，再测一遍纯属浪费
    if (firstPass) await this.warmup(items)
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(count, 1)) }, worker))
    } finally {
      clearInterval(liveTimer)
      this.liveEmit = null
      this.conns.clear()
    }
    emit('完成', true)
    return { downloaded, skipped, failed, done, bytes }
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
          headers: { Range: 'bytes=0-1048575', 'User-Agent': RGL_UA, 'Accept-Encoding': 'identity' },
          signal: AbortSignal.timeout(8000)
        })
        if (!res.ok && res.status !== 206) {
          noteSourceFail(url)
          return
        }
        const buf = Buffer.from(
          await Promise.race([
            res.arrayBuffer(),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('probe timeout')), 10_000))
          ])
        )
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
    // 镜像失败时回退官方源（item.url 本身可能已经是镜像地址，所以两种顺序都试）。
    // 首个源按权重轮转，让多个镜像同时分担小文件，而不是全压在最快的那个上。
    const candidates = (): string[] => {
      const healthy = spreadCandidates(item.url)
      if (healthy.length <= 1) return sourceCandidates(item.url)
      const slots: string[] = []
      for (const u of healthy) {
        const w = candidateWeight(u)
        for (let k = 0; k < w; k++) slots.push(u)
      }
      const first = slots[this.rr++ % slots.length]
      // 健康的源排前面轮转，但官方源等「刚才失败过、被暂时剔除」的候选也要留在队尾兜底，
      // 否则镜像全部 403 时就没得换了
      const rest = healthy.filter((u) => u !== first)
      const tailOnly = sourceCandidates(item.url).filter((u) => u !== first && !rest.includes(u))
      return [first, ...rest, ...tailOnly]
    }
    const urls = candidates()
    let lastErr: unknown
    // 单个文件的总时限：某些源会对个别文件一直返错/挂住，不能让它们无限重试把整批拖死。
    // 但这个时限要按体积放大——16MB 的音乐在慢源上本来就要几十秒到两分钟，
    // 统一 150s 会让大文件永远差最后几 MB，最后报「资源少一个」。
    const sizeMb = (item.size ?? 0) / 1048576
    const deadline = Date.now() + Math.min(600_000, Math.max(150_000, sizeMb * 22_000))
    for (let attempt = 0; attempt < 6; attempt++) {
      if (Date.now() > deadline) {
        log.warn('单文件下载超时，先跳过', item.url, String(lastErr ?? ''))
        break
      }
      const list = candidates()
      const url = list[attempt % list.length]
      const isMirrorTarget = url !== item.url
      const tmp = `${item.dest}.part`
      try {
        // 客户端 jar、安装器、库这类大文件走分段下载，避免单连接被限速；
        // 分段会同时用多个镜像，单段失败自动换源，最后统一校验。
        // 大体积音频（16MB 的背景音乐）同样吃单连接限速，也让它分段；
        // 小文件仍走单线程 + 断点续传（分段在慢源上反复重连反而更慢）。
        const bigAudio = (item.size ?? 0) >= 10 * 1024 * 1024 && !item.dest.endsWith('.part')
        if (
          ((item.size ?? 0) >= 8 * 1024 * 1024 && /\.(jar|zip|mrpack)$/i.test(item.dest)) ||
          bigAudio
        ) {
          const ok = await downloadMultiPart(list, item.dest, {
            threads: (item.size ?? 0) >= 8 * 1024 * 1024 ? 10 : 6,
            minSize: bigAudio ? 10 * 1024 * 1024 : 8 * 1024 * 1024,
            expectedSize: item.size,
            expectedSha1: item.sha1,
            label: item.label,
            // 把每一段的真实连接登记进来，界面上能看到「段 3/10 走 mirror.hkmc.online 1.2MB/s」
            onConn: {
              begin: (c) => this.connBegin(c),
              bytes: (k, n) => this.connBytes(k, n),
              end: (k) => this.connEnd(k)
            }
          })
          if (ok) return
        }
        const startedAt = Date.now()
        // 别用「总时长 60s」的上限：慢源下 20MB 的文件本来就要两分钟，
        // 到点一掐就从头重下，永远下不完。改成「30 秒没有新数据才算卡死」。
        // 另外还得防「能连上、一滴一滴给数据」的源：十几秒才给 1KB 时上面的
        // 空闲判断永远不会触发（大小一直在变），安装就会卡在最后几个文件上
        // 一动不动。所以再加两条：单次尝试不超过这个文件剩下的时间预算，
        // 以及平均速度低于 20KB/s 就直接换源。
        const budgetLeft = Math.max(10_000, deadline - Date.now())
        // 断点续传：.part 已经有一部分就带 Range 接着下，别每次重来。
        const have = fs.existsSync(tmp) ? (await fsp.stat(tmp)).size : 0
        const ctrl = new AbortController()
        let lastByte = Date.now()
        let got = 0
        let liveBody: BodyInit | undefined
        const hardTimer = setTimeout(() => ctrl.abort(), budgetLeft)
        const guard = setInterval(() => {
          const idle = Date.now() - lastByte
          const elapsed = Date.now() - startedAt
          if (idle > 25_000 || (elapsed > 12_000 && got / (elapsed / 1000) < 20 * 1024)) {
            ctrl.abort()
            ;(liveBody as unknown as { cancel?: () => Promise<void> })?.cancel?.().catch(() => undefined)
          }
        }, 1_500)
            // 登记这条单流连接：界面上显示「jna-5.14.0.jar · resources.download.minecraft.net · 3.2MB/s」
            const self = this
            const connKey = this.connBegin({
              name: item.label ?? path.basename(item.dest),
              host: hostOf(url),
              part: false,
              bytes: have,
              total: item.size ?? 0
            })
        try {
          const res = await fetch(url, {
            headers: {
              'User-Agent': RGL_UA,
              Connection: 'keep-alive',
              ...(have > 0 ? { Range: `bytes=${have}-` } : {})
            },
            signal: ctrl.signal
          })
          if (isMirrorBadStatus(res.status) && isMirrorTarget) penalizeMirror()
          if (res.status === 416 && have > 0) {
            // 已经下满了，直接进入校验
          } else if (!res.ok || !res.body) {
            throw new Error(`HTTP ${res.status}`)
          } else {
            // 续传前先核对服务器给的区间：有的 CDN 收下 `Range: bytes=N-` 却从 0 开始
            // 回数据（或回了个别的区间），照旧 append 就会拼出一个更大的坏文件
            // （实测过：期望 724243 字节，落盘 1019723 = 724243 + 旧 .part）。
            if (res.status === 206) {
              const cr = res.headers.get('content-range') ?? ''
              const m = /bytes\s+(\d+)-/i.exec(cr)
              const gotStart = m ? Number(m[1]) : -1
              if (gotStart !== have) {
                await fsp.rm(tmp, { force: true }).catch(() => undefined)
                throw new Error(`Range 起点不符（请求 ${have}，响应 ${cr || '无'}）`)
              }
            }
            liveBody = res.body as unknown as BodyInit
            const expected = Number(res.headers.get('content-length') ?? 0) + (res.status === 206 ? have : 0)
            const ticker = new Transform({
              transform(chunk: Buffer, _e, cb) {
                lastByte = Date.now()
                got += chunk.length
                self.connBytes(connKey, have + got)
                cb(null, chunk)
              }
            })
            await pipeline(
              Readable.fromWeb(res.body as any),
              ticker,
              fs.createWriteStream(tmp, { flags: res.status === 206 ? 'a' : 'w' })
            )
            // 连接中途断开时 pipeline 不一定报错，用实际大小兜底，避免留下半截 jar
            const actualSize = (await fsp.stat(tmp)).size
            // 记录这条源的实测速度：镜像「能连但不给数据」时靠它自动让位给官方
            noteSourceOk(url, actualSize - have, Date.now() - startedAt)
            if (expected && actualSize !== expected) {
              throw new Error(`文件不完整 (${actualSize}/${expected} 字节)`)
            }
          }
          if (item.size && (await fsp.stat(tmp)).size !== item.size) {
            const bad = (await fsp.stat(tmp)).size
            // 大小对不上说明这份 .part 已经不可信了，留着下次续传只会一直对不上
            await fsp.rm(tmp, { force: true }).catch(() => undefined)
            throw new Error(`大小不符 (期望 ${item.size}, 实际 ${bad})`)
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
        } finally {
          clearInterval(guard)
          clearTimeout(hardTimer)
          self.connEnd(connKey)
        }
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
        // 保留 .part：下一轮换源或重试时可以带 Range 续传，别每次从 0 开始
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

/** 用 Range 探测服务器是否支持分段，并拿到真实大小（顺带测一小段速度） */
async function probeRanges(url: string): Promise<{ total: number; ranged: boolean }> {
  const t0 = Date.now()
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-524287', 'User-Agent': UA, 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(20_000)
    })
    const cr = res.headers.get('content-range') ?? ''
    const len = Number(res.headers.get('content-length') ?? 0)
    if (res.status === 206) {
      let bodyBytes = 0
      try {
        // arrayBuffer() 本身没有超时：源把响应头发回来后就不给数据时，
        // 这里会一直等下去（实测能把整个安装卡死）。用读超时兜住。
        const buf = Buffer.from(
          await Promise.race([
            res.arrayBuffer(),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('probe timeout')), 12_000))
          ])
        )
        bodyBytes = buf.length
      } catch {
        /* ignore */
      }
      if (bodyBytes > 0) noteSourceOk(url, bodyBytes, Math.max(1, Date.now() - t0))
      else {
        try {
          await res.body?.cancel()
        } catch {
          /* ignore */
        }
        noteSourceFail(url)
      }
      const m = /bytes \d+-\d+\/(\d+)/i.exec(cr)
      if (m) return { total: Number(m[1]), ranged: true }
      if (len > 0) return { total: len, ranged: true }
      return { total: 0, ranged: true }
    }
    try {
      await res.body?.cancel()
    } catch {
      /* ignore */
    }
    noteSourceFail(url)
    if (res.ok && len > 0) return { total: len, ranged: false }
  } catch {
    noteSourceFail(url)
  }
  return { total: 0, ranged: false }
}

/**
 * 多通道分段下载：把文件切成若干段，同时从「不同的镜像」各开连接拉一部分，
 * 最后合并并校验（大小 + SHA-1 + zip 完整性）。某段所在的镜像失败/限流时，
 * 这一段会换另一个镜像重下；全部镜像都不行时，官方源兜底。
 * 服务器不支持 Range 或文件太小时返回 false，交给调用方走单线程逻辑。
 */
export async function downloadMultiPart(
  urls: string | string[],
  dest: string,
  opts: {
    threads?: number
    onProgress?: (received: number, total: number) => void
    expectedSize?: number
    expectedSha1?: string
    deepZipValidation?: boolean
    minSize?: number
    /** 显示用名字（分段明细里带「段 3/10」） */
    label?: string
    /** 把每一段的真实连接登记给调用方（界面用来显示「哪一段走哪个源、多快」） */
    onConn?: {
      begin: (c: { name: string; host: string; part?: boolean; bytes?: number; total?: number }) => string
      bytes: (key: string, n: number) => void
      end: (key: string) => void
    }
  } = {}
): Promise<boolean> {
  const input = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean))]
  if (!input.length) return false
  // 探测各源是否支持 Range、真实大小分别是多少
  const probes = await Promise.all(
    input.map(async (u) => ({ url: u, ...(await probeRanges(u)) }))
  )
  let usable = probes.filter((p) => p.ranged && p.total > 0)
  if (!usable.length) return false
  // 期望大小来自官方 json + sha1，是唯一可信的；镜像有时会给出错误的长度（甚至是错误页的大小），
  // 一旦按它切片，最后合并必然大小不符，所以有期望值就只用期望值
  let total = 0
  if (opts.expectedSize) {
    total = opts.expectedSize
    const matched = usable.filter((p) => p.total === opts.expectedSize)
    if (matched.length) usable = matched
  }
  if (!total) {
    const counts = new Map<number, number>()
    for (const p of usable) counts.set(p.total, (counts.get(p.total) ?? 0) + 1)
    total = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]
  }
  const minSize = opts.minSize ?? 4 * 1024 * 1024
  if (!total || total < minSize) return false

  // 通道：按实测速度排序，最多 3 个不同镜像同时干活（同一主机只留一个地址）
  const byHost = new Map<string, string>()
  for (const p of usable) {
    const host = (() => {
      try {
        return new URL(p.url).host
      } catch {
        return p.url
      }
    })()
    if (!byHost.has(host)) byHost.set(host, p.url)
  }
  const channels = [...byHost.values()]
    .sort((a, b) => sourceSpeed(b) - sourceSpeed(a))
    .slice(0, 3)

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
  // 同一文件内共享的镜像失败计数：某个镜像在某一段上挂了，其他段就把它排到最后
  const chanFails = new Map<string, number>()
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
    // 这一段优先用「按序号错开」的通道，失败/限流了依次换下一个镜像，最后才是官方源
    const rotated = Array.from({ length: channels.length }, (_, k) => channels[(i + k) % channels.length])
    let lastErr: unknown
    let lastByteAt = Date.now()
    // 分段文件是落盘的，每轮换源都从已下到的位置续传，所以多轮下来会收敛；
    // 一轮全失败就放弃的话，一个 20MB 的文件能把整个安装卡死
    for (let round = 0; round < 4 && done < len; round++) {
      const order = [...rotated].sort((a, b) => (chanFails.get(a) ?? 0) - (chanFails.get(b) ?? 0))
      for (const url of order) {
        if (done >= len) break
      const ctrl = new AbortController()
      let stallTimer: NodeJS.Timeout | undefined
      const armStall = (): void => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = setTimeout(() => ctrl.abort(), 8_000)
      }
      const partAt = Date.now()
      const partBytes = done
      let ws: ReturnType<typeof fs.createWriteStream> | undefined
      let watchdog: NodeJS.Timeout | undefined
      // 这一段这次走的是哪个源：登记给界面（段序号 + 主机 + 已收/本段长度）
      const partName = `${opts.label ?? path.basename(dest)} · 段 ${i + 1}/${threads}`
      const connKey = opts.onConn?.begin({
        name: partName,
        host: hostOf(url),
        part: true,
        bytes: done,
        total: len
      })
      try {
        armStall()
        // 连接阶段单独兜一道硬超时：abort 偶尔不生效（连接卡在握手/DNS），
        // 没有这道的话整个分段会永远停在这里，安装看上去就是「卡死」
        let headerTimer: NodeJS.Timeout | undefined
        let res: Awaited<ReturnType<typeof fetch>>
        try {
          res = await Promise.race([
            fetch(url, {
              headers: {
                Range: `bytes=${start + done}-${end}`,
                'User-Agent': UA,
                'Accept-Encoding': 'identity'
              },
              signal: ctrl.signal
            }),
            new Promise<never>((_, rej) => {
              headerTimer = setTimeout(() => {
                try {
                  ctrl.abort()
                } catch {
                  /* ignore */
                }
                rej(new Error('连接超时'))
              }, 20_000)
            })
          ])
        } finally {
          if (headerTimer) clearTimeout(headerTimer)
        }
        if (res.status === 416 && done >= len) return
        if (res.status === 416) throw new Error('Range 被拒绝')
        if (res.status === 429) throw new Error('HTTP 429')
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
        // 有的源会忽略 Range 直接回整个文件（HTTP 200）。这种响应写进本段文件会
        // 超出分段边界，合并后整包变大（实测过：期望 23.4MB 合并出 29MB），
        // 所以只要不是 206、又不是「本段就是整个文件」，一律判这条源不可用。
        if (res.status !== 206 && !(start === 0 && done === 0 && len === total)) {
          res.body.cancel().catch(() => undefined)
          throw new Error(`源忽略了 Range（HTTP ${res.status}）`)
        }
        const counter = new Transform({
          transform(c: Buffer, _e, cb) {
            done += c.length
            have[i] = Math.min(done, len)
            lastByteAt = Date.now()
            armStall()
            emit()
            if (connKey) opts.onConn?.bytes(connKey, done)
            cb(null, c)
          }
        })
        ws = fs.createWriteStream(file, { flags: 'a' })
        // 光靠 abort 不保险：有的服务器连上后既不发数据也不断开，pipeline 会一直等。
        // 这里再加一道看门狗，超过 20 秒没有新数据就主动掐掉重连。
        const stalled = new Promise<never>((_, rej) => {
          watchdog = setInterval(() => {
            if (Date.now() - lastByteAt > 12_000) {
              ctrl.abort()
              res.body?.cancel().catch(() => undefined)
              ws?.destroy()
              rej(new Error('分段超时'))
            }
          }, 2_000)
        })
        await Promise.race([
          pipeline(Readable.fromWeb(res.body as any), counter, ws),
          stalled
        ])
        // 以落盘大小为准：连接中途被 abort/destroy 时，计数器可能比真实写盘多几个块，
        // 直接信 done 会从错位的位置继续 Range，最后合并出来少一截
        const onDisk = fs.existsSync(file) ? (await fsp.stat(file)).size : 0
        done = Math.min(onDisk, len)
        have[i] = done
        if (done === len) {
          noteSourceOk(url, Math.max(0, done - partBytes), Math.max(1, Date.now() - partAt))
          emit()
          return
        }
        throw new Error(`分段不完整 (${done}/${len})`)
      } catch (e) {
        lastErr = e
        noteSourceFail(url)
        chanFails.set(url, (chanFails.get(url) ?? 0) + 1)
        if (/HTTP 429/.test(String(e))) slowDown()
        // 失败后同样以磁盘为准，下一轮 Range 才不会跳过没写进去的字节
        done = fs.existsSync(file) ? Math.min((await fsp.stat(file)).size, len) : 0
        have[i] = done
      } finally {
        if (stallTimer) clearTimeout(stallTimer)
        if (watchdog) clearInterval(watchdog)
        if (connKey) opts.onConn?.end(connKey)
      }
      }
    }
    if (done >= len) return
    throw lastErr ?? new Error('分段下载失败（所有镜像都失败）')
  }

  try {
    // 兜底总超时：分段里万一有某一段在某个源上「既不报错也不给数据」，
    // 不能让整个安装卡在这里。超时就放弃分段，交给调用方用单线程+断点续传继续。
    const budget = Math.max(45_000, (total / 1048576) * 12_000)
    let timer: NodeJS.Timeout | undefined
    const guard = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error('分段下载总超时')), budget)
    })
    try {
      await Promise.race([Promise.all(Array.from({ length: threads }, (_, i) => onePart(i))), guard])
    } finally {
      if (timer) clearTimeout(timer)
    }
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
  // 同一个目标文件在同一时刻只允许一个下载：并发安装（原版 + 加载器同时开工）时
  // 两边会抢同一个 .part / .mp 目录，最后合并出半截文件
  const key = path.resolve(dest)
  const running = downloadFileInflight.get(key)
  if (running) return running
  const task = downloadFileOnce(url, dest, onProgress, expectedSize, deepZipValidation, expectedSha1)
  // 兜底超时后就不再有人等它，先吞掉它后续可能的异常，避免 unhandledRejection
  task.catch(() => undefined)
  downloadFileInflight.set(key, task)
  // 最后一道保险：再慢也不允许单个文件无限期占着队列（连接层已各自有超时，这里是兜底）
  const budget = Math.max(180_000, Math.min(1_500_000, ((expectedSize ?? 20 * 1024 * 1024) / 1048576) * 30_000))
  let timer: NodeJS.Timeout | undefined
  const guard = new Promise<never>((_, rej) => {
    timer = setTimeout(() => {
      if (downloadFileInflight.get(key) === task) downloadFileInflight.delete(key)
      rej(new Error(`下载超过 ${Math.round(budget / 1000)}s 仍未完成`))
    }, budget)
  })
  try {
    await Promise.race([task, guard])
  } finally {
    if (timer) clearTimeout(timer)
    if (downloadFileInflight.get(key) === task) downloadFileInflight.delete(key)
  }
}

const downloadFileInflight = new Map<string, Promise<void>>()

async function downloadFileOnce(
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
  // 大文件优先多通道分段下载（多镜像并行 + 失败换源 + 校验）；不支持 Range 再回退单线程
  if (process.env.RGL_NO_MULTIPART !== '1') {
    try {
      const ok = await downloadMultiPart(urls, dest, {
        onProgress,
        expectedSize,
        expectedSha1,
        deepZipValidation,
        // 安装器/模组这类几 MB 的文件也分段，别让它们卡在单连接上
        minSize: 6 * 1024 * 1024,
        threads: Math.max(4, Math.min(16, downloadConcurrency() / 2))
      })
      if (ok) return
    } catch (e) {
      lastErr = e
      log.warn('多通道分段下载失败，回退单线程', dest, String(e))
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
      let headerTimer: NodeJS.Timeout | undefined
      let res: Awaited<ReturnType<typeof fetch>>
      try {
        res = await Promise.race([
          fetch(target, { headers, signal: ctrl.signal }),
          new Promise<never>((_, rej) => {
            headerTimer = setTimeout(() => {
              try {
                ctrl.abort()
              } catch {
                /* ignore */
              }
              rej(new Error('连接超时'))
            }, 40_000)
          })
        ])
      } finally {
        if (headerTimer) clearTimeout(headerTimer)
      }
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

