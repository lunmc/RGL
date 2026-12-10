import { store } from '../store'
import { log } from '../log'
import { RGL_UA } from './ua'

/**
 * 镜像登记表。三家国内镜像都能映射 Mojang 的下载地址，规则并不完全一样：
 * - bmclapi：把所有域名换成 bmclapi2.bangbang93.com，资源走 /assets，maven 走 /maven
 * - hkmc：兼容 BMCLAPI 规则（/assets、/maven）
 * - fastmcmirror：按「子域名替换」——resources/libraries/launchermeta 各自一个子域
 * 顺序只是默认优先级，实际用哪个由实测速度决定（见下面 sourceCandidates）。
 */
interface MirrorDef {
  id: string
  label: string
  /** 资源对象（assets objects）的基础路径，最后拼 /<hash前两位>/<hash> */
  assetsBase: string
  map: (url: string) => string | null
}

function bmclStyle(id: string, label: string, origin: string): MirrorDef {
  return {
    id,
    label,
    assetsBase: `${origin}/assets`,
    map: (url: string) => {
      const rules: [RegExp, string][] = [
        [/^https?:\/\/launchermeta\.mojang\.com/, origin],
        [/^https?:\/\/piston-meta\.mojang\.com/, origin],
        [/^https?:\/\/launcher\.mojang\.com/, origin],
        [/^https?:\/\/piston-data\.mojang\.com/, origin],
        [/^https?:\/\/libraries\.minecraft\.net/, `${origin}/maven`],
        [/^https?:\/\/resources\.download\.minecraft\.net/, `${origin}/assets`],
        [/^https?:\/\/maven\.minecraftforge\.net/, `${origin}/maven`],
        [/^https?:\/\/files\.minecraftforge\.net/, `${origin}/maven`],
        [/^https?:\/\/maven\.fabricmc\.net/, `${origin}/maven`]
      ]
      for (const [re, base] of rules) if (re.test(url)) return url.replace(re, base)
      return null
    }
  }
}

const fastMc: MirrorDef = {
  id: 'fastmc',
  label: 'FastMinecraftMirror',
  assetsBase: 'https://resources.fastmcmirror.org',
  map: (url: string) => {
    const rules: [RegExp, string][] = [
      [/^https?:\/\/launchermeta\.mojang\.com/, 'https://launchermeta.fastmcmirror.org'],
      [/^https?:\/\/piston-meta\.mojang\.com/, 'https://launchermeta.fastmcmirror.org'],
      [/^https?:\/\/launcher\.mojang\.com/, 'https://launcher.fastmcmirror.org'],
      [/^https?:\/\/piston-data\.mojang\.com/, 'https://launcher.fastmcmirror.org'],
      [/^https?:\/\/libraries\.minecraft\.net/, 'https://libraries.fastmcmirror.org'],
      [/^https?:\/\/resources\.download\.minecraft\.net/, 'https://resources.fastmcmirror.org'],
      [/^https?:\/\/maven\.minecraftforge\.net/, 'https://forge.fastmcmirror.org'],
      [/^https?:\/\/files\.minecraftforge\.net/, 'https://forge.fastmcmirror.org'],
      [/^https?:\/\/maven\.fabricmc\.net/, 'https://fabric.fastmcmirror.org']
    ]
    for (const [re, base] of rules) if (re.test(url)) return url.replace(re, base)
    if (/^https?:\/\/maven\.neoforged\.net\//.test(url)) {
      return url.replace(/^https?:\/\/maven\.neoforged\.net\/(?:releases\/|snapshots\/)?/, 'https://forge.fastmcmirror.org/')
    }
    return null
  }
}

export const MIRRORS: MirrorDef[] = [
  bmclStyle('bmclapi', 'BMCLAPI', 'https://bmclapi2.bangbang93.com'),
  bmclStyle('hkmc', 'HKMC', 'https://mirror.hkmc.online'),
  fastMc
]

/** NeoForge 的官方 maven 多一段 /releases/，镜像（/maven/<group>/...）没有这一段，单独处理 */
function mirrorNeoForged(url: string): string {
  return url.replace(
    /^https?:\/\/maven\.neoforged\.net\/(?:releases\/|snapshots\/)?/,
    'https://bmclapi2.bangbang93.com/maven/'
  )
}

/**
 * 镜像熔断：bmclapi 并发一高就 429（还会把连接挂到超时）。
 * 一旦观测到限流/网关错误，就冷却一段时间，期间所有请求直连官方源，
 * 否则整批并发下载会卡在「一个个等超时」上。
 */
let mirrorCooldownUntil = 0

export function mirrorCooling(): boolean {
  return Date.now() < mirrorCooldownUntil
}

export function penalizeMirror(seconds = 90): void {
  const until = Date.now() + seconds * 1000
  if (until > mirrorCooldownUntil) {
    mirrorCooldownUntil = until
    log.warn(`镜像返回限流/错误，${seconds}s 内改为直连官方源`)
  }
}

/** 哪些状态码代表镜像不可用（而不是文件不存在） */
export function isMirrorBadStatus(status: number): boolean {
  // 429 只是「请求太快」，不代表镜像坏了：计入熔断会让整批请求瞬间全压到官方源，
  // 官方源随后也 429，整次安装就必失败（客户端 jar 下不下来就是这么来的）。
  return status === 403 || status === 500 || status === 502 || status === 503 || status === 504
}

/** 纯映射：把官方地址换成镜像地址（不看设置、不看冷却） */
/** 纯映射：把官方地址换成各镜像地址（不看设置、不看冷却） */
function mirrorUrls(url: string): string[] {
  if (/^https?:\/\/maven\.neoforged\.net\//.test(url)) return [mirrorNeoForged(url)]
  const out: string[] = []
  for (const m of MIRRORS) {
    const u = m.map(url)
    if (u && u !== url && !out.includes(u)) out.push(u)
  }
  return out
}

/** 根据设置把官方地址替换为镜像地址（单地址场景：读元数据等） */
export function mirrorUrl(url: string): string {
  if (store.settings.downloadSource !== 'bmclapi') return url
  if (mirrorCooling()) return url
  return mirrorUrls(url)[0] ?? url
}

/**
 * 源的健康度：同一个文件既有镜像也有官方地址时，按最近的实测速度决定先后。
 * 镜像平时快，但它抽风时会「能连上、就是不给你数据」（实测 0.03MB/s），
 * 这种情况光看状态码发现不了，只能靠速度统计把它排到官方源后面。
 */
interface HostHealth {
  speed: number
  fails: number
  okAt: number
}

const health = new Map<string, HostHealth>()

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

export function noteSourceOk(url: string, bytes: number, ms: number): void {
  const host = hostOf(url)
  if (!host) return
  const inst = ms > 0 ? (bytes / ms) * 1000 : 0
  if (inst <= 0) return
  const prev = health.get(host)
  const speed = prev ? prev.speed * 0.6 + inst * 0.4 : inst
  health.set(host, { speed, fails: 0, okAt: Date.now() })
}

export function noteSourceFail(url: string): void {
  const host = hostOf(url)
  if (!host) return
  const prev = health.get(host) ?? { speed: 0, fails: 0, okAt: 0 }
  health.set(host, { speed: prev.speed * 0.4, fails: prev.fails + 1, okAt: prev.okAt })
}

export function sourceSpeed(url: string): number {
  return health.get(hostOf(url))?.speed ?? 0
}

/** 越大越好；没测过的源记 0，保持默认顺序 */
function rank(url: string): number {
  const h = health.get(hostOf(url))
  if (!h) return 0
  const stale = Date.now() - h.okAt > 120_000
  const speed = stale && h.fails > 0 ? h.speed / 4 : h.speed
  return speed - h.fails * 300_000
}

/**
 * 一条地址的全部候选源：各镜像 + 官方兜底，按实测速度从快到慢排。
 * 官方永远留在最后当兜底——maven.minecraftforge.net、maven.neoforged.net
 * 在国内经常整段连不上，只剩镜像等于必然失败。
 */
export function sourceCandidates(url: string): string[] {
  if (store.settings.downloadSource !== 'bmclapi') return [url]
  const list = [...mirrorUrls(url), url]
  if (list.length <= 1) return list
  return list
    .map((u, i) => ({ u, i, r: rank(u) }))
    .sort((a, b) => b.r - a.r || a.i - b.i)
    .map((x) => x.u)
}

/**
 * 批量下载用的「分摊表」：单机跑满一个源大约只有 1MB/s 上下，
 * 所以小文件要按实测速度比例分摊到多个源上同时拉，而不是全挤最快那个。
 * 连续失败（fails >= 3）的源先踢出去，别让 1/4 的文件耗在死源上。
 */
export function spreadCandidates(url: string): string[] {
  const all = sourceCandidates(url)
  if (all.length <= 1) return all
  const healthy = all.filter((u) => (health.get(hostOf(u))?.fails ?? 0) < 6)
  return healthy.length ? healthy : all
}

/** 按实测速度给一个「权重」（1~8），没测过的给 2，避免死源也占满份额 */
export function candidateWeight(url: string): number {
  const s = sourceSpeed(url)
  if (s <= 0) return 2
  return Math.max(1, Math.min(8, Math.round(s / (128 * 1024))))
}

export const API = {
  get versionManifest(): string {
    return mirrorUrl('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json')
  },
  get assetsObjects(): string {
    return store.settings.downloadSource === 'bmclapi'
      ? 'https://bmclapi2.bangbang93.com/assets'
      : 'https://resources.download.minecraft.net'
  }
}

export async function fetchJson<T>(url: string, init?: RequestInit & { retries?: number }): Promise<T> {
  const retries = init?.retries ?? 2
  // 镜像 + 官方都留作候选：镜像抽风时换官方，官方连不上时还能回到镜像
  const sources = sourceCandidates(url)
  let lastErr: unknown
  for (const src of sources) {
    for (let i = 0; i <= retries; i++) {
      try {
        const res = await fetch(src, {
          ...init,
          headers: {
            'User-Agent': RGL_UA,
            ...(init?.headers ?? {})
          },
          signal: init?.signal ?? AbortSignal.timeout(20_000)
        })
        if (!res.ok) {
          if (src !== url && isMirrorBadStatus(res.status)) penalizeMirror()
          throw new Error(`HTTP ${res.status} ${res.statusText} @ ${src}`)
        }
        return (await res.json()) as T
      } catch (e) {
        lastErr = e
        const hint = String(e).includes('fetch failed') ? '（连不上，稍后重试或换源）' : ''
        log.warn(`请求失败(${i + 1}/${retries + 1})`, src, String(e) + hint)
        if (i < retries) await sleep(500 * (i + 1))
      }
    }
  }
  const reason = String(lastErr)
  if (reason.includes('fetch failed')) {
    throw new Error(`网络请求失败：${new URL(sources[sources.length - 1]).host} 连不上（已同时尝试镜像与官方源）`)
  }
  throw lastErr
}

export async function fetchText(url: string, init?: RequestInit): Promise<string> {
  const sources = sourceCandidates(url)
  let lastErr: unknown
  for (const src of sources) {
    try {
      const res = await fetch(src, {
        ...init,
        headers: { 'User-Agent': RGL_UA, ...(init?.headers ?? {}) },
        signal: init?.signal ?? AbortSignal.timeout(20_000)
      })
      if (!res.ok) {
        if (src !== url && isMirrorBadStatus(res.status)) penalizeMirror()
        throw new Error(`HTTP ${res.status} @ ${src}`)
      }
      return await res.text()
    } catch (e) {
      lastErr = e
      log.warn('文本请求失败', src, String(e))
    }
  }
  const reason = String(lastErr)
  if (reason.includes('fetch failed')) throw new Error(`网络请求失败：${new URL(url).host} 连不上（已同时尝试镜像与官方源）`)
  throw lastErr
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
