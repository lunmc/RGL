import path from 'node:path'
import type { ModSearchResult, ModVersionInfo } from '../../shared/types'
import { fetchJson } from './http'
import { downloadFile } from './downloader'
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
  if (fs.existsSync(dest) && fs.statSync(dest).size === version.fileSize) return dest
  await downloadFile(version.downloadUrl, dest)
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
 */
export async function installWithDependencies(opts: {
  version: ModVersionInfo
  destDir: string
  gameVersion?: string
  loader?: string
  /** 主模组的项目 ID，用于避免依赖成环回到自身 */
  rootProjectId?: string
  onProgress?: (message: string) => void
}): Promise<DependencyInstallResult> {
  const { destDir, gameVersion, loader, onProgress } = opts
  const installed: string[] = []
  const missing: { projectId: string; reason: string }[] = []
  const doneFiles = new Set<string>()
  const seenProjects = new Set<string>(opts.rootProjectId ? [opts.rootProjectId] : [])
  let count = 0

  const walk = async (version: ModVersionInfo, depth: number): Promise<void> => {
    if (count >= DEP_TOTAL_LIMIT) return
    if (version.fileName && doneFiles.has(version.fileName)) return
    onProgress?.(`下载 ${version.fileName || version.name}`)
    const file = await downloadVersionTo(version, destDir)
    if (version.fileName) doneFiles.add(version.fileName)
    installed.push(path.basename(file))
    count++

    if (depth >= DEP_DEPTH_LIMIT) return
    const required = (version.dependencies ?? []).filter((d) => d.dependencyType === 'required' && d.projectId)
    for (const dep of required) {
      if (count >= DEP_TOTAL_LIMIT) return
      if (seenProjects.has(dep.projectId)) continue
      seenProjects.add(dep.projectId)
      try {
        const next = await latestVersionFor(dep.projectId, gameVersion, loader)
        if (!next) {
          missing.push({ projectId: dep.projectId, reason: `没有匹配 ${gameVersion ?? '当前版本'} / ${loader ?? '当前加载器'} 的版本` })
          continue
        }
        await walk(next, depth + 1)
      } catch (e) {
        missing.push({ projectId: dep.projectId, reason: String(e) })
      }
    }
  }

  await walk(opts.version, 0)
  return { installed, missing }
}
