import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { fetchJson } from './http'
import { cfFetch, cfSearchQueries } from './cf-api'
import { downloadFile } from './downloader'
import { log } from '../log'
import type { ModSearchResult } from '../../shared/types'

/**
 * CurseForge 支持（无 API Key 也能安装 / 搜索 / 导出）
 *
 * 官方 api.curseforge.com 必须带 Key，网页端 api/v1 有 Cloudflare 403。
 * 项目元数据与文件列表：cfwidget（公开、无需 Key）。
 * 搜索 / 批量文件 / 指纹：官方优先（有 Key 时），否则走社区镜像链（MCIM → CurseTools），见 cf-api.ts。
 * 中文关键词先用 mcmod.cn 的译名索引翻成英文名再搜。
 * 下载直链用 ForgeCDN 固定路径规则：
 *   https://mediafilez.forgecdn.net/files/{floor(id/1000)}/{id%1000}/{fileName}
 */

const CFWIDGET = 'https://api.cfwidget.com'

export type CfKind = 'mc-mods' | 'mc-modpacks' | 'texture-packs' | 'worlds' | 'customization'

export interface CfFile {
  id: number
  name: string
  display: string
  version: string
  versions: string[]
  size: number
  uploadedAt: string
  releaseType: string
  pageUrl: string
}

export interface CfProject {
  id: number
  slug: string
  kind: CfKind | string
  title: string
  summary: string
  thumbnail?: string
  downloads: number
  pageUrl: string
  files: CfFile[]
}

interface CfWidgetRaw {
  id: number
  title: string
  summary?: string
  description?: string
  thumbnail?: string
  downloads?: { monthly?: number; total?: number }
  urls?: { curseforge?: string }
  files?: {
    id: number
    name: string
    display?: string
    version?: string
    versions?: string[]
    filesize?: number
    uploaded_at?: string
    type?: string
    url?: string
  }[]
}

/** 拼接 ForgeCDN 直链（fileId 千位以下不补零） */
export function cfFileUrl(fileId: number, fileName: string): string {
  const dir = Math.floor(fileId / 1000)
  const name = fileName.split('/').pop() ?? fileName
  return `https://mediafilez.forgecdn.net/files/${dir}/${fileId % 1000}/${encodeURIComponent(name)}`
}

/**
 * PCL2-CE 会把 mediafilez / media 统一修正到 edge 节点。
 * 两个节点都交给下载器轮换，断点可跨节点续传，不绑定某个 CDN 的瞬时状态。
 */
export function cfFileUrls(fileId: number, fileName: string): string[] {
  return [cfFileUrl(fileId, fileName).replace('mediafilez.forgecdn.net', 'edge.forgecdn.net'), cfFileUrl(fileId, fileName)]
}

export interface CfExactFile {
  id: number
  modId: number
  name: string
  display: string
  size: number
  sha1?: string
  downloadUrl?: string
}

/**
 * 按 manifest 的 fileID 批量取精确文件信息。
 * cfwidget 的项目 files 列表可能不收录老文件，单靠它会把整合包必需模组误判为 skipped。
 * 有用户 Key 时先走官方；无 Key 时自动落到 MCIM / CurseTools 社区镜像，绝不把 Key 发给镜像。
 */
export async function getCfFilesByIds(fileIds: number[], curseApiKey = ''): Promise<Map<number, CfExactFile>> {
  const ids = [...new Set(fileIds.filter((id) => Number.isFinite(id) && id > 0))]
  const result = new Map<number, CfExactFile>()
  if (!ids.length) return result
  const { data: json } = await cfFetch<{
    data?: {
      id: number
      modId: number
      fileName: string
      displayName?: string
      fileLength?: number
      downloadUrl?: string | null
      hashes?: { algo: number; value: string }[]
    }[]
  }>(
    '/mods/files',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileIds: ids })
    },
    curseApiKey,
    35_000
  )
  if (!Array.isArray(json.data)) throw new Error('CurseForge 批量文件接口返回格式异常')
  for (const raw of json.data) {
    result.set(raw.id, {
      id: raw.id,
      modId: raw.modId,
      name: raw.fileName,
      display: raw.displayName ?? raw.fileName,
      size: raw.fileLength ?? 0,
      sha1: raw.hashes?.find((h) => h.algo === 1)?.value,
      downloadUrl: raw.downloadUrl ?? undefined
    })
  }
  return result
}

/**
 * 解析用户粘贴的内容：CurseForge 链接、slug、或纯数字 projectID
 * 例：
 *   https://www.curseforge.com/minecraft/mc-mods/jei
 *   https://www.curseforge.com/minecraft/mc-mods/jei/files/10060882   ← 带 fileID
 *   https://www.curseforge.com/minecraft/modpacks/better-mc-forge-bmc4
 *   jei / 238222
 */
export interface CfRef {
  id?: number
  slug?: string
  kind: CfKind
  fileId?: number
}

export function parseCurseRef(input: string): CfRef | null {
  const text = input.trim()
  if (!text) return null
  const url = text.match(/curseforge\.com\/(minecraft|hogwarts-legacy|etc)\/([a-z-]+)\/([A-Za-z0-9_.-]+)(?:\/files\/(\d+))?/i)
  if (url) {
    const kind = url[2] as CfKind
    const slug = url[3]
    // 有些链接形如 /minecraft/mc-mods/<slug>/files/<id>，slug 可能是数字
    const numeric = /^\d+$/.test(slug) ? Number(slug) : undefined
    return { id: numeric, slug: numeric ? undefined : slug, kind, fileId: url[4] ? Number(url[4]) : undefined }
  }
  if (/^\d+$/.test(text)) return { id: Number(text), kind: 'mc-mods' }
  if (/^[A-Za-z0-9_.-]+$/.test(text)) return { slug: text, kind: 'mc-mods' }
  return null
}

function toFile(raw: NonNullable<CfWidgetRaw['files']>[number]): CfFile {
  const name = raw.name ?? ''
  return {
    id: raw.id,
    name,
    display: raw.display ?? name,
    version: raw.version ?? '',
    versions: raw.versions ?? [],
    size: raw.filesize ?? 0,
    uploadedAt: raw.uploaded_at ?? '',
    releaseType: raw.type ?? 'release',
    pageUrl: raw.url ?? ''
  }
}

/**
 * cfwidget 的路径分段和 CurseForge 官网不一样：整合包官网是 `/minecraft/modpacks/`，
 * 而模组是 `/minecraft/mc-mods/`。之前直接把内部 kind 拼进去，
 * 于是整合包请求打到 `/mc-modpacks/<slug>` 上，稳定 404。
 */
const CFWIDGET_SEGMENT: Record<string, string> = {
  'mc-mods': 'mc-mods',
  'mc-modpacks': 'modpacks',
  modpacks: 'modpacks',
  'texture-packs': 'texture-packs',
  worlds: 'worlds',
  customization: 'customization'
}

function cfWidgetUrl(r: CfRef): string {
  if (r.id) return `${CFWIDGET}/${r.id}`
  const seg = CFWIDGET_SEGMENT[r.kind] ?? r.kind
  return `${CFWIDGET}/minecraft/${seg}/${r.slug}`
}

/** 用社区镜像（MCIM / CurseTools）按 ID 或 slug 读项目，cfwidget 挂掉时的兜底 */
async function getCfProjectFromMirror(r: CfRef): Promise<CfProject> {
  let mod: any
  if (r.id) {
    const res = await cfFetch<{ data: any }>(`/mods/${r.id}`, {}, '', 25_000)
    mod = res.data.data
  } else {
    const classId =
      r.kind === 'texture-packs' ? 12 : r.kind === 'worlds' ? 17 : r.kind === 'customization' ? 6552 : 6
    const params = new URLSearchParams({
      gameId: '432',
      classId: String(classId),
      slug: r.slug ?? '',
      pageSize: '1'
    })
    const res = await cfFetch<{ data: any[] }>(`/mods/search?${params}`, {}, '', 25_000)
    mod = res.data.data?.[0]
  }
  if (!mod?.id) throw new Error(`CurseForge 上找不到该项目（${r.slug ?? r.id}）`)
  const filesRes = await cfFetch<{ data: any[] }>(`/mods/${mod.id}/files?pageSize=50`, {}, '', 25_000)
  const mcRe = /^\d+\.\d+(\.\d+)?$/
  const files: CfFile[] = (filesRes.data.data ?? []).map((f: any) => {
    const versions: string[] = f.gameVersions ?? []
    return {
      id: f.id,
      name: f.fileName ?? '',
      display: f.displayName ?? f.fileName ?? '',
      version: versions.find((v: string) => mcRe.test(v)) ?? '',
      versions,
      size: f.fileLength ?? 0,
      uploadedAt: f.fileDate ?? '',
      releaseType: ['release', 'beta', 'alpha'][(f.releaseType ?? 1) - 1] ?? 'release',
      pageUrl: ''
    }
  })
  const pageUrl = mod.links?.websiteUrl ?? ''
  return {
    id: mod.id,
    slug: mod.slug ?? String(mod.id),
    kind: pageUrl.includes('/modpacks/') ? 'mc-modpacks' : r.kind,
    title: mod.name ?? String(mod.id),
    summary: mod.summary ?? '',
    thumbnail: mod.logo?.thumbnailUrl ?? mod.logo?.url,
    downloads: mod.downloadCount ?? 0,
    pageUrl,
    files
  }
}

/** 读取项目（无 Key）：优先 cfwidget；失败后落到社区镜像 */
export async function getCfProject(ref: CfRef | string): Promise<CfProject> {
  const r = typeof ref === 'string' ? parseCurseRef(ref) : ref
  if (!r) throw new Error('无法识别的 CurseForge 链接或 ID')
  if (!r.id && !r.slug) throw new Error('CurseForge 项目 ID 与 slug 都为空')
  const url = cfWidgetUrl(r)
  let raw: CfWidgetRaw
  try {
    raw = await fetchJson<CfWidgetRaw>(url, { retries: 2 })
  } catch (e) {
    const msg = String(e)
    try {
      const viaMirror = await getCfProjectFromMirror(r)
      log.info('cfwidget 不可用，已用社区镜像读取项目', r.slug ?? r.id)
      return viaMirror
    } catch {
      if (msg.includes('404')) {
        throw new Error(`CurseForge 上找不到该项目（${r.slug ?? r.id}），链接或 ID 可能有误`)
      }
      throw new Error(`CurseForge 项目查询失败：${msg}`)
    }
  }
  if ((raw as any).error || !raw.id) {
    const msg = (raw as any).error ?? '未找到项目'
    throw new Error(`CurseForge 项目查询失败：${msg}`)
  }
  const pageUrl = raw.urls?.curseforge ?? ''
  const kindFromUrl = pageUrl.match(/curseforge\.com\/minecraft\/([a-z-]+)\//)?.[1] as CfKind | undefined
  return {
    id: raw.id,
    slug: pageUrl.split('/').filter(Boolean).pop() ?? r.slug ?? String(raw.id),
    kind: kindFromUrl ?? r.kind,
    title: raw.title ?? String(raw.id),
    summary: raw.summary ?? '',
    thumbnail: raw.thumbnail,
    downloads: raw.downloads?.total ?? raw.downloads?.monthly ?? 0,
    pageUrl,
    files: (raw.files ?? []).map(toFile)
  }
}

const LOADER_ALIASES: Record<string, string[]> = {
  forge: ['Forge'],
  neoforge: ['NeoForge'],
  fabric: ['Fabric'],
  quilt: ['Quilt']
}

export interface CfPickOptions {
  gameVersion?: string
  loader?: string
  fileId?: number
  /** 优先正式版 */
  preferRelease?: boolean
}

/**
 * 从文件列表里挑出与游戏版本 / 加载器匹配的全部候选，按「正式版优先、新→旧」排序
 * cfwidget 的 versions 数组同时混有 "1.20.1"、"Forge"、"Client" 等标签
 */
export function pickCfFiles(project: CfProject, opts: CfPickOptions = {}): CfFile[] {
  if (opts.fileId) {
    const exact = project.files.find((f) => f.id === opts.fileId)
    if (exact) return [exact]
  }
  let pool = project.files.slice()
  if (opts.gameVersion) {
    const gv = opts.gameVersion
    pool = pool.filter((f) => f.version === gv || f.versions.includes(gv) || f.display.includes(gv))
  }
  if (opts.loader) {
    const names = LOADER_ALIASES[opts.loader] ?? [opts.loader]
    pool = pool.filter((f) => names.some((n) => f.versions.includes(n)) || !f.versions.some((v) => v === 'Fabric' || v === 'Forge' || v === 'NeoForge' || v === 'Quilt'))
  }
  // 老整合包的个别文件在 CurseForge 上本身就是坏档（中央目录缺了几 KB），
  // 挑不到好文件时上层会顺着这个列表往后试，所以这里要把候选全留下
  pool.sort((a, b) => {
    if (opts.preferRelease !== false) {
      const ra = a.releaseType === 'release' ? 0 : 1
      const rb = b.releaseType === 'release' ? 0 : 1
      if (ra !== rb) return ra - rb
    }
    return a.uploadedAt < b.uploadedAt ? 1 : -1
  })
  return pool
}

/** 从文件列表里挑出与游戏版本 / 加载器匹配的最新文件 */
export function pickCfFile(project: CfProject, opts: CfPickOptions = {}): CfFile | null {
  return pickCfFiles(project, opts)[0] ?? null
}

/** 下载某个文件到目录，返回落盘路径 */
export async function downloadCfFile(file: CfFile, destDir: string, fileName?: string): Promise<string> {
  await fsp.mkdir(destDir, { recursive: true })
  const name = fileName ?? path.basename(file.name || `${file.id}.jar`)
  const dest = path.join(destDir, name)
  if (fs.existsSync(dest) && file.size > 0 && fs.statSync(dest).size === file.size) return dest
  const url = cfFileUrls(file.id, name)
  await downloadFile(url, dest, undefined, file.size || undefined)
  return dest
}

/**
 * CurseForge 搜索：有 Key 走官方，无 Key 走社区镜像链（MCIM / CurseTools）。
 * 中文关键词先用 mcmod 译名索引转成英文名，官方接口不认中文。
 */
export async function searchCfMods(
  apiKey: string,
  p: { query: string; gameVersion?: string; loader?: string; kind?: 'mods' | 'modpacks'; limit?: number }
): Promise<ModSearchResult[]> {
  const classId = p.kind === 'modpacks' ? 4471 : 6
  const limit = p.limit ?? 20
  const loaderType: Record<string, string> = { forge: '1', fabric: '4', quilt: '5', neoforge: '6' }
  const queries = await cfSearchQueries(p.query)
  const seen = new Map<string, ModSearchResult>()
  let lastErr: unknown
  for (const q of queries) {
    const params = new URLSearchParams({
      gameId: '432',
      classId: String(classId),
      searchFilter: q,
      pageSize: String(limit),
      sortField: '2',
      sortOrder: 'desc'
    })
    if (p.gameVersion) params.set('gameVersion', p.gameVersion)
    if (p.loader && loaderType[p.loader]) params.set('modLoaderType', loaderType[p.loader])
    try {
      const { data } = await cfFetch<{ data: any[] }>(`/mods/search?${params}`, {}, apiKey, 25_000)
      for (const m of data.data ?? []) {
        const id = String(m.id)
        if (seen.has(id)) continue
        seen.set(id, {
          id,
          slug: m.slug ?? id,
          title: m.name ?? id,
          description: m.summary ?? '',
          iconUrl: m.logo?.thumbnailUrl ?? m.logo?.url,
          downloads: m.downloadCount ?? 0,
          author: (m.authors ?? [])[0]?.name ?? '',
          categories: (m.categories ?? []).map((c: any) => c.name),
          versions: (m.latestFilesIndexes ?? []).map((f: any) => f.gameVersion).filter(Boolean),
          projectType: classId === 4471 ? 'modpack' : 'mod'
        })
      }
      if (seen.size >= limit) break
    } catch (e) {
      lastErr = e
    }
  }
  if (!seen.size && lastErr) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  return [...seen.values()].slice(0, limit)
}

/** 把 cfwidget 项目转成统一的搜索结果结构（用于"链接安装"的预览） */
export function toSearchResult(p: CfProject): ModSearchResult {
  const versions = new Set<string>()
  for (const f of p.files) if (f.version) versions.add(f.version)
  return {
    id: String(p.id),
    slug: p.slug,
    title: p.title,
    description: p.summary,
    iconUrl: p.thumbnail,
    downloads: p.downloads,
    author: '',
    categories: [],
    versions: [...versions].slice(0, 8),
    projectType: p.kind === 'mc-modpacks' ? 'modpack' : 'mod'
  }
}
