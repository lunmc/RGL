import path from 'node:path'
import type { ActiveDownload, ModSearchResult, ModVersionInfo } from '../../shared/types'
import { fetchJson } from './http'
import { Downloader, downloadConcurrency, downloadFile, type DownloadItem } from './downloader'
import { log } from '../log'
import { launcherDataDirSafe } from '../paths'
import { commitModFile, installedModIndex } from './mods'
import fs from 'node:fs'
import fsp from 'node:fs/promises'

const API = 'https://api.modrinth.com/v2'
const API_MIRROR = 'https://mod.mcimirror.top/modrinth/v2'

/**
 * Modrinth 数据统一走 MCIM 社区镜像（`mod.mcimirror.top/modrinth/v2`，与官方 v2 同构），
 * 镜像挂了才回落到官方接口——官方在部分网络下会被限流或连不上。
 */
async function mrGet<T>(pathAndQuery: string, retries = 1): Promise<T> {
  try {
    return await fetchJson<T>(`${API_MIRROR}${pathAndQuery}`, { retries })
  } catch (e) {
    log.warn('MCIM Modrinth 镜像失败，改用官方接口', pathAndQuery, String(e))
    return await fetchJson<T>(`${API}${pathAndQuery}`, { retries })
  }
}

interface Hit {
  project_id: string
  slug: string
  title: string
  description: string
  icon_url?: string
  downloads: number
  author: string
  categories: string[]
  versions: string[]
  project_type: string
}

export interface SearchParams {
  query: string
  projectType?: 'mod' | 'modpack' | 'resourcepack' | 'shader' | 'datapack'
  gameVersion?: string
  loader?: string
  categories?: string[]
  limit?: number
  offset?: number
  sortBy?: 'relevance' | 'downloads' | 'newest' | 'updated'
}

export async function searchProjects(p: SearchParams): Promise<{ results: ModSearchResult[]; total: number }> {
  const facets: string[][] = []
  if (p.projectType) facets.push([`project_type:${p.projectType}`])
  if (p.gameVersion) facets.push([`versions:${p.gameVersion}`])
  if (p.loader) facets.push([`categories:${p.loader}`])
  for (const c of p.categories ?? []) facets.push([`categories:${c}`])
  const params = new URLSearchParams({
    query: p.query,
    limit: String(p.limit ?? 20),
    offset: String(p.offset ?? 0),
    index: p.sortBy ?? 'relevance'
  })
  if (facets.length) params.set('facets', JSON.stringify(facets))
  const data = await mrGet<{ hits: Hit[]; total_hits: number }>(`/search?${params}`)
  return {
    total: data.total_hits,
    results: data.hits.map((h) => ({
      id: h.project_id,
      slug: h.slug,
      title: h.title,
      description: h.description,
      iconUrl: h.icon_url,
      downloads: h.downloads,
      author: h.author,
      categories: h.categories,
      versions: h.versions,
      projectType: h.project_type
    }))
  }
}

interface VersionFile {
  url: string
  filename: string
  primary: boolean
  size: number
  hashes: { sha1?: string; sha512?: string }
}

interface VersionHit {
  id: string
  name: string
  version_number: string
  game_versions: string[]
  loaders: string[]
  files: VersionFile[]
  dependencies: { project_id: string; dependency_type: string }[]
  version_type?: string
}

export async function listProjectVersions(
  projectId: string,
  gameVersion?: string,
  loader?: string
): Promise<ModVersionInfo[]> {
  const params = new URLSearchParams()
  if (gameVersion) params.set('game_versions', JSON.stringify([gameVersion]))
  if (loader) params.set('loaders', JSON.stringify([loader]))
  const data = await mrGet<VersionHit[]>(`/project/${projectId}/version?${params}`)
  return data.map((v) => {
    const file = v.files.find((f) => f.primary) ?? v.files[0]
    return {
      id: v.id,
      name: v.name,
      versionNumber: v.version_number,
      gameVersions: v.game_versions,
      loaders: v.loaders,
      downloadUrl: file?.url ?? '',
      fileName: file?.filename ?? '',
      fileSize: file?.size ?? 0,
      sha1: file?.hashes?.sha1,
      versionType: v.version_type,
      dependencies: (v.dependencies ?? []).map((d) => ({
        projectId: d.project_id,
        dependencyType: d.dependency_type
      }))
    }
  })
}

export async function downloadVersionTo(version: ModVersionInfo, destDir: string): Promise<string> {
  await fsp.mkdir(destDir, { recursive: true })
  const dest = path.join(destDir, version.fileName)
  if (fs.existsSync(dest) && (!version.fileSize || fs.statSync(dest).size === version.fileSize)) return dest
  // 带上体积和 sha1：大一点的模组（光影、资源包型模组）才能走多通道分段 + 合并校验
  await downloadFile(
    version.downloadUrl,
    dest,
    undefined,
    version.fileSize || undefined,
    false,
    version.sha1
  )
  return dest
}

export async function getProject(projectId: string): Promise<{ title: string; slug: string; icon_url?: string }> {
  return mrGet(`/project/${projectId}`)
}

/* ------------------------- 依赖递归安装 ------------------------- */

export interface DependencyInstallResult {
  /** 实际写入的文件名（含主文件） */
  installed: string[]
  /** 装不上的前置（通常是跨加载器、已内置、或需要手动选择） */
  missing: { projectId: string; reason: string }[]
  /** 因为已经装过（同 modId）而跳过的前置 */
  skippedInstalled: string[]
  /** 被同身份新版本替换掉的旧文件 */
  replaced: string[]
}

/** 取某个前置项目在当前游戏版本 + 加载器下的最新版本 */
async function latestVersionFor(
  projectId: string,
  gameVersion?: string,
  loader?: string
): Promise<ModVersionInfo | null> {
  const params = new URLSearchParams()
  if (gameVersion) params.set('game_versions', JSON.stringify([gameVersion]))
  if (loader) params.set('loaders', JSON.stringify([loader]))
  const list = await mrGet<VersionHit[]>(`/project/${projectId}/version?${params}`)
  if (!list.length) return null
  const v = list[0]
  const file = v.files.find((f) => f.primary) ?? v.files[0]
  if (!file) return null
  return {
    id: v.id,
    name: v.name,
    versionNumber: v.version_number,
    gameVersions: v.game_versions,
    loaders: v.loaders,
    versionType: v.version_type,
    downloadUrl: file.url,
    fileName: file.filename,
    fileSize: file.size,
    sha1: file.hashes?.sha1,
    dependencies: (v.dependencies ?? []).map((d) => ({
      projectId: d.project_id,
      dependencyType: d.dependency_type
    }))
  }
}

const DEP_DEPTH_LIMIT = 8
const DEP_TOTAL_LIMIT = 40

/**
 * 安装模组并递归装上 required 前置（Modrinth 的 dependency_type === 'required'）
 * 已安装过同一文件会跳过；不满足当前 gameVersion/loader 的前置记入 missing。
 *
 * 下载分两步：先把「主文件 + 全部前置」的版本解析出来（只有 meta 请求），
 * 再把这些文件一次性丢给下载器并行拉——以前是一条依赖链串行下、每个文件一个连接，
 * 装十个模组就要排队十次。
 */
export async function installWithDependencies(opts: {
  version: ModVersionInfo
  destDir: string
  gameVersion?: string
  loader?: string
  /** 主模组的项目 ID，用于避免依赖成环回到自身 */
  rootProjectId?: string
  onProgress?: (message: string) => void
  /** 下载明细（进度、聚合速度、每条连接的源） */
  onDownload?: (p: {
    done: number
    total: number
    current?: string
    speed?: number
    active?: ActiveDownload[]
  }) => void
}): Promise<DependencyInstallResult> {
  const { destDir, gameVersion, loader, onProgress, onDownload } = opts
  const missing: { projectId: string; reason: string }[] = []
  const planned: { version: ModVersionInfo; depth: number; projectId?: string }[] = []
  const seenProjects = new Set<string>(opts.rootProjectId ? [opts.rootProjectId] : [])
  const seenFiles = new Set<string>()

  // 1. 解析依赖树（不下载）
  const queue: { version: ModVersionInfo; depth: number; projectId?: string }[] = [
    { version: opts.version, depth: 0, projectId: opts.rootProjectId }
  ]
  while (queue.length) {
    const { version, depth, projectId } = queue.shift()!
    const key = version.fileName || version.id
    if (seenFiles.has(key)) continue
    if (planned.length >= DEP_TOTAL_LIMIT) break
    seenFiles.add(key)
    planned.push({ version, depth, projectId })
    if (depth >= DEP_DEPTH_LIMIT) continue
    const required = (version.dependencies ?? []).filter(
      (d) => d.dependencyType === 'required' && d.projectId
    )
    for (const dep of required) {
      if (planned.length >= DEP_TOTAL_LIMIT) break
      if (seenProjects.has(dep.projectId)) continue
      seenProjects.add(dep.projectId)
      try {
        const next = await latestVersionFor(dep.projectId, gameVersion, loader)
        if (!next) {
          missing.push({
            projectId: dep.projectId,
            reason: `没有匹配 ${gameVersion ?? '当前版本'} / ${loader ?? '当前加载器'} 的版本`
          })
          continue
        }
        queue.push({ version: next, depth: depth + 1, projectId: dep.projectId })
      } catch (e) {
        missing.push({ projectId: dep.projectId, reason: String(e) })
      }
    }
  }

  // 2. 并行下载：多个文件同时跑，单个文件按体积走多通道分段
  await fsp.mkdir(destDir, { recursive: true })
  const items: DownloadItem[] = []
  const installedIndex = await installedModIndex(destDir)
  const projectIds = await loadProjectModIds()
  const installed: string[] = []
  const skippedInstalled: string[] = []
  const replaced: string[] = []
  interface Staged {
    version: ModVersionInfo
    tmp: string
    base: string
    isRoot: boolean
    projectId?: string
  }
  const staged: Staged[] = []

  for (const p of planned) {
    const v = p.version
    if (!v.fileName) continue
    const base = path.basename(v.fileName)
    const dest = path.join(destDir, base)
    // 前置：这个项目以前装过、记下的 modId 还在目录里 → 直接用现成的
    if (p.depth > 0 && p.projectId) {
      const known = projectIds[p.projectId]
      if (known && installedIndex.has(known)) {
        skippedInstalled.push(base)
        continue
      }
    }
    // 同名同大小的文件已经在了：当成已安装，不重复下载
    if (fs.existsSync(dest) && (!v.fileSize || fs.statSync(dest).size === v.fileSize)) {
      installed.push(base)
      continue
    }
    if (!v.downloadUrl) continue
    installed.push(base)
    // 先落到临时名，读完 modId 再去掉同身份旧文件，避免新旧版本同时留在 mods 里
    const tmp = `${dest}.rglinstall`
    items.push({ url: v.downloadUrl, dest: tmp, size: v.fileSize || undefined, sha1: v.sha1, label: base })
    staged.push({ version: v, tmp, base, isRoot: p.depth === 0, projectId: p.projectId })
  }

  if (items.length) {
    onProgress?.(`并行下载 ${items.length} 个模组文件`)
    const dl = new Downloader({
      concurrency: downloadConcurrency(),
      retryFailed: true,
      onProgress: (p) => {
        onProgress?.(`下载模组 ${p.done}/${p.total}`)
        onDownload?.({ done: p.done, total: p.total, current: p.current, speed: p.speed, active: p.active })
      }
    })
    await dl.run(items)
  }

  // 3. 去重落盘：同 modId 的旧版本（含已禁用）先删掉，前置已装则跳过
  for (const s of staged) {
    if (!fs.existsSync(s.tmp)) {
      const i = installed.indexOf(s.base)
      if (i >= 0) installed.splice(i, 1)
      continue
    }
    try {
      const r = await commitModFile(destDir, s.tmp, s.base, {
        skipIfInstalled: !s.isRoot,
        installed: installedIndex
      })
      if (r.skipped) {
        skippedInstalled.push(s.base)
        const i = installed.indexOf(s.base)
        if (i >= 0) installed.splice(i, 1)
        continue
      }
      replaced.push(...r.removed.filter((n) => n !== s.base))
      if (s.projectId && r.modId) {
        projectIds[s.projectId] = r.modId.toLowerCase()
      }
    } catch (e) {
      log.warn('模组落盘失败', s.base, String(e))
      const i = installed.indexOf(s.base)
      if (i >= 0) installed.splice(i, 1)
    }
  }
  await saveProjectModIds(projectIds)

  log.info(
    `模组安装：${installed.length} 个文件（新下 ${items.length} 个，跳过已装前置 ${skippedInstalled.length} 个，替换旧版本 ${replaced.length} 个），缺 ${missing.length} 个前置`
  )
  return { installed, missing, skippedInstalled, replaced }
}

/* -------------------------- 项目 ID → modId 记忆 -------------------------- */

/** Modrinth 前置只给项目 ID，要把「已装过这个前置」判断出来，就记住它装下来的 modId */
const PROJECT_IDS_MAX = 2000

function projectModIdsFile(): string {
  return path.join(launcherDataDirSafe(), 'cache', 'modids.json')
}

async function loadProjectModIds(): Promise<Record<string, string>> {
  try {
    const j = JSON.parse(await fsp.readFile(projectModIdsFile(), 'utf8')) as Record<string, string>
    if (j && typeof j === 'object') return j
  } catch {
    /* 还没装过模组 */
  }
  return {}
}

async function saveProjectModIds(map: Record<string, string>): Promise<void> {
  try {
    const keys = Object.keys(map)
    if (keys.length > PROJECT_IDS_MAX) {
      for (const k of keys.slice(0, keys.length - PROJECT_IDS_MAX)) delete map[k]
    }
    const file = projectModIdsFile()
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, JSON.stringify(map), 'utf8')
  } catch (e) {
    log.warn('写入项目 ID 索引失败', String(e))
  }
}

