import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import AdmZip from 'adm-zip'
import { fetchJson, fetchText } from '../http'
import { RGL_UA } from '../ua'
import { versionDir, versionJsonPath } from './vanilla'
import { ensureDir, gamePaths } from '../../paths'
import { libraryPath } from '../version-json'
import { Downloader, downloadConcurrency, downloadFile, downloadMultiPart } from '../downloader'
import { pickJava } from '../java'
import { log } from '../../log'
import type { VersionJson } from '../version-json'
import type { ActiveDownload } from '../../../shared/types'

export type LoaderType = 'fabric' | 'quilt' | 'forge' | 'neoforge'

export const LOADER_LABEL: Record<LoaderType, string> = {
  fabric: 'Fabric',
  quilt: 'Quilt',
  forge: 'Forge',
  neoforge: 'NeoForge'
}

/* ------------------------------ Fabric / Quilt ------------------------------ */

const FABRIC_META = 'https://meta.fabricmc.net/v2'
const QUILT_META = 'https://meta.quiltmc.org/v3'

/**
 * 加载器版本比较（Quilt 的 meta 返回顺序是乱的，不能直接取第一个当最新）
 * 0.29.2 > 0.29.1 > 0.29.0-beta.8；纯数字段按数值比，beta/pre 排在正式版之后
 */
export function compareLoaderVersion(a: string, b: string): number {
  const rank = (v: string): number => (/-(beta|pre|alpha|rc)/i.test(v) ? 0 : 1)
  const ra = rank(a)
  const rb = rank(b)
  if (ra !== rb) return ra - rb
  const pa = a.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1))
  const pb = b.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const va = pa[i] ?? 0
    const vb = pb[i] ?? 0
    if (va !== vb) return va - vb
  }
  return 0
}

export async function listLoaderVersions(
  loader: 'fabric' | 'quilt',
  gameVersion?: string
): Promise<{ version: string; stable: boolean }[]> {
  const base = loader === 'fabric' ? FABRIC_META : QUILT_META
  if (gameVersion) {
    try {
      const data = await fetchJson<{ loader: { version: string; stable: boolean } }[]>(
        `${base}/versions/loader/${encodeURIComponent(gameVersion)}`,
        { retries: 1 }
      )
      return data
        .map((d) => ({ version: d.loader.version, stable: d.loader.stable }))
        .sort((a, b) => compareLoaderVersion(b.version, a.version))
    } catch (e) {
      log.warn('按游戏版本查询加载器失败', gameVersion, String(e))
    }
  }
  const data = await fetchJson<{ version: string; stable: boolean }[]>(`${base}/versions/loader`)
  return data
    .map((d) => ({ version: d.version, stable: d.stable }))
    .sort((a, b) => compareLoaderVersion(b.version, a.version))
}

export async function installFabricLike(
  gameDir: string,
  gameVersion: string,
  loader: 'fabric' | 'quilt',
  loaderVersion: string
): Promise<{ versionId: string; json: VersionJson }> {
  const base = loader === 'fabric' ? FABRIC_META : QUILT_META
  const profile = await fetchJson<VersionJson>(
    `${base}/versions/loader/${encodeURIComponent(gameVersion)}/${encodeURIComponent(loaderVersion)}/profile/json`
  )
  const id = profile.id || `${loader}-loader-${loaderVersion}-${gameVersion}`
  const dir = versionDir(gameDir, id)
  ensureDir(dir)
  const json: VersionJson = {
    ...profile,
    id,
    inheritsFrom: profile.inheritsFrom || gameVersion,
    __loader: loader,
    __loaderVersion: loaderVersion
  }
  await fsp.writeFile(versionJsonPath(gameDir, id), JSON.stringify(json, null, 2), 'utf8')
  return { versionId: id, json }
}

/* -------------------------------- Forge / NeoForge -------------------------------- */

export interface ForgeArtifact {
  version: string
  /** 形如 1.20.1-47.2.0 */
  full: string
  installerUrl: string
  /** 安装后生成的版本目录名 */
  targetId: string
}

export async function listForgeVersions(gameVersion: string): Promise<string[]> {
  // 优先 BMCLAPI（国内可达、含全部构建），失败再退回官方 promotions
  try {
    const data = await fetchJson<{ version: string; build: number }[]>(
      `https://bmclapi2.bangbang93.com/forge/minecraft/${encodeURIComponent(gameVersion)}`,
      { retries: 1 }
    )
    const list = data
      .filter((x) => x && x.version)
      .sort((a, b) => (b.build ?? 0) - (a.build ?? 0))
      .map((x) => x.version)
    if (list.length) return Array.from(new Set(list))
  } catch (e) {
    log.warn('BMCLAPI Forge 列表失败，改用官方 promotions', String(e))
  }
  try {
    const data = await fetchJson<{ promos: Record<string, string> }>(
      'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json',
      { retries: 1 }
    )
    const keys = Object.keys(data.promos).filter((k) => k.startsWith(`${gameVersion}-`))
    return keys.map((k) => k.slice(gameVersion.length + 1))
  } catch (e) {
    log.warn('获取 Forge 版本列表失败', String(e))
    return []
  }
}

/** 语义化倒序：21.1.209 > 21.1.80 > 21.1.80-beta（稳定版排在同号 beta 前） */
function compareVersionDesc(a: string, b: string): number {
  const sa = a.split(/[.-]/)
  const sb = b.split(/[.-]/)
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i]
    const y = sb[i]
    if (x === y) continue
    if (x === undefined) return 1
    if (y === undefined) return -1
    const nx = Number(x)
    const ny = Number(y)
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) return ny - nx
    // 数字段 > 文字段（1.0 > 1.0-beta）
    const px = Number.isNaN(nx) ? 0 : 1
    const py = Number.isNaN(ny) ? 0 : 1
    if (px !== py) return py - px
    return x < y ? 1 : -1
  }
  return 0
}

/**
 * NeoForge 的版本号跟着 MC 版本走：1.20.2 → 20.2.x、1.21.1 → 21.1.x、26.3 → 26.3.x。
 * 官方 maven 的 /api/maven/versions 接口在镜像上是 404，改用 maven-metadata.xml（镜像有完整版本表）。
 */
export async function listNeoForgeVersions(gameVersion: string): Promise<string[]> {
  const prefix = `${gameVersion.replace(/^1\./, '')}.`
  const sources = [
    'https://bmclapi2.bangbang93.com/maven/net/neoforged/neoforge/maven-metadata.xml',
    'https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml'
  ]
  for (const url of sources) {
    try {
      const xml = await fetchText(url, { signal: AbortSignal.timeout(20000) })
      const all = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1])
      if (!all.length) continue
      const list = all.filter((v) => v.startsWith(prefix))
      if (list.length) return list.sort(compareVersionDesc)
      // 版本表拿到了但该 MC 没有对应构建（例如 1.20.1），直接返回空，不再试下一个源
      return []
    } catch (e) {
      log.warn('获取 NeoForge 版本失败', url, String(e))
    }
  }
  return []
}

export function forgeInstallerUrl(mc: string, forge: string): string {
  return `https://maven.minecraftforge.net/net/minecraftforge/forge/${mc}-${forge}/forge-${mc}-${forge}-installer.jar`
}

/** 老版本 Forge 的 maven 目录名会多带一次 MC 版本，且写法不统一（-1.8.9 / -1.10.0 …） */
const forgeMavenCache = new Map<string, string[]>()

/** 拉一次 maven-metadata.xml，拿到 maven 里真实存在的版本串（1.10-12.18.0.2000-1.10.0 这种） */
async function forgeMavenVersions(): Promise<string[]> {
  const cached = forgeMavenCache.get('all')
  if (cached) return cached
  const sources = [
    'https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml',
    'https://bmclapi2.bangbang93.com/maven/net/minecraftforge/forge/maven-metadata.xml'
  ]
  for (const url of sources) {
    try {
      const xml = await fetchText(url, { signal: AbortSignal.timeout(25_000) })
      const all = [...String(xml).matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1].trim())
      if (all.length > 50) {
        forgeMavenCache.set('all', all)
        return all
      }
    } catch (e) {
      log.warn('读取 Forge maven 版本表失败', url, String(e))
    }
  }
  forgeMavenCache.set('all', [])
  return []
}

/**
 * 安装器地址：先按 maven 版本表精确匹配 `<mc>-<forge>` 或 `<mc>-<forge>-<后缀>`，
 * 匹配不到再退回几种常见拼法。
 * 老版本（1.6.4 / 1.7.2 / 1.9 / 1.10）目录名带 `-1.7.2`、`-1.9.0`、`-1.10.0` 这类后缀，
 * 一律硬拼 `-<mc>` 会 404。
 */
export async function forgeCoords(mc: string, forge: string): Promise<string[]> {
  const want = `${mc}-${forge}`
  const all = await forgeMavenVersions()
  const hit = all
    .filter((v) => v === want || v.startsWith(`${want}-`))
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
  const plain = [want, `${want}-${mc}`, `${want}-${mc}.0`, `${want}-mc${mc.replace(/\./g, '')}`]
  return Array.from(new Set(hit.length ? hit : plain))
}

export async function forgeInstallerUrls(mc: string, forge: string): Promise<string[]> {
  const base = 'https://maven.minecraftforge.net/net/minecraftforge/forge'
  const coords = await forgeCoords(mc, forge)
  // 版本表可能拿不到（官方 maven 在国内不稳），所以再实际探一次文件是否存在，
  // 命中的排前面，其他拼法留作兜底。
  const okFlags = await Promise.all(coords.map((v) => installerExists(v)))
  const ordered = [...coords.filter((_, i) => okFlags[i]), ...coords.filter((_, i) => !okFlags[i])]
  return ordered.map((v) => `${base}/${v}/forge-${v}-installer.jar`)
}

/** 用 Range 探一下安装器在镜像/官方是否真的存在（老版本目录名写法很乱，只能实测） */
export async function installerExists(coord: string): Promise<boolean> {
  const urls = [
    `https://bmclapi2.bangbang93.com/maven/net/minecraftforge/forge/${coord}/forge-${coord}-installer.jar`,
    `https://maven.minecraftforge.net/net/minecraftforge/forge/${coord}/forge-${coord}-installer.jar`
  ]
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': RGL_UA, Range: 'bytes=0-0' },
        signal: AbortSignal.timeout(12_000)
      })
      try {
        await res.body?.cancel()
      } catch {
        /* ignore */
      }
      if (res.ok || res.status === 206) return true
    } catch {
      /* 换下一个源 */
    }
  }
  return false
}

export function neoforgeInstallerUrl(version: string): string {
  return `https://maven.neoforged.net/releases/net/neoforged/neoforge/${version}/neoforge-${version}-installer.jar`
}

/** 读取安装器内 install_profile.json / version.json 推断结果版本号 */
export function inspectInstaller(jarFile: string): { targetId?: string; minecraft?: string } {
  const zip = new AdmZip(jarFile)
  const read = (name: string): any => {
    const entry = zip.getEntry(name)
    if (!entry) return null
    try {
      return JSON.parse(entry.getData().toString('utf8'))
    } catch {
      return null
    }
  }
  const version = read('version.json')
  const profile = read('install_profile.json')
  const targetId = version?.id ?? profile?.version ?? profile?.install?.minecraft
  const minecraft = version?.inheritsFrom ?? profile?.install?.minecraft ?? profile?.spec
  return { targetId, minecraft }
}

/**
 * 老 Forge 安装器（1.8.x）只有 GUI 和 --installServer，没有 --installClient。
 * 但它的 install_profile.json 里已经带完整的 versionInfo + universal jar，
 * 直接把这两样按 maven 布局落盘，就等于安装器该做的事（这些版本没有 processors）。
 */
export interface LegacyForgeProfile {
  /** 安装器自带的版本 id（形如 1.8.9-forge1.8.9-11.15.1.2318-1.8.9） */
  rawId: string
  /** 形如 net.minecraftforge:forge:1.8.9-11.15.1.2318-1.8.9 */
  coord: string
  /** 安装器内 universal jar 的条目名 */
  innerJar: string
  versionInfo: any
}

export function readLegacyForgeProfile(jarFile: string): LegacyForgeProfile | null {
  const zip = new AdmZip(jarFile)
  const entry = zip.getEntry('install_profile.json')
  if (!entry) return null
  let profile: any
  try {
    profile = JSON.parse(entry.getData().toString('utf8'))
  } catch {
    return null
  }
  if (profile?.processors?.length) return null
  const coord: string | undefined = profile?.install?.path
  const innerJar: string | undefined = profile?.install?.filePath
  const info = profile?.versionInfo
  if (!coord || !innerJar || !info?.mainClass) return null
  // 1.6.4 这一代的 versionInfo 里没有 inheritsFrom，用 install.minecraft 补上
  const base = info.inheritsFrom ?? profile?.install?.minecraft ?? profile?.install?.version
  if (!base) return null
  return { rawId: info.id ?? '', coord: coord.split('@')[0], innerJar, versionInfo: { ...info, inheritsFrom: base } }
}

/** 不跑 java，直接按安装器的 install_profile 生成版本（老 Forge 用） */
export async function installLegacyForge(
  jarFile: string,
  gameDir: string,
  targetId: string
): Promise<{ libraries: number; json: VersionJson }> {
  const profile = readLegacyForgeProfile(jarFile)
  if (!profile) throw new Error('这个 Forge 安装器既没有 processors 也没有 install_profile，无法离线安装')
  const zip = new AdmZip(jarFile)
  const inner = zip.getEntry(profile.innerJar)
  if (!inner) throw new Error(`安装器内缺少 ${profile.innerJar}`)

  const [group, artifact, version, classifier] = profile.coord.split(':')
  const fileName = `${artifact}-${version}${classifier ? `-${classifier}` : ''}.jar`
  const dest = path.join(gamePaths(gameDir).libraries, ...group.split('.'), artifact, version, fileName)
  ensureDir(path.dirname(dest))
  await fsp.writeFile(dest, inner.getData())

  // 老版本 json 用 minecraftArguments，没有 processors，写完就能直接启动
  const versionJson: VersionJson = { ...profile.versionInfo, id: targetId } as VersionJson
  const dir = versionDir(gameDir, targetId)
  ensureDir(dir)
  await fsp.writeFile(path.join(dir, `${targetId}.json`), JSON.stringify(versionJson, null, 2))
  log.info('老版 Forge 已按 install_profile 离线安装', targetId, '->', dest)
  return { libraries: versionJson.libraries?.length ?? 0, json: versionJson }
}

export interface InstallerRunResult {
  ok: boolean
  code: number
  output: string
  targetId?: string
}

/* --------------------------- 安装器依赖预取 --------------------------- */

interface PrefetchLibrary {
  name: string
  downloads?: { artifact?: { path?: string; url?: string; sha1?: string; size?: number } }
  url?: string
}

/**
 * Forge / NeoForge 官方安装器下载依赖是串行且走官方 maven，国内极慢。
 * 这里先按 install_profile.json + version.json 把库并发下载到 libraries/（镜像 + SHA1 校验），
 * 安装器随后发现文件已存在会直接跳过，只剩 processor 需要执行。
 */
export async function prefetchInstallerLibraries(
  installerJar: string,
  gameDir: string,
  onProgress?: (
    done: number,
    total: number,
    current: string,
    extra?: { speed?: number; active?: ActiveDownload[] }
  ) => void
): Promise<{ total: number; downloaded: number }> {
  const zip = new AdmZip(installerJar)
  const readJson = (name: string): any => {
    const entry = zip.getEntry(name)
    if (!entry) return null
    try {
      return JSON.parse(entry.getData().toString('utf8'))
    } catch {
      return null
    }
  }
  const profile = readJson('install_profile.json')
  const versionJson = readJson('version.json')
  const libs: PrefetchLibrary[] = [
    ...(profile?.libraries ?? []),
    ...(versionJson?.libraries ?? []),
    ...(profile?.processors ?? []).flatMap((p: any) => p.classpath ?? [])
  ]

  const root = gamePaths(gameDir).libraries
  const items = new Map<string, { url: string; dest: string; sha1?: string; size?: number }>()
  for (const lib of libs) {
    // 处理器 classpath 里可能是纯 maven 坐标字符串
    const name: string = typeof lib === 'string' ? lib : lib.name
    if (!name) continue
    const artifact = typeof lib === 'string' ? null : lib.downloads?.artifact
    const rel = artifact?.path ?? libraryPath(name)
    const dest = path.join(root, rel)
    if (items.has(dest)) continue
    // 新版 Forge 的 install_profile 里很多库是 `url: ""` + `downloads.artifact.url: ""`，
    // 直接拼会得到空地址（fetch 报 "Failed to parse URL from"），这里一律回落到官方 maven
    const defaultMaven = 'https://maven.minecraftforge.net/'
    const fromArtifact = String(artifact?.url ?? '').trim()
    const base = String((typeof lib === 'string' ? '' : lib.url) ?? '').trim() || defaultMaven
    const url = fromArtifact || `${base.replace(/\/?$/, '/')}${rel}`
    items.set(dest, { url, dest, sha1: artifact?.sha1, size: artifact?.size })
  }

  const list = [...items.values()]
  if (!list.length) return { total: 0, downloaded: 0 }
  let downloaded = 0
  const dl = new Downloader({
    concurrency: downloadConcurrency(),
    onProgress: (p) => {
      downloaded = p.done
      onProgress?.(p.done, p.total, p.current, { speed: p.speed, active: p.active })
    }
  })
  // 预取是加速手段，个别库失败不该让整批回退（安装器自己还能补下）
  await dl.run(list).catch((e) => {
    log.warn('预取依赖库中断，剩余交给安装器', String(e))
  })
  return { total: list.length, downloaded }
}

/**
 * 运行官方安装器（--installClient），Forge / NeoForge 通用
 * 库已由 prefetchInstallerLibraries 预取，这里只剩 processor 执行
 */
export async function runInstaller(
  installerJar: string,
  gameDir: string,
  onLine?: (line: string) => void,
  majorHint?: number,
  onProgress?: (ratio: number, message: string) => void,
  offline = false
): Promise<InstallerRunResult> {
  const java = await pickJava(majorHint ?? 8)
  if (!java) throw new Error('未找到可用的 Java，无法运行安装器')
  // Forge / NeoForge 安装器要求存在 launcher_profiles.json
  const profiles = path.join(gameDir, 'launcher_profiles.json')
  if (!fs.existsSync(profiles)) {
    fs.writeFileSync(
      profiles,
      JSON.stringify({ profiles: {}, settings: {}, version: 3 }, null, 2),
      'utf8'
    )
  }
  // 安装器的 processor（比如 DownloadMojmaps）会自己去 Mojang 抓映射文件，
  // 国内走 IPv6 经常直接 connect timeout；强制 IPv4 + 关掉 keep-alive 能好很多
  const args = [
    '-Djava.net.preferIPv4Stack=true',
    '-Dhttp.keepAlive=false',
    '-Dfile.encoding=UTF-8',
    '-jar',
    installerJar,
    '--installClient',
    gameDir
  ]
  // 依赖库和客户端映射都已由启动器预置好时，用离线模式跑：
  // 既不联网做连通性自检，也不会去 Mojang 重抓映射（国内这两步最常超时）
  if (offline) args.push('--offline')
  log.info('运行安装器', java.path, args.join(' '))
  const runOnce = (): Promise<InstallerRunResult> =>
    new Promise((resolve) => {
    const child = spawn(java.path, args, { cwd: gameDir, windowsHide: true })
    let output = ''
    let step = 0
    let lastData = Date.now()
    let stalled = false
    // 安装器卡在 processor 下载时不会有任何输出：5 分钟静默就掐掉，避免“进度永远停着”
    const idleTimer = setInterval(() => {
      if (Date.now() - lastData < 300_000) return
      stalled = true
      output += '\n[启动器] 安装器 5 分钟无输出，已中止（多半卡在下载 processor 依赖）\n'
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      clearInterval(idleTimer)
    }, 5000)
    const onData = (d: Buffer): void => {
      lastData = Date.now()
      const text = d.toString()
      output += text
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        step++
        onLine?.(trimmed)
        // 安装器没有结构化进度，用输出行数做单调推进（processor 通常几十行）
        if (onProgress && step % 2 === 0) {
          onProgress(Math.min(0.96, 0.08 + step * 0.012), trimmed)
        }
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (e) => { clearInterval(idleTimer); resolve({ ok: false, code: -1, output: String(e) }) })
    child.on('close', (code) => {
      clearInterval(idleTimer)
      if (stalled) {
        resolve({ ok: false, code: code ?? -1, output: `${output}\n[启动器] 安装器无响应已中止` })
        return
      }
      resolve({ ok: code === 0, code: code ?? -1, output })
    })
    })

  // 安装器里那几个 processor 依赖外网（Mojang 映射、Forge maven），偶发超时就再跑一次
  let result = await runOnce()
  for (let attempt = 1; attempt <= 2 && !result.ok; attempt++) {
    if (!/ConnectException|timed out|UnknownHost|SSLHandshake/i.test(result.output)) break
    log.warn(`安装器网络失败，第 ${attempt} 次重试`)
    await new Promise((r) => setTimeout(r, 2500 * attempt))
    result = await runOnce()
  }
  return result
}

/**
 * Forge/NeoForge 安装器的 processor 里有一个 `DOWNLOAD_MOJMAPS --version <mc> --side client`，
 * 它会自己去 Mojang 抓客户端映射；国内这段链接经常连不上，或者被中途掐断，
 * 于是安装直接 `code 1`（DownloadMojmaps 抛 ConnectException），或者后面的 `MERGE_MAPPING` 报
 * `Right does not exist: ...\libraries\net\minecraft\client\<ver>\<ver>-mappings.txt`。
 *
 * 处理方式：先用启动器自己的下载器把映射预置到它期望的位置，再让安装器以 `--offline` 运行。
 * 离线模式下它既不联网做连通性自检，也不会去 Mojang 重抓映射，直接用磁盘上已有的文件。
 * （安装器 jar 带签名，改 install_profile.json 会让它自检失败，所以不能改包。）
 *
 * 返回的 `offline` 表示可以按离线方式跑；为 true 时调用方先离线、失败再用联网参数重试。
 */
export async function prepareForgeInstaller(
  installerJar: string,
  gameDir: string,
  mcVersion: string,
  onProgress?: (message: string) => void,
  _majorHint?: number
): Promise<{ jar: string; offline: boolean }> {
  let targets: { kind: 'client' | 'server'; version: string; dest: string }[] = []
  try {
    targets = findMojmapsTargets(installerJar, gameDir)
    for (const t of targets) {
      if (fs.existsSync(t.dest) && fs.statSync(t.dest).size > 0) continue
      const info = await findClientMappings(gameDir, mcVersion)
      if (!info) {
        log.warn('找不到客户端映射地址，交给安装器自己下载', t.dest)
        continue
      }
      onProgress?.(`预下载客户端映射（${t.kind} ${t.version}）`)
      await ensureDir(path.dirname(t.dest))
      await downloadFile(info.url, t.dest, undefined, info.size, false, info.sha1)
      log.info('已预置客户端映射', path.basename(t.dest), `${((info.size ?? 0) / 1048576).toFixed(1)}MB`)
    }
  } catch (e) {
    // 预置失败不阻断：安装器自己还会尝试下载一次
    log.warn('预置客户端映射失败', String(e))
  }
  const ready = targets.length > 0 && targets.every((t) => fs.existsSync(t.dest) && fs.statSync(t.dest).size > 0)
  return { jar: installerJar, offline: ready }
}

/**
 * 从安装器的 install_profile.json 里找出 `[net.minecraft:client:<ver>:mappings@txt]`
 * 这类坐标，换算成 libraries 下的真实落盘路径。
 */
function findMojmapsTargets(
  installerJar: string,
  gameDir: string
): { kind: 'client' | 'server'; version: string; dest: string }[] {
  const out: { kind: 'client' | 'server'; version: string; dest: string }[] = []
  let zip: AdmZip | null = null
  try {
    zip = new AdmZip(installerJar)
    const entry = zip.getEntry('install_profile.json')
    if (!entry) return out
    const profile = JSON.parse(zip.readAsText(entry)) as {
      data?: Record<string, { client?: string; server?: string }>
    }
    const seen = new Set<string>()
    for (const pair of Object.values(profile.data ?? {})) {
      for (const token of [pair?.client, pair?.server]) {
        if (!token) continue
        const m = /^\[net\.minecraft:(client|server):([^:\]]+):mappings@txt\]$/.exec(token.trim())
        if (!m) continue
        const kind = m[1] as 'client' | 'server'
        const version = m[2]
        const key = `${kind}:${version}`
        if (seen.has(key)) continue
        seen.add(key)
        const dest = path.join(
          gamePaths(gameDir).libraries,
          'net',
          'minecraft',
          kind,
          version,
          `${kind}-${version}-mappings.txt`
        )
        out.push({ kind, version, dest })
      }
    }
  } catch {
    /* 安装器读不了就当作没有 */
  } finally {
    zip = null
  }
  // 只要客户端的：installClient 不碰服务端映射
  return out.filter((t) => t.kind === 'client')
}

/** 客户端映射（ProGuard txt）的下载地址：原版 json → 安装器自带 version.json → 版本清单 */
async function findClientMappings(
  gameDir: string,
  mcVersion: string
): Promise<{ url: string; size?: number; sha1?: string } | null> {
  const fromJson = (raw: string): { url: string; size?: number; sha1?: string } | null => {
    try {
      const cm = JSON.parse(raw)?.downloads?.client_mappings
      if (!cm?.url) return null
      return { url: String(cm.url), size: Number(cm.size) || undefined, sha1: cm.sha1 || undefined }
    } catch {
      return null
    }
  }
  try {
    const p = versionJsonPath(gameDir, mcVersion)
    if (fs.existsSync(p)) {
      const hit = fromJson(await fsp.readFile(p, 'utf8'))
      if (hit) return hit
    }
  } catch {
    /* ignore */
  }
  // 本地没有原版 json 时，去 Mojang 版本清单查这个版本的 json 地址
  try {
    const manifest = await fetchJson<{ versions: { id: string; url: string }[] }>(
      'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'
    )
    const ent = manifest.versions?.find((v) => v.id === mcVersion)
    if (ent?.url) {
      const json = await fetchJson<{ downloads?: { client_mappings?: { url: string; size?: number; sha1?: string } } }>(
        ent.url
      )
      const cm = json.downloads?.client_mappings
      if (cm?.url) return { url: cm.url, size: cm.size, sha1: cm.sha1 }
    }
  } catch (e) {
    log.warn('查询客户端映射地址失败', String(e))
  }
  return null
}
/** `[group:artifact:version:classifier@ext]` → libraries 下的真实路径 */
function mavenTokenToFile(gameDir: string, token: string): string | null {
  const inner = token.trim().replace(/^\[|\]$/g, '')
  const [coord, ext = 'jar'] = inner.split('@')
  const parts = coord.split(':')
  if (parts.length < 3) return null
  const [group, artifact, version, classifier] = parts
  const dir = path.join(gamePaths(gameDir).libraries, ...group.split('.'), artifact, version)
  const name = `${artifact}-${version}${classifier ? `-${classifier}` : ''}.${ext}`
  return path.join(dir, name)
}

/** 客户端映射地址：优先读已安装的原版 json，其次读安装器自带的 version.json */
async function findClientMappingsUrl(
  zip: AdmZip,
  gameDir: string,
  mcVersion: string
): Promise<string | null> {
  const fromJson = (raw: string): string | null => {
    try {
      const url = JSON.parse(raw)?.downloads?.client_mappings?.url
      return typeof url === 'string' && url ? url : null
    } catch {
      return null
    }
  }
  try {
    const p = versionJsonPath(gameDir, mcVersion)
    if (fs.existsSync(p)) {
      const url = fromJson(await fsp.readFile(p, 'utf8'))
      if (url) return url
    }
  } catch {
    /* ignore */
  }
  for (const entry of zip.getEntries()) {
    if (!/^version\.json$/i.test(entry.entryName)) continue
    const url = fromJson(zip.readAsText(entry))
    if (url) return url
  }
  return null
}

/** 安装后找出实际生成的版本目录（新版 Forge 目录名与整合后的 id 不一定一致） */export async function resolveInstalledId(
  gameDir: string,
  expect: { targetId?: string; mc: string; loader: LoaderType; loaderVersion: string }
): Promise<string | null> {
  const { versions } = gamePaths(gameDir)
  const dirs = fs.existsSync(versions)
    ? fs.readdirSync(versions, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : []
  if (expect.targetId && dirs.includes(expect.targetId)) return expect.targetId
  if (expect.loader === 'forge') {
    // 1.20.1-forge-47.2.0 / 1.20.1-forge-47.2.0-xxx
    const exact = dirs.find((d) => d === `${expect.mc}-forge-${expect.loaderVersion}`)
    if (exact) return exact
    const fuzzy = dirs.find((d) => d.includes(`forge-${expect.loaderVersion}`) && d.startsWith(expect.mc))
    if (fuzzy) return fuzzy
  }
  if (expect.loader === 'neoforge') {
    const exact = dirs.find((d) => d === `neoforge-${expect.loaderVersion}`)
    if (exact) return exact
  }
  return null
}

/** 从 arguments.game 里取 --fml.xxx 这类参数后面的值（摊平后的版本 json 只剩参数，没有 inheritsFrom） */
function fmlArgValue(json: VersionJson, key: string): string | undefined {
  const game = (json.arguments as { game?: unknown[] } | undefined)?.game
  if (Array.isArray(game)) {
    for (let i = 0; i < game.length - 1; i++) {
      if (game[i] === key && typeof game[i + 1] === 'string') return game[i + 1] as string
    }
  }
  // 老版本把参数塞在一整串里：--fml.forgeVersion 47.2.0
  const raw = json.minecraftArguments ?? ''
  const m = new RegExp(`${key.replace(/\./g, '\\.')}\\s+(\\S+)`).exec(raw)
  return m?.[1]
}

export function detectLoader(json: VersionJson): {
  loader: 'vanilla' | LoaderType | 'optifine' | 'labymod' | 'unknown'
  loaderVersion?: string
} {
  const main = json.mainClass ?? ''
  if (json.__forgeJarMod) {
    const m = /-forge-(.+)$/.exec(json.id ?? '')
    return { loader: 'forge', loaderVersion: m?.[1] ?? String(json.__forgeJarMod) }
  }
  if (json.__loader === 'labymod') return { loader: 'labymod', loaderVersion: json.__loaderVersion }
  if (json.__loader) return { loader: json.__loader as LoaderType, loaderVersion: json.__loaderVersion }
  // LabyMod 的实例 id 形如 LabyMod-50.7-26.3
  if (/^labymod-/i.test(json.id ?? '')) return { loader: 'labymod' }
  // OptiFine 的版本 JSON 使用 launchwrapper + --tweakClass optifine.*
  const argsText = JSON.stringify(json.arguments ?? '') + (json.minecraftArguments ?? '')
  if (/optifine/i.test(json.id ?? '')) {
    const m = /OptiFine_(.+)$/.exec(json.id)
    return { loader: 'optifine', loaderVersion: m?.[1] }
  }
  if (/optifine/i.test(argsText)) return { loader: 'optifine' }

  // 新版 Forge / NeoForge 的 mainClass 都是 cpw.mods.bootstraplauncher.BootstrapLauncher（17+）
  // 或 cpw.mods.modlauncher.Launcher（1.13~1.16），认不出加载器，所以优先看 FML 参数
  const neoVer = fmlArgValue(json, '--fml.neoForgeVersion')
  if (neoVer) return { loader: 'neoforge', loaderVersion: neoVer }
  const forgeVer = fmlArgValue(json, '--fml.forgeVersion')
  if (forgeVer) return { loader: 'forge', loaderVersion: forgeVer }
  // 老版 Forge：launchwrapper + FMLTweaker
  const legacyForge = /net\.minecraftforge\.fml\.common\.launcher\.FMLTweaker/.test(argsText)
  if (legacyForge) {
    const m =
      /forge-(\d+\.\d+\.\d+\.\d+)/.exec(argsText) ?? /forge-(\d+\.\d+\.\d+\.\d+)/.exec(json.id ?? '')
    return { loader: 'forge', loaderVersion: m?.[1] }
  }

  if (main.includes('fabric') || /net\.fabricmc/.test(argsText)) {
    return { loader: 'fabric', loaderVersion: fabricLoaderVersion(argsText) }
  }
  if (main.includes('quilt') || /org\.quiltmc/.test(argsText)) {
    return { loader: 'quilt', loaderVersion: fabricLoaderVersion(argsText) }
  }
  if (main.includes('neoforged') || main.includes('neoforge')) return { loader: 'neoforge' }
  if (main.includes('forge')) return { loader: 'forge' }
  // BootstrapLauncher / ModLauncher 本身不带名字，最后从库里兜底判断
  if (/bootstraplauncher|modlauncher/i.test(main)) {
    const libs = (json.libraries ?? []).map((l) => l.name ?? '').join(' ')
    if (/net\.neoforged/.test(libs)) return { loader: 'neoforge' }
    if (/net\.minecraftforge/.test(libs)) return { loader: 'forge' }
  }
  // 1.6.4 这一代：--tweakClass cpw.mods.fml.common.launcher.FMLTweaker，
  // 包名还不是 net.minecraftforge，只能从库里认。
  const libs = (json.libraries ?? []).map((l) => l.name ?? '')
  const legacyFml = /FMLTweaker/.test(argsText) || libs.some((n) => /^net\.minecraftforge:/.test(n))
  if (legacyFml) {
    const name =
      libs.find((n) => /^net\.minecraftforge:forge:/.test(n)) ??
      libs.find((n) => /^net\.minecraftforge:minecraftforge:/.test(n))
    const raw = name ? name.split(':')[2] ?? '' : ''
    // 1.7.10-10.13.4.1614-1.7.10 -> 10.13.4.1614
    const m = /(\d+\.\d+\.\d+\.\d+)/.exec(raw) ?? /(\d+\.\d+\.\d+\.\d+)/.exec(argsText)
    return { loader: 'forge', loaderVersion: m?.[1] ?? raw }
  }
  if (json.inheritsFrom) return { loader: 'unknown' }
  return { loader: 'vanilla' }
}

/** Fabric / Quilt 的加载器版本藏在 -DFabricMcEmu=… 或 loader 库名里 */
function fabricLoaderVersion(argsText: string): string | undefined {
  const m = /fabric-loader-([\d.]+)/.exec(argsText) ?? /fabric-loader:([\d.]+)/.exec(argsText)
  return m?.[1]
}
