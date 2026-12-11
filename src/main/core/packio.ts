import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import AdmZip from 'adm-zip'
import { ensureDir, gamePaths, launcherDataDirSafe } from '../paths'
import { store } from '../store'
import { log } from '../log'
import { Downloader, downloadConcurrency } from './downloader'
import { fetchJson } from './http'
import { installLoader, installVanilla, type Progress } from './install'
import type { LoaderType } from './install/loaders'
import { createInstanceVersion, setIsolated, uniqueInstanceId, contentDirFor } from './instance'
import { flattenAfterInstall } from './flatten'
import { installCursePack, installMrpack, safeInstanceName, type ModpackInstallResult } from './modpack'
import { readInstanceMeta, writeInstanceMeta, type InstanceMeta } from './instance-meta'
import { ensureInstanceEnvironment } from './repair'
import { cfFingerprintMatches, cfSha1Lookup } from './cf-api'

/**
 * 整合包 ↔ 实例：导入（多格式识别）与导出（可选手动方案）
 *
 * 导入支持的格式：
 *  - Modrinth `.mrpack`（modrinth.index.json）
 *  - CurseForge / Twitch `.zip`（manifest.json，含 FTB App 的 targets 变体）
 *  - MultiMC / Prism 实例 zip（mmc-pack.json + instance.cfg + .minecraft/）
 *  - ATLauncher 实例 zip（instance.json）
 *  - 普通 zip（只有 mods/ config/ …，需要用户指定 MC 版本与加载器）
 *
 * 导出支持三种主流方案：
 *  - `mrpack`     Modrinth 官方格式：模组按 sha1 反查官方版本，查不到的进 overrides
 *  - `curseforge` CurseForge 格式：按指纹反查 projectID/fileID（有 Key 走官方，无 Key 走 MCIM 社区镜像），查不到的进 overrides
 *  - `multimc`    MultiMC / Prism 实例 zip：mmc-pack.json + instance.cfg + .minecraft/，最通用
 */

import type { PackProbe, ExportFormat, ExportResult } from '../../shared/types'

export type PackKind = 'modrinth' | 'curseforge' | 'multimc' | 'atlauncher' | 'plain'
export type { PackProbe, ExportFormat, ExportResult }

/* ------------------------------------------------------------------ 工具 */

function listZip(zip: AdmZip): string[] {
  return zip.getEntries().map((e) => e.entryName.replace(/\\/g, '/'))
}

function probeLoaderFromKindText(kind: string, ver: string): { loader?: LoaderType; loaderVersion?: string } {
  const k = kind.toLowerCase()
  if (k.includes('neoforge')) return { loader: 'neoforge', loaderVersion: ver }
  if (k.includes('forge')) return { loader: 'forge', loaderVersion: ver }
  if (k.includes('quilt')) return { loader: 'quilt', loaderVersion: ver }
  if (k.includes('fabric')) return { loader: 'fabric', loaderVersion: ver }
  return {}
}

function readJsonSafe<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

async function sha1Of(file: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1')
    const s = fs.createReadStream(file)
    s.on('data', (d) => h.update(d))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}

async function sha512Of(file: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha512')
    const s = fs.createReadStream(file)
    s.on('data', (d) => h.update(d))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}

/** CurseForge 指纹算法（murmur2 变体） */
function cfFingerprint(buf: Buffer): number {
  const m = 0x5bd1e995
  const r = 24
  let h = (1 ^ buf.length) >>> 0
  let i = 0
  while (buf.length - i >= 4) {
    let k =
      ((buf[i] & 0xff) | ((buf[i + 1] & 0xff) << 8) | ((buf[i + 2] & 0xff) << 16) | ((buf[i + 3] & 0xff) << 24)) >>> 0
    k = Math.imul(k, m) >>> 0
    k ^= k >>> r
    k = Math.imul(k, m) >>> 0
    h = Math.imul(h, m) >>> 0
    h ^= k
    i += 4
  }
  switch (buf.length - i) {
    case 3:
      h ^= (buf[i + 2] & 0xff) << 16
    // falls through
    case 2:
      h ^= (buf[i + 1] & 0xff) << 8
    // falls through
    case 1:
      h ^= buf[i] & 0xff
      h = Math.imul(h, m) >>> 0
  }
  h ^= h >>> 13
  h = Math.imul(h, m) >>> 0
  h ^= h >>> 15
  return h >>> 0
}

/** 这些内容不参与导出（日志、缓存、启动器自己的文件） */
const EXCLUDED_DIRS = ['logs', 'crash-reports', 'natives', '.cache', 'downloads', '.mixin.out', 'screenshots']
const EXCLUDED_FILES = [
  'rgl-instance.json',
  'usercache.json',
  'launcher_profiles.json',
  'launcher_accounts.json',
  'realms_persistence.json',
  '.DS_Store'
]

function shouldSkip(rel: string, versionId: string, includeSaves: boolean): boolean {
  const parts = rel.split('/')
  const first = parts[0]
  if (EXCLUDED_DIRS.includes(first)) return true
  if (!includeSaves && first === 'saves') return true
  const base = parts[parts.length - 1]
  if (EXCLUDED_FILES.includes(base)) return true
  if (rel === `${versionId}.json` || rel === `${versionId}.jar`) return true
  if (/^rgl-.*\.json$/.test(base)) return true
  return false
}

async function walk(root: string, rel = ''): Promise<string[]> {
  const out: string[] = []
  const dir = rel ? path.join(root, rel) : root
  let ents: fs.Dirent[]
  try {
    ents = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of ents) {
    const childRel = rel ? `${rel}/${ent.name}` : ent.name
    if (ent.isDirectory()) out.push(...(await walk(root, childRel)))
    else if (ent.isFile()) out.push(childRel)
  }
  return out
}

/* ------------------------------------------------------------------ 识别 */

/** 识别一个整合包压缩包的类型与版本信息（不落盘，只读目录） */
export async function probePack(archive: string): Promise<PackProbe> {
  let zip: AdmZip
  try {
    zip = new AdmZip(archive)
    zip.getEntries()
  } catch (e) {
    log.warn('读取整合包失败', archive, String(e))
    throw new Error(`整合包文件已损坏或不完整（${path.basename(archive)}）`)
  }
  const names = listZip(zip)
  const has = (p: string): boolean => names.includes(p)
  const fallbackName = path.basename(archive, path.extname(archive))

  // 1) Modrinth
  if (has('modrinth.index.json')) {
    const idx = JSON.parse(zip.getEntry('modrinth.index.json')!.getData().toString('utf8')) as {
      name?: string
      versionId?: string
      dependencies?: Record<string, string>
      files?: unknown[]
    }
    const deps = idx.dependencies ?? {}
    let loader: LoaderType | undefined
    let loaderVersion: string | undefined
    if (deps['fabric-loader']) {
      loader = 'fabric'
      loaderVersion = deps['fabric-loader']
    } else if (deps['quilt-loader']) {
      loader = 'quilt'
      loaderVersion = deps['quilt-loader']
    } else if (deps['neoforge']) {
      loader = 'neoforge'
      loaderVersion = deps['neoforge']
    } else if (deps['forge']) {
      loader = 'forge'
      loaderVersion = deps['forge']
    }
    return {
      archive,
      kind: 'modrinth',
      name: idx.name || fallbackName,
      mc: deps.minecraft,
      loader,
      loaderVersion,
      mods: Array.isArray(idx.files) ? idx.files.length : undefined,
      needsVersion: !deps.minecraft
    }
  }

  // 2) CurseForge / Twitch / FTB（manifest.json）
  if (has('manifest.json')) {
    const m = JSON.parse(zip.getEntry('manifest.json')!.getData().toString('utf8')) as {
      name?: string
      minecraft?: { version?: string; modLoaders?: { id: string; primary?: boolean }[] }
      targets?: { id?: string; type?: string; version?: string }[]
      files?: unknown[]
    }
    let mc = m.minecraft?.version
    let loader: LoaderType | undefined
    let loaderVersion: string | undefined
    const primary = m.minecraft?.modLoaders?.find((x) => x.primary) ?? m.minecraft?.modLoaders?.[0]
    if (primary?.id) {
      const dash = primary.id.indexOf('-')
      const kind = dash > 0 ? primary.id.slice(0, dash) : primary.id
      const ver = dash > 0 ? primary.id.slice(dash + 1) : ''
      const r = probeLoaderFromKindText(kind, ver)
      loader = r.loader
      loaderVersion = r.loaderVersion
    }
    // FTB App 的 manifest 用 targets 数组描述版本
    if (m.targets?.length) {
      const game = m.targets.find((t) => t.type === 'game')
      mc = mc ?? game?.version ?? game?.id
      const loaderTarget = m.targets.find((t) => t.type && t.type !== 'game')
      if (loaderTarget?.type) {
        const r = probeLoaderFromKindText(loaderTarget.type, loaderTarget.version ?? loaderTarget.id ?? '')
        loader = loader ?? r.loader
        loaderVersion = loaderVersion ?? r.loaderVersion
      }
    }
    return {
      archive,
      kind: 'curseforge',
      name: m.name || fallbackName,
      mc,
      loader,
      loaderVersion,
      mods: Array.isArray(m.files) ? m.files.length : undefined,
      needsVersion: !mc
    }
  }

  // 3) MultiMC / Prism
  if (has('mmc-pack.json')) {
    const cfg = has('instance.cfg') ? zip.getEntry('instance.cfg')!.getData().toString('utf8') : ''
    const nameFromCfg = /^name=(.+)$/m.exec(cfg)?.[1]?.trim()
    const pack = JSON.parse(zip.getEntry('mmc-pack.json')!.getData().toString('utf8')) as {
      components?: { uid?: string; version?: string }[]
    }
    let mc: string | undefined
    let loader: LoaderType | undefined
    let loaderVersion: string | undefined
    for (const c of pack.components ?? []) {
      const uid = (c.uid ?? '').toLowerCase()
      if (uid === 'net.minecraft') mc = c.version
      else if (uid.includes('forge') && !uid.includes('neo')) {
        loader = 'forge'
        loaderVersion = c.version
      } else if (uid.includes('neoforge')) {
        loader = 'neoforge'
        loaderVersion = c.version
      } else if (uid.includes('fabric')) {
        loader = 'fabric'
        loaderVersion = c.version
      } else if (uid.includes('quilt')) {
        loader = 'quilt'
        loaderVersion = c.version
      }
    }
    return {
      archive,
      kind: 'multimc',
      name: nameFromCfg || fallbackName,
      mc,
      loader,
      loaderVersion,
      needsVersion: !mc
    }
  }

  // 4) ATLauncher
  if (has('instance.json')) {
    const inst = JSON.parse(zip.getEntry('instance.json')!.getData().toString('utf8')) as {
      name?: string
      minecraftVersion?: string
      mods?: unknown[]
      loader?: string
    }
    return {
      archive,
      kind: 'atlauncher',
      name: inst.name || fallbackName,
      mc: inst.minecraftVersion,
      mods: Array.isArray(inst.mods) ? inst.mods.length : undefined,
      needsVersion: !inst.minecraftVersion
    }
  }

  // 5) 普通 zip：有 mods/config/.minecraft 就当成「只有覆盖文件」的包
  const hasContent = names.some(
    (n) => /^(\.minecraft\/)?(mods|config|resourcepacks|shaderpacks|defaultconfigs)\//.test(n) || n === 'options.txt'
  )
  if (hasContent) {
    const mods = names.filter((n) => /(^|\/)mods\/[^/]+\.jar$/i.test(n)).length
    return {
      archive,
      kind: 'plain',
      name: fallbackName,
      mods,
      needsVersion: true
    }
  }

  throw new Error('无法识别的整合包格式（支持 Modrinth mrpack、CurseForge zip、MultiMC/Prism、ATLauncher 与含 mods 的普通 zip）')
}

/* ------------------------------------------------------------------ 导入 */

export interface ImportOptions {
  curseApiKey?: string
  /** 包里没有声明版本时由用户指定 */
  mc?: string
  loader?: '' | LoaderType
  loaderVersion?: string
  /** 自定义实例名 */
  name?: string
}

async function ensureBase(
  gameDir: string,
  mc: string,
  loader: LoaderType | undefined,
  loaderVersion: string | undefined,
  onProgress: Progress
): Promise<string> {
  if (loader && loaderVersion) {
    onProgress({ progress: 0.06, message: `安装 ${loader} ${loaderVersion}（${mc}）` })
    const r = await installLoader(gameDir, mc, loader, loaderVersion, (p) =>
      onProgress({ progress: 0.06 + p.progress * 0.5, message: p.message, speed: p.speed, active: p.active })
    )
    return r.versionId
  }
  const gp = gamePaths(gameDir)
  const jsonOk = fs.existsSync(path.join(gp.versions, mc, `${mc}.json`))
  const jarOk = fs.existsSync(path.join(gp.versions, mc, `${mc}.jar`))
  if (!jsonOk || !jarOk) {
    onProgress({ progress: 0.06, message: `安装基础版本 ${mc}` })
    await installVanilla(gameDir, mc, (p) => onProgress({ progress: 0.06 + p.progress * 0.5, message: p.message, speed: p.speed, active: p.active }))
  }
  return mc
}

/** 解压后判断「内容根」：MultiMC 的 .minecraft、单一顶层目录、或解压目录本身 */
function findContentRoot(tmp: string): string {
  const names = fs.readdirSync(tmp)
  if (names.includes('.minecraft') && fs.statSync(path.join(tmp, '.minecraft')).isDirectory()) {
    return path.join(tmp, '.minecraft')
  }
  const dirs = names.filter((n) => {
    try {
      return fs.statSync(path.join(tmp, n)).isDirectory()
    } catch {
      return false
    }
  })
  if (dirs.length === 1) {
    const inner = path.join(tmp, dirs[0])
    if (fs.existsSync(path.join(inner, '.minecraft'))) return path.join(inner, '.minecraft')
    if (fs.existsSync(path.join(inner, 'mods')) || fs.existsSync(path.join(inner, 'config'))) return inner
  }
  return tmp
}

/** 把解压出来的内容拷进实例目录（跳过版本本体与日志） */
async function copyContent(src: string, dest: string, versionId: string, includeSaves = true): Promise<number> {
  let n = 0
  const files = await walk(src)
  for (const rel of files) {
    if (shouldSkip(rel, versionId, includeSaves)) continue
    const from = path.join(src, ...rel.split('/'))
    const to = path.join(dest, ...rel.split('/'))
    await fsp.mkdir(path.dirname(to), { recursive: true })
    await fsp.copyFile(from, to)
    n++
  }
  return n
}

/** 统一导入入口：识别格式 → 装基础版本 → 建实例 → 落内容 → 摊平 → 自检补全 */
export async function importPack(
  gameDir: string,
  archive: string,
  opts: ImportOptions,
  onProgress: Progress
): Promise<ModpackInstallResult & { kind: PackKind }> {
  const probe = await probePack(archive)
  onProgress({ progress: 0.01, message: `识别为 ${KIND_LABEL[probe.kind]} 整合包：${probe.name}` })

  if (probe.kind === 'modrinth') {
    const r = await installMrpack(gameDir, archive, (p) => onProgress({ progress: 0.02 + p.progress * 0.96, message: p.message, speed: p.speed, active: p.active }))
    await finishImport(gameDir, r.versionId, probe, r.name, onProgress)
    return { ...r, kind: probe.kind }
  }
  if (probe.kind === 'curseforge') {
    const r = await installCursePack(
      gameDir,
      archive,
      opts.curseApiKey ?? store.settings.curseforgeApiKey ?? '',
      (p) => onProgress({ progress: 0.02 + p.progress * 0.96, message: p.message, speed: p.speed, active: p.active })
    )
    await finishImport(gameDir, r.versionId, probe, r.name, onProgress)
    return { ...r, kind: probe.kind }
  }

  // MultiMC / ATLauncher / 普通 zip：需要 MC 版本
  const mc = probe.mc ?? opts.mc
  if (!mc) throw new Error('这个整合包没有声明 Minecraft 版本，请先选择版本与加载器再导入')
  const loader = (opts.loader || probe.loader || '') as LoaderType | ''
  const loaderVersion = opts.loaderVersion || probe.loaderVersion || ''

  const baseId = await ensureBase(
    gameDir,
    mc,
    loader ? (loader as LoaderType) : undefined,
    loaderVersion || undefined,
    (p) => onProgress({ ...p, progress: Math.min(0.6, p.progress) })
  )

  const name = opts.name?.trim() || probe.name
  const instanceId = uniqueInstanceId(gameDir, safeInstanceName(name))
  const dir = createInstanceVersion(gameDir, instanceId, baseId)
  await setIsolated(instanceId, true)
  writeInstanceMeta(gameDir, {
    id: instanceId,
    name,
    mc,
    loader: loader || undefined,
    loaderVersion: loaderVersion || undefined,
    kind: probe.kind,
    sourceName: path.basename(archive),
    createdAt: Date.now()
  })

  const tmp = path.join(launcherDataDirSafe(), 'tmp', `import-${Date.now()}`)
  ensureDir(tmp)
  onProgress({ progress: 0.62, message: '解压整合包内容' })
  new AdmZip(archive).extractAllTo(tmp, true)

  // ATLauncher 的 mods 清单里若有直链，优先按清单下载（zip 里通常没有 jar）
  if (probe.kind === 'atlauncher') await downloadAtlMods(tmp, dir, onProgress)

  onProgress({ progress: 0.72, message: '写入实例文件' })
  const root = findContentRoot(tmp)
  const copied = await copyContent(root, dir, instanceId, true)
  await fsp.rm(tmp, { recursive: true, force: true })

  onProgress({ progress: 0.86, message: `整理实例（${copied} 个文件）` })
  await flattenAfterInstall(gameDir, instanceId)

  onProgress({ progress: 0.92, message: '检查实例环境' })
  await ensureInstanceEnvironment(gameDir, instanceId, (msg, ratio) =>
    onProgress({ progress: 0.92 + (ratio ?? 0) * 0.07, message: msg })
  )
  onProgress({ progress: 1, message: '整合包导入完成' })
  return { versionId: instanceId, instanceDir: dir, name, skipped: [], kind: probe.kind }
}

const KIND_LABEL: Record<PackKind, string> = {
  modrinth: 'Modrinth',
  curseforge: 'CurseForge',
  multimc: 'MultiMC/Prism',
  atlauncher: 'ATLauncher',
  plain: '普通'
}

/** 安装/导入完成后：补元信息 + 自检 */
async function finishImport(
  gameDir: string,
  versionId: string,
  probe: PackProbe,
  name: string,
  onProgress: Progress
): Promise<void> {
  const meta = readInstanceMeta(gameDir, versionId)
  writeInstanceMeta(gameDir, {
    id: versionId,
    name,
    mc: probe.mc ?? meta?.mc ?? '',
    loader: probe.loader ?? meta?.loader,
    loaderVersion: probe.loaderVersion ?? meta?.loaderVersion,
    kind: probe.kind,
    sourceName: path.basename(probe.archive),
    createdAt: Date.now()
  })
  onProgress({ progress: 0.97, message: '检查实例环境' })
  await ensureInstanceEnvironment(gameDir, versionId, (msg, ratio) =>
    onProgress({ progress: 0.97 + (ratio ?? 0) * 0.02, message: msg })
  )
}

/** ATLauncher 的 instance.json 里 mods 可能带直链，按清单补齐 mods 目录 */
async function downloadAtlMods(tmp: string, instanceDirPath: string, onProgress: Progress): Promise<void> {
  const inst = readJsonSafe<{ mods?: { fileName?: string; url?: string; download?: string }[] }>(
    path.join(tmp, 'instance.json')
  )
  const mods = inst?.mods ?? []
  const items: { url: string; dest: string }[] = []
  const destDir = path.join(instanceDirPath, 'mods')
  ensureDir(destDir)
  for (const m of mods) {
    const url = m.url ?? m.download
    if (!url || !m.fileName) continue
    items.push({ url, dest: path.join(destDir, path.basename(m.fileName)) })
  }
  if (!items.length) return
  onProgress({ progress: 0.68, message: `下载 ATLauncher 模组 ${items.length} 个` })
  const dl = new Downloader({
    concurrency: downloadConcurrency(),
    onProgress: (p) =>
      onProgress({
        progress: 0.68,
        message: `下载模组 ${p.done}/${p.total}${p.current ? ' · ' + p.current : ''}`,
        speed: p.speed,
        active: p.active
      })
  })
  await dl.run(items.map((i) => ({ ...i, optional: true })))
}

/* ------------------------------------------------------------------ 导出 */

export interface ExportOptions {
  includeSaves?: boolean
  curseApiKey?: string
  version?: string
}

interface ModEntry {
  file: string
  name: string
  sha1: string
  sha512: string
}

async function collectMods(dir: string): Promise<ModEntry[]> {
  const modsDir = path.join(dir, 'mods')
  const out: ModEntry[] = []
  let ents: string[] = []
  try {
    ents = await fsp.readdir(modsDir)
  } catch {
    return out
  }
  for (const name of ents) {
    if (!/\.jar$/i.test(name)) continue
    const file = path.join(modsDir, name)
    out.push({ file, name, sha1: await sha1Of(file), sha512: await sha512Of(file) })
  }
  return out
}

/** Modrinth 反查（走 MCIM 镜像，失败回落官方）：sha1 → 版本信息（带下载地址） */
interface MrVersion {
  id: string
  project_id: string
  files: { url: string; filename: string; size: number; primary: boolean; hashes: { sha1?: string } }[]
}

const MR_BASES = ['https://mod.mcimirror.top/modrinth/v2', 'https://api.modrinth.com/v2']

async function lookupModrinth(mods: ModEntry[]): Promise<Map<string, MrVersion>> {
  const map = new Map<string, MrVersion>()
  const hashes = mods.map((m) => m.sha1)
  for (let i = 0; i < hashes.length; i += 80) {
    const batch = hashes.slice(i, i + 80)
    for (const base of MR_BASES) {
      try {
        const res = await fetchJson<Record<string, MrVersion>>(`${base}/version_files`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hashes: batch, algorithm: 'sha1' }),
          retries: 1
        })
        for (const [hash, v] of Object.entries(res ?? {})) map.set(hash, v)
        break
      } catch (e) {
        log.warn(`Modrinth 文件反查失败（${base}）`, String(e))
      }
    }
  }
  return map
}

interface CfMatch {
  file?: { id: number; modId: number; fileName?: string }
}

async function lookupCurse(
  mods: ModEntry[],
  apiKey: string,
  onProgress?: (done: number, total: number, hits: number, via: string) => void,
  opts?: { budgetMs?: number; concurrency?: number; candidates?: number }
): Promise<{ map: Map<string, CfMatch>; via: string; aborted: boolean }> {
  const map = new Map<string, CfMatch>()

  if (apiKey) {
    // 有 Key：官方 /fingerprints 最准
    const prints: { fp: number; sha1: string }[] = []
    for (const m of mods) {
      try {
        const buf = await fsp.readFile(m.file)
        prints.push({ fp: cfFingerprint(buf), sha1: m.sha1 })
      } catch {
        /* 单个文件读失败就跳过 */
      }
    }
    if (!prints.length) return { map, via: '', aborted: false }
    try {
      const { matches, via } = await cfFingerprintMatches(
        prints.map((p) => p.fp),
        apiKey,
        (done, total, src) => onProgress?.(done, total, map.size, src)
      )
      log.info(`CurseForge 指纹反查：${matches.length}/${prints.length} 命中（${via}）`)
      for (const match of matches) {
        if (match.fingerprint == null || !match.file) continue
        const hit = prints.find((b) => b.fp === match.fingerprint)
        if (hit) map.set(hit.sha1, { file: match.file })
      }
      return { map, via, aborted: false }
    } catch (e) {
      log.warn('CurseForge 指纹反查失败，这批模组将放进 overrides', String(e))
      return { map, via: '', aborted: false }
    }
  }

  // 无 Key：镜像指纹库是空的，改用 sha1 比对项目文件列表（准确且不挑 Key）
  const res = await cfSha1Lookup(
    mods.map((m) => ({ sha1: m.sha1, name: m.name })),
    '',
    onProgress,
    opts
  )
  for (const [sha, h] of res.map) {
    map.set(sha, { file: { id: h.fileId, modId: h.projectId, fileName: h.fileName } })
  }
  log.info(`CurseForge sha1 反查：${map.size}/${mods.length} 命中（${res.via || '无'}）`)
  return { map, via: res.via, aborted: res.aborted }
}

/** 往 zip 里加一个目录（保留相对路径），可过滤 */
async function addTree(
  zip: AdmZip,
  root: string,
  zipPrefix: string,
  versionId: string,
  includeSaves: boolean,
  onFile?: (rel: string) => void
): Promise<number> {
  const files = await walk(root)
  let n = 0
  for (const rel of files) {
    if (shouldSkip(rel, versionId, includeSaves)) continue
    const posixDir = path.posix.dirname(rel)
    const dirInZip = posixDir === '.' ? zipPrefix.replace(/\/+$/, '') : `${zipPrefix.replace(/\/+$/, '')}/${posixDir}`
    zip.addLocalFile(path.join(root, ...rel.split('/')), dirInZip)
    onFile?.(rel)
    n++
  }
  return n
}

function zipWrite(zip: AdmZip, dest: string): void {
  ensureDir(path.dirname(dest))
  zip.writeZip(dest)
}

/** 导出实例为整合包 */
export async function exportInstance(
  gameDir: string,
  versionId: string,
  format: ExportFormat,
  dest: string,
  opts: ExportOptions,
  onProgress: Progress
): Promise<ExportResult> {
  const dir = contentDirFor(versionId)
  if (!fs.existsSync(dir)) throw new Error('实例目录不存在')
  const meta = readInstanceMeta(gameDir, versionId)
  const mc = meta?.mc
  if (!mc) throw new Error('读不出这个实例的 Minecraft 版本，无法导出（可先由启动器修复一次环境）')
  const loader = meta?.loader && meta.loader !== 'vanilla' && meta.loader !== 'unknown' ? meta.loader : undefined
  const loaderVersion = meta?.loaderVersion
  const packVersion = opts.version?.trim() || '1.0.0'
  const includeSaves = !!opts.includeSaves

  onProgress({ progress: 0.02, message: '扫描实例文件' })
  const mods = await collectMods(dir)

  const zip = new AdmZip()
  let declared = 0
  let bundled = 0

  if (format === 'mrpack') {
    onProgress({ progress: 0.08, message: `反查 Modrinth 文件（${mods.length} 个模组）` })
    const lookup = await lookupModrinth(mods)
    const files: {
      path: string
      hashes: { sha1: string; sha512: string }
      env?: { client?: string; server?: string }
      downloads: string[]
      fileSize: number
    }[] = []
    let done = 0
    for (const m of mods) {
      const hit = lookup.get(m.sha1)
      if (hit) {
        const f = hit.files.find((x) => x.primary) ?? hit.files[0]
        if (f?.url) {
          files.push({
            path: `mods/${m.name}`,
            hashes: { sha1: m.sha1, sha512: m.sha512 },
            env: { client: 'required', server: 'required' },
            downloads: [f.url],
            fileSize: fs.statSync(m.file).size
          })
          declared++
        }
      } else {
        zip.addLocalFile(m.file, 'overrides/mods')
        bundled++
      }
      done++
      onProgress({ progress: 0.08 + (done / Math.max(mods.length, 1)) * 0.45, message: `核对模组 ${done}/${mods.length}` })
    }

    const index = {
      formatVersion: 1,
      game: 'minecraft',
      versionId: packVersion,
      name: meta?.name || versionId,
      summary: `由 RGL 导出（${mc}${loader ? ` · ${loader} ${loaderVersion ?? ''}` : ''}）`,
      files,
      dependencies: {
        minecraft: mc,
        ...(loader === 'fabric' && loaderVersion ? { 'fabric-loader': loaderVersion } : {}),
        ...(loader === 'quilt' && loaderVersion ? { 'quilt-loader': loaderVersion } : {}),
        ...(loader === 'forge' && loaderVersion ? { forge: loaderVersion } : {}),
        ...(loader === 'neoforge' && loaderVersion ? { neoforge: loaderVersion } : {})
      }
    }
    zip.addFile('modrinth.index.json', Buffer.from(JSON.stringify(index, null, 2), 'utf8'))
    onProgress({ progress: 0.56, message: '打包配置与资源包' })
    await addTree(zip, dir, 'overrides/', versionId, includeSaves)
    zipWrite(zip, dest)
    onProgress({ progress: 1, message: `已导出 Modrinth 整合包（${declared} 个模组写入清单）` })
    return {
      path: dest,
      format,
      mods: mods.length,
      declared,
      bundled,
      note: bundled ? `${bundled} 个模组没有 Modrinth 元数据，已放进 overrides 一起打包` : undefined
    }
  }

  if (format === 'curseforge') {
    const apiKey = opts.curseApiKey ?? store.settings.curseforgeApiKey ?? ''
    const files: { projectID: number; fileID: number; required: boolean }[] = []
    // 有没有 Key 都先尝试反查：无 Key 时走社区镜像（MCIM），命中就写进清单，不命中才进 overrides
    if (mods.length) {
      onProgress({
        progress: 0.08,
        message: `反查 CurseForge 文件（${mods.length} 个模组，${apiKey ? '官方 API' : '社区镜像'}）`
      })
      const lookup = await lookupCurse(
        mods,
        apiKey,
        (done, total, hits) => {
          onProgress({
            progress: 0.08 + (done / Math.max(total, 1)) * 0.45,
            message: `反查 CurseForge 文件 ${done}/${total}（已命中 ${hits}）`
          })
        },
        // 预算按实例规模放大：每个模组 ~0.9s（并发 6 后约 0.15s），再留一倍余量
        {
          budgetMs: Math.min(20 * 60_000, Math.max(150_000, mods.length * 1800)),
          concurrency: 6,
          candidates: mods.length > 150 ? 6 : 5
        }
      )
      let done = 0
      for (const m of mods) {
        const hit = lookup.map.get(m.sha1)
        if (hit?.file?.id && hit.file.modId) {
          files.push({ projectID: hit.file.modId, fileID: hit.file.id, required: true })
          declared++
        } else {
          zip.addLocalFile(m.file, 'overrides/mods')
          bundled++
        }
        done++
        if (done % 25 === 0) {
          onProgress({ progress: 0.08 + (done / mods.length) * 0.45, message: `核对模组 ${done}/${mods.length}` })
        }
      }
    }
    const manifest = {
      minecraft: {
        version: mc,
        modLoaders: loader && loaderVersion ? [{ id: `${loader}-${loaderVersion}`, primary: true }] : []
      },
      manifestType: 'minecraftModpack',
      manifestVersion: 1,
      name: meta?.name || versionId,
      version: packVersion,
      author: 'RGL (Rastar Group Launcher)',
      files,
      overrides: 'overrides'
    }
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'))
    onProgress({ progress: 0.56, message: '打包配置与资源包' })
    await addTree(zip, dir, 'overrides/', versionId, includeSaves)
    zipWrite(zip, dest)
    onProgress({ progress: 1, message: `已导出 CurseForge 整合包（${declared} 个模组写入清单）` })
    return {
      path: dest,
      format,
      mods: mods.length,
      declared,
      bundled,
      note: bundled
        ? `${bundled} 个模组没能匹配到 CurseForge 文件，已放进 overrides（CurseForge App 仍可正常安装）`
        : undefined
    }
  }

  // MultiMC / Prism
  const components: { uid: string; version: string; cachedName?: string }[] = [
    { uid: 'net.minecraft', version: mc, cachedName: 'Minecraft' }
  ]
  if (loader && loaderVersion) {
    if (loader === 'forge') components.push({ uid: 'net.minecraftforge', version: loaderVersion })
    else if (loader === 'neoforge') components.push({ uid: 'net.neoforged', version: loaderVersion })
    else if (loader === 'fabric') components.push({ uid: 'net.fabricmc.fabric-loader', version: loaderVersion })
    else if (loader === 'quilt') components.push({ uid: 'org.quiltmc.quilt-loader', version: loaderVersion })
  }
  zip.addFile(
    'mmc-pack.json',
    Buffer.from(JSON.stringify({ formatVersion: 1, components }, null, 2), 'utf8')
  )
  zip.addFile(
    'instance.cfg',
    Buffer.from(
      `InstanceType=OneSix\nname=${meta?.name || versionId}\nExportVersion=1\n`,
      'utf8'
    )
  )
  onProgress({ progress: 0.2, message: '打包 .minecraft 目录' })
  let n = 0
  const total = (await walk(dir)).length || 1
  await addTree(zip, dir, '.minecraft/', versionId, includeSaves, () => {
    n++
    if (n % 25 === 0) onProgress({ progress: 0.2 + (n / total) * 0.7, message: `打包 ${n}/${total}` })
  })
  zipWrite(zip, dest)
  onProgress({ progress: 1, message: '已导出 MultiMC/Prism 实例包' })
  return {
    path: dest,
    format,
    mods: mods.length,
    declared: 0,
    bundled: mods.length,
    note: 'MultiMC/Prism 没有远程清单，所有文件都在包里'
  }
}

export function defaultExportName(gameDir: string, versionId: string, format: ExportFormat): string {
  const meta = readInstanceMeta(gameDir, versionId)
  const base = safeInstanceName(meta?.name || versionId)
  const ext = format === 'mrpack' ? 'mrpack' : 'zip'
  return `${base}-RGL.${ext}`
}
