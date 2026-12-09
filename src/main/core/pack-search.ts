import { fetchJson } from './http'
import { listProjectVersions } from './modrinth'
import { cfFetch, cfSearchQueries } from './cf-api'
import { store } from '../store'
import { log } from '../log'
import type {
  PackFile,
  PackFilterMeta,
  PackSearchQuery,
  PackSearchResult,
  PackSort,
  PackSource
} from '../../shared/types'

/**
 * 整合包 / 模组的统一搜索（Modrinth + CurseForge）
 *
 * 对齐 PCL2-CE：一个搜索框 + 来源/标签/排序/版本/加载器筛选，
 * 两个数据源的结果合并成一个列表，每行标明来源。
 *
 * - Modrinth：官方 v2 搜索接口，失败时退回 MCIM 镜像。
 * - CurseForge：统一走 cf-api 的来源链（有 Key 官方优先，无 Key MCIM → CurseTools 社区镜像），
 *   中文关键词先用 mcmod 译名索引翻成英文名；下载统一走 ForgeCDN 直链。
 */

const MR_PRIMARY = 'https://api.modrinth.com/v2'
const MR_MIRROR = 'https://mod.mcimirror.top/modrinth/v2'

export interface PackTagDef {
  key: string
  label: string
  /** Modrinth 分类 slug */
  mr?: string
  /** CurseForge 分类 id */
  cf?: number
}

/** 整合包标签表：一个中文标签同时映射到两边的分类，保证筛选语义一致 */
export const PACK_TAGS: PackTagDef[] = [
  { key: 'adventure', label: '冒险', mr: 'adventure', cf: 4475 },
  { key: 'exploration', label: '探索', cf: 4476 },
  { key: 'technology', label: '科技', mr: 'technology', cf: 4472 },
  { key: 'magic', label: '魔法', mr: 'magic', cf: 4473 },
  { key: 'quests', label: '任务', mr: 'quests', cf: 4478 },
  { key: 'combat', label: '战斗', mr: 'combat', cf: 4483 },
  { key: 'multiplayer', label: '多人', mr: 'multiplayer', cf: 4484 },
  { key: 'optimization', label: '优化', mr: 'optimization' },
  { key: 'lightweight', label: '轻量', mr: 'lightweight', cf: 4481 },
  { key: 'kitchen-sink', label: '大型', mr: 'kitchen-sink', cf: 4482 },
  { key: 'skyblock', label: '空岛', cf: 4736 },
  { key: 'expert', label: '专家', cf: 9243 },
  { key: 'challenging', label: '挑战', mr: 'challenging', cf: 4479 },
  { key: 'horror', label: '恐怖', cf: 7418 },
  { key: 'scifi', label: '科幻', cf: 4474 },
  { key: 'minigame', label: '小游戏', cf: 4477 },
  { key: 'vanilla', label: '原版+', cf: 5128 },
  { key: 'map', label: '地图', cf: 4480 }
]

/** 模组标签表（CurseForge classId 6 / Modrinth project_type mod） */
export const MOD_TAGS: PackTagDef[] = [
  { key: 'adventure', label: '冒险', mr: 'adventure', cf: 422 },
  { key: 'decoration', label: '装饰', mr: 'decoration', cf: 424 },
  { key: 'equipment', label: '装备', mr: 'equipment', cf: 434 },
  { key: 'food', label: '食物', mr: 'food', cf: 436 },
  { key: 'technology', label: '科技', mr: 'technology', cf: 412 },
  { key: 'magic', label: '魔法', mr: 'magic', cf: 419 },
  { key: 'optimization', label: '优化', mr: 'optimization', cf: 6814 },
  { key: 'storage', label: '存储', mr: 'storage', cf: 420 },
  { key: 'worldgen', label: '世界生成', mr: 'worldgen', cf: 406 },
  { key: 'mobs', label: '生物', mr: 'mobs', cf: 411 },
  { key: 'utility', label: '实用', mr: 'utility', cf: 5191 },
  { key: 'library', label: 'API/库', mr: 'library', cf: 421 },
  { key: 'transportation', label: '运输', mr: 'transportation', cf: 414 },
  { key: 'management', label: '管理', mr: 'management', cf: 435 },
  { key: 'redstone', label: '红石', cf: 4558 },
  { key: 'farming', label: '农业', cf: 416 }
]

/** CurseForge 模组的一级分类中文名（只用于展示，不进筛选器） */
const CF_MOD_DISPLAY: Record<number, string> = {
  423: '信息显示',
  434: '装备工具',
  422: '冒险',
  5191: '实用',
  436: '食物',
  421: 'API/库',
  5299: '教育',
  425: '杂项',
  435: '服务端',
  412: '科技',
  406: '世界生成',
  420: '存储',
  426: '附属',
  6821: '修复',
  419: '魔法',
  4558: '红石',
  4671: '直播',
  411: '生物',
  4906: 'MCreator',
  424: '装饰',
  6814: '优化',
  414: '运输',
  408: '矿物',
  410: '维度',
  407: '生物群系',
  417: '能源',
  415: '物流',
  418: '基因',
  8937: 'ModJam',
  9026: '创造',
  10775: '恐怖',
  409: '结构',
  416: '农业',
  413: '处理'
}

export const PACK_LOADERS = [
  { key: 'forge', label: 'Forge', cf: 1 },
  { key: 'neoforge', label: 'NeoForge', cf: 6 },
  { key: 'fabric', label: 'Fabric', cf: 4 },
  { key: 'quilt', label: 'Quilt', cf: 5 }
]

const LOADER_KEYS = new Set(PACK_LOADERS.map((l) => l.key))
const CF_LOADER_NAME: Record<number, string> = { 1: 'forge', 4: 'fabric', 5: 'quilt', 6: 'neoforge' }

interface SearchKind {
  mrProjectType: 'modpack' | 'mod'
  cfClassId: string
  tags: PackTagDef[]
  tagLabel: Record<string, string>
  cfTagLabel: Record<number, string>
}

function makeKind(
  mrProjectType: 'modpack' | 'mod',
  cfClassId: string,
  tags: PackTagDef[],
  cfDisplay: Record<number, string> = {}
): SearchKind {
  const tagLabel: Record<string, string> = {}
  const cfTagLabel: Record<number, string> = { ...cfDisplay }
  for (const t of tags) {
    if (t.mr) tagLabel[t.mr] = t.label
    if (t.cf) cfTagLabel[t.cf] = t.label
  }
  return { mrProjectType, cfClassId, tags, tagLabel, cfTagLabel }
}

const PACK_KIND = makeKind('modpack', '4471', PACK_TAGS)
const MOD_KIND = makeKind('mod', '6', MOD_TAGS, CF_MOD_DISPLAY)

const MR_INDEX: Record<PackSort, string> = {
  default: 'relevance',
  downloads: 'downloads',
  newest: 'newest',
  updated: 'updated'
}

const CF_SORT: Record<PackSort, string> = {
  default: '2',
  downloads: '6',
  newest: '11',
  updated: '3'
}

/** 版本号排序：1.21.1 > 1.20.1 > 1.12.2，同时兼顾 26.x 这种新编号 */
function compareMcVersion(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number(x) || 0)
  const pb = b.split('.').map((x) => Number(x) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

async function mrJson<T>(path: string): Promise<T> {
  // 统一走 MCIM 的 Modrinth 镜像（与官方 v2 同构），镜像不可用才回落官方
  try {
    return await fetchJson<T>(`${MR_MIRROR}${path}`, { retries: 1 })
  } catch (e) {
    log.warn('MCIM Modrinth 镜像失败，改用官方接口', path, String(e))
    return await fetchJson<T>(`${MR_PRIMARY}${path}`, { retries: 1 })
  }
}

interface MrHit {
  project_id: string
  slug: string
  title: string
  description: string
  icon_url?: string
  downloads: number
  author: string
  categories: string[]
  versions: string[]
  date_modified?: string
}

async function searchModrinth(
  kind: SearchKind,
  q: PackSearchQuery
): Promise<{ items: PackSearchResult[]; total: number }> {
  const facets: string[][] = [[`project_type:${kind.mrProjectType}`]]
  if (q.gameVersion) facets.push([`versions:${q.gameVersion}`])
  if (q.loader) facets.push([`categories:${q.loader}`])
  const tag = kind.tags.find((t) => t.key === q.tag)
  if (tag?.mr) facets.push([`categories:${tag.mr}`])
  const params = new URLSearchParams({
    query: q.query ?? '',
    limit: String(q.limit ?? 20),
    offset: String(q.offset ?? 0),
    index: MR_INDEX[q.sort ?? 'default']
  })
  params.set('facets', JSON.stringify(facets))
  const data = await mrJson<{ hits: MrHit[]; total_hits: number }>(`/search?${params}`)
  return {
    total: data.total_hits ?? 0,
    items: (data.hits ?? []).map((h) => ({
      source: 'modrinth' as const,
      id: h.project_id,
      slug: h.slug,
      title: h.title,
      description: h.description ?? '',
      iconUrl: h.icon_url,
      downloads: h.downloads ?? 0,
      author: h.author ?? '',
      categories: (h.categories ?? [])
        .filter((c) => !LOADER_KEYS.has(c))
        .map((c) => kind.tagLabel[c] ?? c),
      gameVersions: (h.versions ?? []).slice(0, 8),
      loaders: (h.categories ?? []).filter((c) => LOADER_KEYS.has(c)),
      updated: h.date_modified ? Date.parse(h.date_modified) || 0 : 0,
      url:
        kind.mrProjectType === 'modpack'
          ? `https://modrinth.com/modpack/${h.slug}`
          : `https://modrinth.com/mod/${h.slug}`
    }))
  }
}

interface CfHit {
  id: number
  name: string
  slug: string
  summary?: string
  downloadCount?: number
  dateModified?: string
  categories?: { id: number; name: string }[]
  authors?: { name: string }[]
  logo?: { thumbnailUrl?: string }
  latestFilesIndexes?: { gameVersion: string; modLoader: number }[]
}

async function searchCurseforge(
  kind: SearchKind,
  q: PackSearchQuery
): Promise<{ items: PackSearchResult[]; total: number }> {
  const tag = kind.tags.find((t) => t.key === q.tag)
  const limit = q.limit ?? 20
  // 中文关键词：先用 mcmod 的译名索引补几个英文名，官方/镜像接口都不认中文
  const queries = await cfSearchQueries(q.query ?? '')
  const seen = new Map<string, PackSearchResult>()
  let total = 0
  for (const text of queries) {
    const params = new URLSearchParams({
      gameId: '432',
      classId: kind.cfClassId,
      searchFilter: text,
      pageSize: String(limit),
      index: String(q.offset ?? 0),
      sortField: CF_SORT[q.sort ?? 'default'],
      sortOrder: 'desc'
    })
    if (q.gameVersion) params.set('gameVersion', q.gameVersion)
    if (q.loader) {
      const loader = PACK_LOADERS.find((l) => l.key === q.loader)
      if (loader) params.set('modLoaderType', String(loader.cf))
    }
    if (tag?.cf) params.set('categoryId', String(tag.cf))

    const { data } = await cfFetch<{ data: CfHit[]; pagination?: { totalCount?: number } }>(
      `/mods/search?${params}`,
      {},
      store.settings.curseforgeApiKey,
      30_000
    )
    if (!total) total = data.pagination?.totalCount ?? 0
    for (const m of data.data ?? []) {
      const id = String(m.id)
      if (seen.has(id)) continue
      const gvs = new Set<string>()
      const loaders = new Set<string>()
      for (const f of m.latestFilesIndexes ?? []) {
        if (f.gameVersion) gvs.add(f.gameVersion)
        const name = CF_LOADER_NAME[f.modLoader]
        if (name) loaders.add(name)
      }
      seen.set(id, {
        source: 'curseforge' as const,
        id,
        slug: m.slug ?? id,
        title: m.name ?? id,
        description: m.summary ?? '',
        iconUrl: m.logo?.thumbnailUrl,
        downloads: m.downloadCount ?? 0,
        author: (m.authors ?? [])[0]?.name ?? '',
        categories: (m.categories ?? []).map((c) => kind.cfTagLabel[c.id] ?? c.name),
        gameVersions: [...gvs].sort(compareMcVersion).slice(0, 8),
        loaders: [...loaders],
        updated: m.dateModified ? Date.parse(m.dateModified) || 0 : 0,
        url:
          kind.mrProjectType === 'modpack'
            ? `https://www.curseforge.com/minecraft/modpacks/${m.slug ?? m.id}`
            : `https://www.curseforge.com/minecraft/mc-mods/${m.slug ?? m.id}`
      })
      if (seen.size >= limit) break
    }
    if (seen.size >= limit) break
  }
  const items = [...seen.values()]
  return { items, total: total || items.length }
}

/** 默认排序时两边的“相关度”不可比，按名次交替合并，保证两个来源都有曝光 */
function interleave(a: PackSearchResult[], b: PackSearchResult[]): PackSearchResult[] {
  const out: PackSearchResult[] = []
  const max = Math.max(a.length, b.length)
  for (let i = 0; i < max; i++) {
    if (a[i]) out.push(a[i])
    if (b[i]) out.push(b[i])
  }
  return out
}

async function searchUnified(
  kind: SearchKind,
  q: PackSearchQuery
): Promise<{ results: PackSearchResult[]; total: number }> {
  const wanted = (q.sources?.length ? q.sources : ['modrinth', 'curseforge']) as PackSource[]
  const jobs: Promise<{ items: PackSearchResult[]; total: number }>[] = []
  const order: PackSource[] = []
  for (const src of wanted) {
    if (src === 'modrinth') {
      order.push(src)
      jobs.push(searchModrinth(kind, q))
    } else if (src === 'curseforge') {
      order.push(src)
      jobs.push(searchCurseforge(kind, q))
    }
  }
  const settled = await Promise.allSettled(jobs)
  const lists: PackSearchResult[][] = []
  let total = 0
  let firstError: unknown = null
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      lists.push(r.value.items)
      total += r.value.total
    } else {
      lists.push([])
      firstError = firstError ?? r.reason
      log.warn(`搜索失败（${order[i]}）`, String(r.reason))
    }
  })

  if (lists.every((l) => l.length === 0) && firstError) {
    throw new Error(`搜索失败：${String(firstError)}`)
  }

  let merged = lists.length === 2 ? interleave(lists[0], lists[1]) : lists[0] ?? []
  const sort = q.sort ?? 'default'
  if (sort === 'downloads') merged = [...merged].sort((a, b) => b.downloads - a.downloads)
  else if (sort === 'newest' || sort === 'updated') merged = [...merged].sort((a, b) => b.updated - a.updated)

  // 同一个项目常常同时在两个平台发布，按标题去重，避免“全部”里出现两遍
  const seen = new Set<string>()
  merged = merged.filter((r) => {
    const key = r.title.trim().toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  return { results: merged, total }
}

let versionFacetCache: { at: number; versions: string[] } | null = null

async function filterMetaFor(kind: SearchKind): Promise<PackFilterMeta> {
  let versions: string[] = []
  // 版本列表一小时内不会变，缓存住：每次进页面都请求一遍纯属浪费
  if (versionFacetCache && Date.now() - versionFacetCache.at < 60 * 60 * 1000) {
    versions = versionFacetCache.versions
  } else {
    try {
      const tags = await mrJson<{ version: string; version_type: string }[]>('/tag/game_version')
      versions = tags
        .filter((t) => t.version_type === 'release')
        .map((t) => t.version)
        .slice(0, 80)
      versionFacetCache = { at: Date.now(), versions }
    } catch (e) {
      log.warn('读取 MC 版本列表失败', String(e))
    }
  }
  return {
    tags: kind.tags.map(({ key, label }) => ({ key, label })),
    loaders: PACK_LOADERS.map(({ key, label }) => ({ key, label })),
    versions
  }
}

const CF_RELEASE_TYPE: Record<number, string> = { 1: '正式版', 2: '测试版', 3: 'Alpha' }
const MR_RELEASE_TYPE: Record<string, string> = { release: '正式版', beta: '测试版', alpha: 'Alpha' }

/** 列出某个项目的可下载文件（两个来源统一成一种结构） */
async function listFiles(
  source: PackSource,
  projectId: string,
  gameVersion?: string,
  loader?: string
): Promise<PackFile[]> {
  if (source === 'modrinth') {
    const versions = await listProjectVersions(projectId, gameVersion, loader)
    return versions.map((v) => ({
      source: 'modrinth' as const,
      projectId,
      id: v.id,
      label: v.versionNumber || v.name,
      fileName: v.fileName,
      gameVersions: v.gameVersions,
      loaders: v.loaders,
      size: v.fileSize,
      date: '',
      releaseType: MR_RELEASE_TYPE[v.versionType ?? 'release'] ?? '正式版',
      version: v
    }))
  }
  const cfParams = new URLSearchParams({ pageSize: '50', index: '0' })
  if (gameVersion) cfParams.set('gameVersion', gameVersion)
  if (loader) {
    const l = PACK_LOADERS.find((x) => x.key === loader)
    if (l) cfParams.set('modLoaderType', String(l.cf))
  }
  // 带上 gameVersion 才能拿到老版本的文件：CurseForge 默认只按时间倒序给最新一页
  const { data } = await cfFetch<{
    data: {
      id: number
      fileName: string
      displayName?: string
      fileLength?: number
      fileDate?: string
      releaseType?: number
      gameVersions?: string[]
    }[]
  }>(`/mods/${projectId}/files?${cfParams}`, {}, store.settings.curseforgeApiKey, 30_000)
  return (data.data ?? [])
    .map((f) => {
      const tags = f.gameVersions ?? []
      const gvs = tags.filter((g) => /^\d/.test(g))
      const loaders = tags.filter((g) => !/^\d/.test(g)).map((g) => g.toLowerCase())
      return {
        source: 'curseforge' as const,
        projectId,
        id: String(f.id),
        label: f.displayName || f.fileName,
        fileName: f.fileName,
        gameVersions: gvs,
        loaders,
        size: f.fileLength ?? 0,
        date: f.fileDate ?? '',
        releaseType: CF_RELEASE_TYPE[f.releaseType ?? 1] ?? '正式版'
      }
    })
    .filter((f) => !gameVersion || f.gameVersions.includes(gameVersion))
    .filter((f) => !loader || f.loaders.length === 0 || f.loaders.includes(loader))
}

/* ------------------------------ 整合包对外接口 ----------------------------- */

export function searchPacks(q: PackSearchQuery): Promise<{ results: PackSearchResult[]; total: number }> {
  return searchUnified(PACK_KIND, q)
}

export function packFilterMeta(): Promise<PackFilterMeta> {
  return filterMetaFor(PACK_KIND)
}

export function listPackFiles(
  source: PackSource,
  projectId: string,
  gameVersion?: string,
  loader?: string
): Promise<PackFile[]> {
  return listFiles(source, projectId, gameVersion, loader)
}

/* ------------------------------- 模组对外接口 ------------------------------ */

export function searchModsUnified(q: PackSearchQuery): Promise<{ results: PackSearchResult[]; total: number }> {
  return searchUnified(MOD_KIND, q)
}

export function modFilterMeta(): Promise<PackFilterMeta> {
  return filterMetaFor(MOD_KIND)
}

export function listModFiles(
  source: PackSource,
  projectId: string,
  gameVersion?: string,
  loader?: string
): Promise<PackFile[]> {
  return listFiles(source, projectId, gameVersion, loader)
}
