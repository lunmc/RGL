import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import AdmZip from 'adm-zip'
import type { ModFile } from '../../shared/types'
import { log } from '../log'
import { launcherDataDirSafe } from '../paths'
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

  await saveCache(cacheFile, { version: CACHE_VERSION, entries: nextEntries })
  void pruneIcons(iconDir, nextEntries)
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
async function readModMeta(jarFile: string): Promise<{ meta: ModMeta; icon?: string }> {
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
      icon: await iconUrl(undefined, j)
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
      icon: await iconUrl(q.metadata?.icon, q.metadata)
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
      icon: logoFile ? await iconUrl(logoFile, {}) : undefined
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
      icon: j.logoFile ? await iconUrl(j.logoFile, {}) : undefined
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
