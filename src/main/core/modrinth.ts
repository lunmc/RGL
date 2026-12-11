import path from 'node:path'
import type { ActiveDownload, ModSearchResult, ModVersionInfo } from '../../shared/types'
import { fetchJson } from './http'
import { Downloader, downloadConcurrency, downloadFile, type DownloadItem } from './downloader'
import { log } from '../log'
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
  const planned: ModVersionInfo[] = []
  const seenProjects = new Set<string>(opts.rootProjectId ? [opts.rootProjectId] : [])
  const seenFiles = new Set<string>()

  // 1. 解析依赖树（不下载）
  const queue: { version: ModVersionInfo; depth: number }[] = [{ version: opts.version, depth: 0 }]
  while (queue.length) {
    const { version, depth } = queue.shift()!
    const key = version.fileName || version.id
    if (seenFiles.has(key)) continue
    if (planned.length >= DEP_TOTAL_LIMIT) break
    seenFiles.add(key)
    planned.push(version)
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
        queue.push({ version: next, depth: depth + 1 })
      } catch (e) {
        missing.push({ projectId: dep.projectId, reason: String(e) })
      }
    }
  }

  // 2. 并行下载：多个文件同时跑，单个文件按体积走多通道分段
  await fsp.mkdir(destDir, { recursive: true })
  const items: DownloadItem[] = []
  const installed: string[] = []
  for (const v of planned) {
    if (!v.fileName) continue
    const dest = path.join(destDir, path.basename(v.fileName))
    installed.push(path.basename(dest))
    if (fs.existsSync(dest) && (!v.fileSize || fs.statSync(dest).size === v.fileSize)) continue
    if (!v.downloadUrl) continue
    items.push({
      url: v.downloadUrl,
      dest,
      size: v.fileSize || undefined,
      sha1: v.sha1,
      label: path.basename(dest)
    })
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

  log.info(`模组安装：${installed.length} 个文件（新下 ${items.length} 个），缺 ${missing.length} 个前置`)
  return { installed, missing }
}
