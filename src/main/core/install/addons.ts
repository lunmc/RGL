import { log } from '../../log'
import { RGL_UA } from '../ua'
import { listProjectVersions } from '../modrinth'
import { listForgeVersions, listNeoForgeVersions } from './loaders'
import { listOptifineVersions } from './optifine'
import { hasLabyModBuild } from './labymod'

/**
 * 各加载器 / 额外组件的「配套模组」
 * Fabric、Quilt 都靠外置 API 才有完整的模组接口；Forge / NeoForge 的 API 在加载器本体里，不需要额外装
 */
export type CompanionKind = 'fabric-api' | 'qfapi'

export interface CompanionDef {
  projectId: string
  /** 用哪个 Modrinth loader 标签筛选（Fabric API 只有 fabric 标签，Quilt 也能加载） */
  listingLoader: 'fabric' | 'quilt'
  label: string
  desc: string
}

export const COMPANIONS: Record<CompanionKind, CompanionDef> = {
  'fabric-api': {
    projectId: 'P7dR8mSH',
    listingLoader: 'fabric',
    label: 'Fabric API',
    desc: 'Fabric 官方 API，Quilt 环境下也能加载'
  },
  qfapi: {
    projectId: 'qvIfYCYJ',
    listingLoader: 'quilt',
    label: 'QFAPI / QSL',
    desc: 'Quilt 官方标准库，内含 Fabric API 兼容层（需 Quilt 加载器）'
  }
}

/** 某个加载器可选的配套（按顺序展示，第一个是「原生」推荐项） */
export const LOADER_COMPANIONS: Partial<Record<'fabric' | 'quilt' | 'forge' | 'neoforge', CompanionKind[]>> = {
  fabric: ['fabric-api'],
  quilt: ['qfapi', 'fabric-api']
}

export interface AddonSupport {
  /** 加载器是否有该版本的构建 */
  fabric: boolean
  quilt: boolean
  forge: boolean
  neoforge: boolean
  optifine: boolean
  labymod: boolean
  /** 配套模组是否有该版本的构建 */
  fabricApi: boolean
  qfapi: boolean
}

/**
 * LabyMod 支持哪些 MC 版本不再硬编码，直接问官方清单（见 labymod.ts）
 * 之前按「1.8/1.12/1.16~1.21」写死，遇到 26.x 这种新版本号体系会误判成不支持
 */
export { LABY_DOWNLOAD_URL, hasLabyModBuild, listLabyModBuilds, installLabyMod } from './labymod'

const supportCache = new Map<string, AddonSupport>()

/** 单个数据源最多等这么久，慢/被墙的源不能拖住整个支持矩阵 */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))
  ])
}

const META: Record<'fabric' | 'quilt', string> = {
  fabric: 'https://meta.fabricmc.net/v2',
  quilt: 'https://meta.quiltmc.org/v3'
}

/**
 * 直接问 meta 这个 MC 版本有没有加载器构建
 * 注意不能复用 listLoaderVersions：它在按版本查询失败时会回退到「全部加载器版本」，
 * 而 fabric meta 对不支持的版本返回 400，会把 1.7.10 这种版本误判成「支持」
 */
async function safeHasLoader(loader: 'fabric' | 'quilt', mc: string): Promise<boolean> {
  try {
    const res = await fetch(`${META[loader]}/versions/loader/${encodeURIComponent(mc)}`, {
      headers: { 'User-Agent': RGL_UA },
      signal: AbortSignal.timeout(6000)
    })
    if (res.status === 400 || res.status === 404) return false
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = (await res.json()) as unknown
    return Array.isArray(data) && data.length > 0
  } catch (e) {
    // 网络问题时宁可显示入口（点进去会提示没有构建），也不要凭空隐藏
    log.warn('加载器支持探测失败，暂按支持处理', loader, mc, String(e))
    return true
  }
}

/** NeoForge 版本号跟 MC 版本绑定（1.20.2 -> 20.2.x），列表拉不到时按规则判断 */
function neoforgeByRule(mc: string): boolean {
  const m = /^1\.(\d+)(?:\.(\d+))?/.exec(mc)
  if (!m) return /^\d+\.\d+/.test(mc)
  const minor = Number(m[1])
  const patch = Number(m[2] ?? 0)
  return minor > 20 || (minor === 20 && patch >= 2)
}

async function safeHasProject(kind: CompanionKind, mc: string): Promise<boolean> {
  try {
    const def = COMPANIONS[kind]
    return (await listProjectVersions(def.projectId, mc, def.listingLoader)).length > 0
  } catch (e) {
    log.warn('查询配套模组版本失败', kind, mc, String(e))
    return false
  }
}

/**
 * 一次性算出某个 MC 版本支持哪些加载器 / 额外组件
 * UI 用它决定哪些入口要显示（不支持的版本直接隐藏，而不是点进去才报错）
 */
export async function addonSupport(mc: string): Promise<AddonSupport> {
  const hit = supportCache.get(mc)
  if (hit) return hit

  const [fabric, quilt, forgeList, neoList, ofList, fabricApi, qfapi, labymod] = await Promise.all([
    withTimeout(safeHasLoader('fabric', mc), 7000, true),
    withTimeout(safeHasLoader('quilt', mc), 7000, true),
    withTimeout(listForgeVersions(mc).catch(() => [] as string[]), 8000, [] as string[]),
    withTimeout(listNeoForgeVersions(mc).catch(() => [] as string[]), 6000, [] as string[]),
    withTimeout(listOptifineVersions(mc).catch(() => []), 6000, []),
    withTimeout(safeHasProject('fabric-api', mc), 8000, true),
    withTimeout(safeHasProject('qfapi', mc), 8000, true),
    withTimeout(hasLabyModBuild(mc).catch(() => true), 8000, true)
  ])

  const info: AddonSupport = {
    fabric,
    quilt,
    forge: forgeList.length > 0 || /^1\.\d+/.test(mc),
    neoforge: neoList.length > 0 || neoforgeByRule(mc),
    optifine: ofList.length > 0,
    labymod,
    fabricApi,
    qfapi
  }
  supportCache.set(mc, info)
  return info
}
