import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import AdmZip from 'adm-zip'
import type { ModFile } from '../../shared/types'
import { log } from '../log'
import { launcherDataDirSafe } from '../paths'
import { mcmodChineseName } from './mcmod'
import { mapLimit, readZipEntries } from './zip-read'

/**
 * 模组管理：扫描模组目录、解析元数据（Fabric / Quilt / Forge / NeoForge / 旧版 mcmod.info）
 * 支持启用/禁用（重命名 .disabled）、删除
 *
 * 性能要点（整合包动辄 400+ 个模组）：
 * 1. 全部改异步：文件句柄 + readdir/stat 并发，主进程不再被同步 IO 卡住；
 * 2. 只读 zip 的中央目录和目标条目，不再把整包读进内存；
 * 3. 解析结果按「文件大小 + 修改时间」缓存到启动器缓存目录，二次进入页面基本是纯内存操作；
 * 4. 解析并发 16 路，并通过回调把进度报给界面。
 */

interface ModMeta {
  modId?: string
  name?: string
  version?: string
  description?: string
  authors?: string[]
  icon?: string
  loader?: string
}

/** 元数据缓存（单个实例一份） */
interface MetaCacheEntry {
  size: number
  mtimeMs: number
  meta: ModMeta
  /** 图标缓存文件名（data URL 文本），没有图标则为空 */
  iconFile?: string
}

interface MetaCache {
  version: number
  entries: Record<string, MetaCacheEntry>
}

const CACHE_VERSION = 1
const PARSE_CONCURRENCY = 16
const MAX_ICON_BYTES = 96 * 1024
const META_ENTRIES = [
  'fabric.mod.json',
  'quilt.mod.json',
  'META-INF/neoforge.mods.toml',
  'META-INF/mods.toml',
  'mcmod.info'
]

function cachePaths(modsDir: string): { root: string; index: string; iconDir: string } {
  const hash = crypto.createHash('sha1').update(path.resolve(modsDir).toLowerCase()).digest('hex').slice(0, 16)
  const root = path.join(launcherDataDirSafe(), 'cache', 'modmeta', hash)
  return { root, index: path.join(root, 'index.json'), iconDir: path.join(root, 'icons') }
}

async function loadCache(file: string): Promise<MetaCache> {
  try {
    const j = JSON.parse(await fsp.readFile(file, 'utf8')) as MetaCache
    if (j?.version === CACHE_VERSION && j.entries) return j
  } catch {
    /* 没有缓存或缓存损坏都当空缓存 */
  }
  return { version: CACHE_VERSION, entries: {} }
}

async function saveCache(file: string, cache: MetaCache): Promise<void> {
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, JSON.stringify(cache), 'utf8')
  } catch (e) {
    log.warn('写入模组元数据缓存失败', String(e))
  }
}

export interface ListModsOptions {
  /** 每处理完一个模组回调一次（已做节流），用于界面显示进度 */
  onProgress?: (done: number, total: number) => void
}

export async function listMods(modsDir: string, options: ListModsOptions = {}): Promise<ModFile[]> {
  let ents: fs.Dirent[]
  try {
    ents = await fsp.readdir(modsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const files = ents.filter((e) => e.isFile() && /\.jar(\.disabled)?$/i.test(e.name))
  if (files.length === 0) return []

  const total = files.length
  let done = 0
  let lastReport = 0
  const report = (force = false): void => {
    done++
    const now = Date.now()
    if (force || now - lastReport > 80 || done === total) {
      lastReport = now
      options.onProgress?.(done, total)
    }
  }

  const { iconDir, index: cacheFile } = cachePaths(modsDir)
  const cache = await loadCache(cacheFile)
  const nextEntries: Record<string, MetaCacheEntry> = {}
  /** 文件修改时间：去重时同版本号按「新的留下」取舍 */
  const mtimes = new Map<string, number>()

  const mods = await mapLimit(files, PARSE_CONCURRENCY, async (f): Promise<ModFile> => {
    const full = path.join(modsDir, f.name)
    const enabled = !f.name.toLowerCase().endsWith('.disabled')
    const base = f.name.replace(/\.disabled$/i, '')
    let size = 0
    let mtimeMs = 0
    try {
      const st = await fsp.stat(full)
      size = st.size
      mtimeMs = st.mtimeMs
    } catch {
      /* 文件刚好被删掉：下面按 0 处理 */
    }
    mtimes.set(f.name, mtimeMs)

    let entry = cache.entries[f.name]
    if (!entry || entry.size !== size || entry.mtimeMs !== mtimeMs) {
      let meta: ModMeta = {}
      let iconFile: string | undefined
      try {
        const parsed = await readModMeta(full)
        meta = parsed.meta
        if (parsed.icon) {
          iconFile = `${crypto.createHash('sha1').update(`${f.name}:${size}`).digest('hex')}.txt`
          const iconPath = path.join(iconDir, iconFile)
          await fsp.mkdir(iconDir, { recursive: true })
          await fsp.writeFile(iconPath, parsed.icon, 'utf8').catch(() => undefined)
        }
      } catch (e) {
        log.warn('解析模组元数据失败', f.name, String(e))
      }
      entry = { size, mtimeMs, meta, iconFile }
    }

    nextEntries[f.name] = entry
    let icon = entry.meta.icon
    if (entry.iconFile) {
      try {
        icon = await fsp.readFile(path.join(iconDir, entry.iconFile), 'utf8')
      } catch {
        /* 图标缓存丢了就不显示图标，不影响其它信息 */
      }
    } else {
      icon = undefined
    }

    report()
    return {
      fileName: f.name,
      path: full,
      size,
      enabled,
      name: entry.meta.name ?? base.replace(/\.jar$/i, ''),
      version: entry.meta.version,
      modId: entry.meta.modId,
      description: entry.meta.description,
      authors: entry.meta.authors,
      icon,
      loader: entry.meta.loader
    }
  })

  // 同一 modId 的多份文件（整包自带的旧版本、手动装重了）自动禁用并标红
  const disabled = await dedupeByModId(modsDir, mods, mtimes, nextEntries)

  // 中文核对结果（mcmod）直接挂在条目上，界面用它做 [中文名] 前缀
  const cn = await loadCnMap(modsDir)
  for (const m of mods) {
    const hit = cn[cnMapKey(m.modId, m.fileName)]
    if (hit?.cn) m.cnName = hit.cn
  }

  await saveCache(cacheFile, { version: CACHE_VERSION, entries: nextEntries })
  void pruneIcons(iconDir, nextEntries)
  if (disabled.length) log.info(`模组去重：自动禁用 ${disabled.length} 个重复文件（${disabled.join(', ')}）`)
  return mods.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
}

/** 删掉已经被替换/删除的模组留下的图标缓存（不阻塞返回） */
async function pruneIcons(iconDir: string, entries: Record<string, MetaCacheEntry>): Promise<void> {
  try {
    const used = new Set(Object.values(entries).map((e) => e.iconFile).filter(Boolean) as string[])
    const files = await fsp.readdir(iconDir)
    await mapLimit(
      files.filter((f) => !used.has(f)),
      8,
      (f) => fsp.rm(path.join(iconDir, f), { force: true }).catch(() => undefined)
    )
  } catch {
    /* 缓存目录还不存在时忽略 */
  }
}

/** 解析结果：元数据 + 图标（data URL） */
async function readModMeta(
  jarFile: string,
  opts: { icon?: boolean } = {}
): Promise<{ meta: ModMeta; icon?: string }> {
  const wantIcon = opts.icon !== false
  let entries: Map<string, Buffer>
  try {
    entries = await readZipEntries(jarFile, META_ENTRIES, { maxEntryBytes: 4 * 1024 * 1024 })
  } catch (e) {
    // 少见的压缩方式/加密包：退回 AdmZip 整包解析，保证还能读到信息
    log.warn('定向读取 zip 失败，回退 AdmZip', path.basename(jarFile), String(e))
    entries = new Map()
  }
  const text = (name: string): string | null => {
    const b = entries.get(name.toLowerCase())
    return b ? b.toString('utf8') : null
  }
  if (entries.size === 0) {
    return { meta: readModMetaWithAdmZip(jarFile) }
  }

  const iconUrl = async (iconPath: string | undefined, json: any): Promise<string | undefined> => {
    const candidates = [iconPath, json?.icon].filter(Boolean) as string[]
    for (const c of candidates) {
      try {
        const r = await readZipEntries(jarFile, [c], { maxEntryBytes: MAX_ICON_BYTES })
        const buf = r.get(c.replace(/^\//, '').toLowerCase())
        if (!buf) continue
        const ext = path.extname(c).toLowerCase().replace('.', '') || 'png'
        return `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${buf.toString('base64')}`
      } catch {
        /* 换下一个候选 */
      }
    }
    return undefined
  }

  const fabric = text('fabric.mod.json')
  if (fabric) {
    const j = JSON.parse(fabric)
    const authors = Array.isArray(j.authors)
      ? j.authors.map((a: any) => (typeof a === 'string' ? a : a.name)).filter(Boolean)
      : j.author
        ? [String(j.author)]
        : []
    return {
      meta: {
        modId: j.id,
        name: j.name ?? j.id,
        version: j.version,
        description: typeof j.description === 'string' ? j.description : '',
        authors,
        loader: 'fabric'
      },
      icon: wantIcon ? await iconUrl(undefined, j) : undefined
    }
  }

  const quilt = text('quilt.mod.json')
  if (quilt) {
    const j = JSON.parse(quilt)
    const q = j.quilt_loader ?? {}
    return {
      meta: {
        modId: q.id,
        name: q.metadata?.name ?? q.id,
        version: q.version,
        description: q.metadata?.description,
        authors: (q.metadata?.contributors ?? []).map((k: string) => k),
        loader: 'quilt'
      },
      icon: wantIcon ? await iconUrl(q.metadata?.icon, q.metadata) : undefined
    }
  }

  const neoToml = text('META-INF/neoforge.mods.toml')
  const toml = neoToml ?? text('META-INF/mods.toml')
  if (toml) {
    const loader = neoToml ? 'neoforge' : 'forge'
    const block = toml.split(/\[\[mods\]\]/i)[1] ?? ''
    const get = (key: string): string | undefined => {
      const m = block.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']*)["']`, 'mi'))
      return m?.[1]
    }
    const logoFile = get('logoFile')
    return {
      meta: {
        modId: get('modId'),
        name: get('displayName') ?? get('modId'),
        version: get('version'),
        description: get('description'),
        authors: get('authors') ? get('authors')!.split(',').map((s) => s.trim()) : undefined,
        loader
      },
      icon: logoFile && wantIcon ? await iconUrl(logoFile, {}) : undefined
    }
  }

  const mcmod = text('mcmod.info')
  if (mcmod) {
    const arr = JSON.parse(mcmod)
    const j = Array.isArray(arr) ? arr[0] : arr.modList?.[0] ?? arr
    return {
      meta: {
        modId: j.modid,
        name: j.name,
        version: j.version,
        description: j.description,
        authors: j.authorList ?? (j.author ? [j.author] : undefined),
        loader: 'forge'
      },
      icon: j.logoFile && wantIcon ? await iconUrl(j.logoFile, {}) : undefined
    }
  }
  return { meta: {} }
}

/** 兜底：老路径（整包读入），只在定向读取失败时使用 */
function readModMetaWithAdmZip(jarFile: string): ModMeta {
  const zip = new AdmZip(jarFile)
  const text = (name: string): string | null => {
    const e = zip.getEntry(name)
    return e ? e.getData().toString('utf8') : null
  }
  const fabric = text('fabric.mod.json')
  if (fabric) {
    const j = JSON.parse(fabric)
    return { modId: j.id, name: j.name ?? j.id, version: j.version, loader: 'fabric' }
  }
  const toml = text('META-INF/neoforge.mods.toml') ?? text('META-INF/mods.toml')
  if (toml) {
    const block = toml.split(/\[\[mods\]\]/i)[1] ?? ''
    const get = (key: string): string | undefined => {
      const m = block.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']*)["']`, 'mi'))
      return m?.[1]
    }
    return { modId: get('modId'), name: get('displayName') ?? get('modId'), version: get('version'), loader: 'forge' }
  }
  return {}
}

export async function toggleMod(modsDir: string, fileName: string): Promise<string> {
  const src = path.join(modsDir, fileName)
  if (!fs.existsSync(src)) throw new Error('模组不存在')
  const disabled = fileName.toLowerCase().endsWith('.disabled')
  const dest = disabled
    ? path.join(modsDir, fileName.replace(/\.disabled$/i, ''))
    : path.join(modsDir, `${fileName}.disabled`)
  await fsp.rename(src, dest)
  return path.basename(dest)
}

export async function deleteMod(modsDir: string, fileName: string): Promise<void> {
  const p = path.join(modsDir, fileName)
  if (path.dirname(p) !== path.resolve(modsDir)) throw new Error('非法路径')
  await fsp.rm(p, { force: true })
}

export function modsDirFor(contentDir: string): string {
  return path.join(contentDir, 'mods')
}

/* ------------------------------ 版本号比较 ------------------------------ */

/** 模组版本号比较（1.2.0-hotfix2 > 1.2.0，mc1.20.1-2.3 > 2.2） */
export function compareModVersion(a?: string, b?: string): number {
  const split = (v?: string): string[] => (v ?? '').toLowerCase().split(/[^0-9a-z]+/).filter(Boolean)
  const pa = split(a)
  const pb = split(b)
  const n = Math.max(pa.length, pb.length)
  for (let i = 0; i < n; i++) {
    const x = pa[i]
    const y = pb[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const d = Number(x) - Number(y)
      if (d) return d
    } else if (nx !== ny) {
      return nx ? 1 : -1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/* --------------------------- 重复检测 / 自动禁用 --------------------------- */

/**
 * 同一个 modId 出现多份文件时（整包自带的旧版本没删、手动装重了），
 * 保留版本号最高（版本相同取修改时间最新）的那份，其余自动改名为 .disabled 并标红。
 */
async function dedupeByModId(
  modsDir: string,
  mods: ModFile[],
  mtimes: Map<string, number>,
  nextEntries: Record<string, MetaCacheEntry>
): Promise<string[]> {
  const groups = new Map<string, ModFile[]>()
  for (const m of mods) {
    const key = m.modId?.trim().toLowerCase()
    if (!key) continue
    const arr = groups.get(key)
    if (arr) arr.push(m)
    else groups.set(key, [m])
  }
  const disabled: string[] = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const ranked = [...group].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
      const c = compareModVersion(a.version, b.version)
      if (c !== 0) return -c
      return (mtimes.get(b.fileName) ?? 0) - (mtimes.get(a.fileName) ?? 0)
    })
    const keeper = ranked[0]
    for (const m of group) {
      m.duplicates = group.length
      if (m === keeper) continue
      m.duplicate = true
      m.duplicateOf = keeper.fileName
      if (!m.enabled || !keeper.enabled) continue
      try {
        const from = path.join(modsDir, m.fileName)
        const to = `${from}.disabled`
        await fsp.rename(from, to)
        const entry = nextEntries[m.fileName]
        if (entry) {
          nextEntries[`${m.fileName}.disabled`] = entry
          delete nextEntries[m.fileName]
        }
        disabled.push(m.fileName)
        m.fileName = `${m.fileName}.disabled`
        m.path = to
        m.enabled = false
      } catch (e) {
        log.warn('自动禁用重复模组失败', m.fileName, String(e))
      }
    }
  }
  return disabled
}

/* ------------------------------- 模组身份 ------------------------------- */

export interface ModIdentity {
  modId?: string
  name?: string
  version?: string
}

/** 只读身份（不取图标），用于下载后判断这是什么模组 */
export async function readModIdentity(jarFile: string): Promise<ModIdentity> {
  try {
    const { meta } = await readModMeta(jarFile, { icon: false })
    return { modId: meta.modId, name: meta.name, version: meta.version }
  } catch (e) {
    log.warn('读取模组身份失败', path.basename(jarFile), String(e))
    return {}
  }
}

/** 已安装模组索引：modId（小写） → 文件名列表（含 .disabled） */
export async function installedModIndex(modsDir: string): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>()
  let ents: fs.Dirent[]
  try {
    ents = await fsp.readdir(modsDir, { withFileTypes: true })
  } catch {
    return map
  }
  const files = ents.filter((e) => e.isFile() && /\.jar(\.disabled)?$/i.test(e.name))
  if (!files.length) return map
  const { index: cacheFile } = cachePaths(modsDir)
  const cache = await loadCache(cacheFile)
  await mapLimit(files, PARSE_CONCURRENCY, async (f) => {
    const full = path.join(modsDir, f.name)
    let size = 0
    let mtimeMs = 0
    try {
      const st = await fsp.stat(full)
      size = st.size
      mtimeMs = st.mtimeMs
    } catch {
      return
    }
    const entry = cache.entries[f.name]
    const modId =
      entry && entry.size === size && entry.mtimeMs === mtimeMs
        ? entry.meta.modId
        : (await readModIdentity(full)).modId
    const key = modId?.trim().toLowerCase()
    if (!key) return
    const arr = map.get(key)
    if (arr) arr.push(f.name)
    else map.set(key, [f.name])
  })
  return map
}

export interface CommitModResult {
  /** 落盘后的文件名；被跳过时为 null */
  fileName: string | null
  /** 被替换掉的旧文件（同名或同 modId 的其它版本） */
  removed: string[]
  /** 命中去重被跳过（用于安装前置） */
  skipped: boolean
  modId?: string
}

/**
 * 把一个下载好的模组文件并入模组目录：
 * 读它的 modId，删掉同 modId 的旧文件（含不同版本、含 .disabled），再改名成正式文件名。
 * skipIfInstalled 用于前置依赖：同身份已经装过就不动它。
 */
export async function commitModFile(
  modsDir: string,
  tmpFile: string,
  finalName: string,
  opts: { skipIfInstalled?: boolean; installed?: Map<string, string[]> } = {}
): Promise<CommitModResult> {
  await fsp.mkdir(modsDir, { recursive: true })
  const ident = await readModIdentity(tmpFile)
  const modId = ident.modId?.trim().toLowerCase()
  const finalBase = path.basename(finalName)
  const sameName = [finalBase, `${finalBase}.disabled`].filter((n) => fs.existsSync(path.join(modsDir, n)))
  const sameId = modId ? ((opts.installed ?? (await installedModIndex(modsDir))).get(modId) ?? []) : []
  const conflicts = Array.from(new Set([...sameId, ...sameName]))

  // 前置：已经装了同一个模组（任何版本）就保留用户现成的，不覆盖
  if (opts.skipIfInstalled && conflicts.length > 0) {
    await fsp.rm(tmpFile, { force: true }).catch(() => undefined)
    return { fileName: null, removed: [], skipped: true, modId: ident.modId }
  }

  const removed: string[] = []
  for (const name of conflicts) {
    try {
      await fsp.rm(path.join(modsDir, name), { force: true })
      removed.push(name)
    } catch (e) {
      log.warn('替换旧模组失败', name, String(e))
    }
  }
  const dest = path.join(modsDir, finalBase)
  try {
    await fsp.rename(tmpFile, dest)
  } catch {
    await fsp.copyFile(tmpFile, dest)
    await fsp.rm(tmpFile, { force: true }).catch(() => undefined)
  }
  if (removed.length) log.info(`安装 ${finalBase}：替换同身份旧文件 ${removed.join(', ')}`)
  // 维护调用方传进来的索引，连续装多个文件时不用反复扫目录
  if (modId && opts.installed) {
    const arr = opts.installed.get(modId) ?? []
    for (const name of removed) {
      const i = arr.indexOf(name)
      if (i >= 0) arr.splice(i, 1)
    }
    if (!arr.includes(finalBase)) arr.push(finalBase)
    opts.installed.set(modId, arr)
  }
  return { fileName: finalBase, removed, skipped: false, modId: ident.modId }
}

/* ---------------------------- 中文名（mcmod） ---------------------------- */

interface CnEntry {
  /** null 表示核对过但没找到中文名 */
  cn: string | null
  at: number
}

type CnMap = Record<string, CnEntry>

const CN_RE = /[\u3400-\u9fff]/

/** 核对的键：有 modId 用 modId（升级版本也能沿用），否则用文件名 */
export function cnMapKey(modId?: string, fileName?: string): string {
  const id = modId?.trim().toLowerCase()
  if (id) return `id:${id}`
  return `file:${(fileName ?? '').replace(/\.jar(\.disabled)?$/i, '').toLowerCase()}`
}

function cnMapFile(modsDir: string): string {
  const hash = crypto.createHash('sha1').update(path.resolve(modsDir).toLowerCase()).digest('hex').slice(0, 16)
  // v2：0.1.28 早期版本会把「mcmod 被限流、没查到」写成永久缓存，换个目录让那些结果作废
  return path.join(launcherDataDirSafe(), 'cache', 'modcn2', `${hash}.json`)
}

async function loadCnMap(modsDir: string): Promise<CnMap> {
  try {
    const j = JSON.parse(await fsp.readFile(cnMapFile(modsDir), 'utf8')) as CnMap
    if (j && typeof j === 'object') return j
  } catch {
    /* 还没核对过 */
  }
  return {}
}

async function saveCnMap(modsDir: string, map: CnMap): Promise<void> {
  try {
    const file = cnMapFile(modsDir)
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, JSON.stringify(map), 'utf8')
  } catch (e) {
    log.warn('写入模组中文名缓存失败', String(e))
  }
}

export interface CnCheckResult {
  /** 本次核对的条目数 */
  checked: number
  /** 其中查到了中文名 */
  found: number
  /** 已核对过、本次跳过 */
  skipped: number
}

/**
 * 中文核对：拿模组英文名去 mcmod 查中文译名，结果落盘；
 * 已核对过的（查到或确认没有）下次直接跳过。
 */
export async function checkModChineseNames(
  modsDir: string,
  mods: ModFile[],
  onProgress?: (done: number, total: number, name: string) => void,
  concurrency = 1
): Promise<CnCheckResult> {
  const map = await loadCnMap(modsDir)
  // 「没查到」只保留 3 天：mcmod 抽风时查空的结果会过期重试，不会永久卡住
  const nullRetryMs = 3 * 24 * 3600 * 1000
  const todo = mods.filter((m) => {
    const hit = map[cnMapKey(m.modId, m.fileName)]
    if (hit && (hit.cn || Date.now() - hit.at < nullRetryMs)) return false
    if (m.cnName) return false
    const name = (m.name ?? '').trim()
    if (!name || CN_RE.test(name)) return false
    return true
  })
  let done = 0
  let found = 0
  // 网络节奏由 mcmod.ts 里的全局队列控制（1 个/秒），这里只管逐个跑
  await mapLimit(todo, concurrency, async (m) => {
    const key = cnMapKey(m.modId, m.fileName)
    try {
      const cn = await mcmodChineseName(m.name ?? '', m.modId)
      map[key] = { cn: cn ?? null, at: Date.now() }
      if (cn) found++
    } catch (e) {
      log.warn('mcmod 中文名查询失败', m.name ?? m.fileName, String(e))
    }
    done++
    onProgress?.(done, todo.length, m.name ?? m.fileName)
    // 每 10 条落一次盘，中途被打断也不用从头再来
    if (done % 10 === 0) await saveCnMap(modsDir, map)
  })
  if (todo.length) await saveCnMap(modsDir, map)
  log.info(`中文核对：核对 ${todo.length} 个，查到 ${found} 个，跳过已核对 ${mods.length - todo.length} 个`)
  return { checked: todo.length, found, skipped: mods.length - todo.length }
}

