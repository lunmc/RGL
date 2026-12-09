import { fetchJson, fetchText, sleep } from './http'
import { log } from '../log'
import { RGL_UA } from './ua'

/**
 * CurseForge 社区镜像 / 聚合索引
 *
 * 官方 api.curseforge.com 必须带 Key，这里按「能用哪个用哪个」的顺序兜底：
 *   1. 用户自己填了 Key → 官方接口（最准、最新）
 *   2. MCIM（mod.mcimirror.top）：社区维护的 CurseForge 缓存镜像，接口与官方完全兼容，
 *      由镜像侧携带合法 Key 请求上游，我们不需要 Key
 *   3. CurseTools（api.curse.tools）：另一个社区代理，部分网络能通
 * 另外用 MC 百科（mcmod.cn）做中文关键词的「译名 → 英文名」辅助索引：
 * 官方/镜像搜索都不认中文，先用 mcmod 把「物品管理器」翻成 “Just Enough Items” 再搜。
 * mcmod 只提供译名与条目 ID，不含文件列表，因此只用于搜索辅助，不参与指纹反查。
 */

export const CF_OFFICIAL = 'https://api.curseforge.com/v1'
export const CF_MCIM = 'https://mod.mcimirror.top/curseforge/v1'
export const CF_CURSETOOLS = 'https://api.curse.tools/v1/cf'

export interface CfSource {
  label: string
  base: string
  key?: string
}

/** MCIM 永远排第一（搜索 / 项目详情 / 文件列表 / 整合包浏览），CurseTools 次之，填了 Key 才用官方 */
export function cfSources(apiKey = ''): CfSource[] {
  const out: CfSource[] = [{ label: 'MCIM 镜像', base: CF_MCIM }]
  out.push({ label: 'CurseTools 代理', base: CF_CURSETOOLS })
  if (apiKey) out.push({ label: 'CurseForge 官方', base: CF_OFFICIAL, key: apiKey })
  return out
}

export interface CfFetchResult<T> {
  data: T
  /** 实际命中的来源，便于日志 / 提示文案 */
  via: string
}

/**
 * 按来源链请求 CurseForge 兼容接口。path 形如 `/mods/search?...`
 * 每个来源内部只请求一次，失败就换下一个来源，避免在不可用的镜像上反复超时。
 */
export async function cfFetch<T>(
  path: string,
  init: RequestInit = {},
  apiKey = '',
  timeoutMs = 30_000,
  bodyFor?: (src: CfSource) => string | undefined
): Promise<CfFetchResult<T>> {
  let lastErr: unknown
  for (const src of cfSources(apiKey)) {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(init.headers as Record<string, string> | undefined)
      }
      if (src.key) headers['x-api-key'] = src.key
      const body = bodyFor ? bodyFor(src) : undefined
      const data = await fetchJson<T>(`${src.base}${path}`, {
        ...init,
        ...(body === undefined ? {} : { body }),
        headers,
        retries: 0,
        signal: AbortSignal.timeout(timeoutMs)
      })
      return { data, via: src.label }
    } catch (e) {
      lastErr = e
      log.warn(`CurseForge 接口失败（${src.label}）`, path.slice(0, 120), String(e))
      await sleep(200)
    }
  }
  throw new Error(
    `CurseForge 接口暂时不可用（已依次尝试 ${cfSources(apiKey)
      .map((s) => s.label)
      .join(' / ')}）：${String(lastErr)}`
  )
}

/* ------------------------------ 指纹反查（导出用） ------------------------------ */

export interface CfFingerprintMatch {
  fingerprint: number
  file?: { id: number; modId: number; fileName?: string; displayName?: string }
}

/** 一批指纹里最多塞多少个（官方上限 200，取 100 更稳） */
const FP_BATCH = 100

/**
 * 批量指纹反查：有 Key 时走官方；无 Key 时 MCIM 镜像的指纹库实测是空的，
 * 所以导出流程在无 Key 时改走下面的 sha1 反查（cfSha1Lookup）。
 * 官方返回结构：{ data: { exactMatches: [{ fingerprint, file }] } }
 */
export async function cfFingerprintMatches(
  prints: number[],
  apiKey = '',
  onBatch?: (done: number, total: number, via: string) => void
): Promise<{ matches: CfFingerprintMatch[]; via: string }> {
  const all: CfFingerprintMatch[] = []
  let via = ''
  for (let i = 0; i < prints.length; i += FP_BATCH) {
    const batch = prints.slice(i, i + FP_BATCH)
    const res = await cfFetch<{
      data?: { exactMatches?: any[] }
    }>(
      '/fingerprints',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      },
      apiKey,
      45_000,
      // 官方要 [{fileId, fingerprint}]，MCIM 只收指纹数组（实测传对象会 400 expected i64）
      (src) =>
        JSON.stringify({
          fingerprints:
            src.base === CF_MCIM ? batch : batch.map((fp) => ({ fileId: 0, fingerprint: fp }))
        })
    )
    via = res.via
    for (const m of res.data?.data?.exactMatches ?? []) {
      const fp = Number(m?.fingerprint ?? m?.id)
      const file = m?.file ?? m?.latestFiles?.[0]
      if (Number.isFinite(fp) && file?.id && file.modId) {
        all.push({ fingerprint: fp, file })
      }
    }
    onBatch?.(Math.min(i + FP_BATCH, prints.length), prints.length, via)
  }
  return { matches: all, via }
}

/* ------------------------- sha1 反查（无 Key 导出用） ------------------------- */

export interface CfSha1Hit {
  projectId: number
  fileId: number
  fileName?: string
  via: string
}

/** 从模组 jar 文件名拆出搜索词：AdvancedPeripherals-1.21.1-0.8.2a → Advanced Peripherals */
export function cfNameQueries(name: string): string[] {
  const base = name.replace(/\.jar$/i, '')
  const out: string[] = []
  for (const raw of [base, base.replace(/([a-z0-9])([A-Z])/g, '$1 $2')]) {
    const q = raw
      .replace(/[[\]()]/g, ' ')
      .replace(/[-_+.]+/g, ' ')
      .replace(/\b(neoforge|forge|fabric|quilt)\b/gi, ' ')
      .replace(/\bv?\d[\w.+-]*/g, ' ')
      .replace(/\bmc\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (q.length >= 3 && !out.includes(q)) out.push(q)
  }
  return out.slice(0, 2)
}

/**
 * 无 Key 时按 sha1 反查 CurseForge 的 projectID/fileID：
 * 文件名 → 项目搜索 → 项目文件列表里比对 hashes.sha1（镜像返回的哈希是官方原值）。
 * 有并发上限和总时长预算，超出的模组由调用方放进 overrides。
 */
export async function cfSha1Lookup(
  items: { sha1: string; name: string }[],
  apiKey = '',
  onProgress?: (done: number, total: number, hits: number, via: string) => void,
  opts: { budgetMs?: number; concurrency?: number; candidates?: number } = {}
): Promise<{ map: Map<string, CfSha1Hit>; via: string; aborted: boolean }> {
  const map = new Map<string, CfSha1Hit>()
  const projectFiles = new Map<number, Map<string, CfSha1Hit>>()
  const budgetMs = opts.budgetMs ?? 240_000
  const concurrency = Math.max(1, Math.min(6, opts.concurrency ?? 6))
  const candidates = opts.candidates ?? 5
  const t0 = Date.now()
  let via = ''
  let idx = 0
  let done = 0
  let failStreak = 0
  let aborted = false

  const filesOf = async (projectId: number): Promise<Map<string, CfSha1Hit> | null> => {
    const cached = projectFiles.get(projectId)
    if (cached) return cached
    try {
      const res = await cfFetch<{ data?: any[] }>(`/mods/${projectId}/files?pageSize=200`, {}, apiKey, 30_000)
      via = res.via
      const m = new Map<string, CfSha1Hit>()
      for (const f of res.data?.data ?? []) {
        const sha = (f.hashes ?? []).find((h: any) => h.algo === 1)?.value
        if (sha) m.set(String(sha).toLowerCase(), { projectId, fileId: f.id, fileName: f.fileName, via: res.via })
      }
      projectFiles.set(projectId, m)
      return m
    } catch (e) {
      log.warn(`读取 CurseForge 项目 ${projectId} 文件失败`, String(e))
      return null
    }
  }

  const worker = async (): Promise<void> => {
    while (!aborted) {
      const i = idx++
      if (i >= items.length) return
      if (Date.now() - t0 > budgetMs) {
        aborted = true
        return
      }
      const it = items[i]
      let hit: CfSha1Hit | undefined
      try {
        for (const q of cfNameQueries(it.name)) {
          const params = new URLSearchParams({
            gameId: '432',
            classId: '6',
            pageSize: String(candidates),
            searchFilter: q
          })
          const res = await cfFetch<{ data?: any[] }>(`/mods/search?${params}`, {}, apiKey, 25_000)
          via = res.via
          for (const proj of (res.data?.data ?? []).slice(0, candidates)) {
            if (!proj?.id) continue
            const files = await filesOf(proj.id)
            const h = files?.get(it.sha1.toLowerCase())
            if (h) {
              hit = h
              break
            }
          }
          if (hit) break
        }
        failStreak = 0
      } catch (e) {
        failStreak++
        log.warn('CurseForge sha1 反查失败', it.name, String(e))
        if (failStreak >= 3) {
          aborted = true
          return
        }
      }
      if (hit) map.set(it.sha1, hit)
      done++
      onProgress?.(done, items.length, map.size, via)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(items.length, 1)) }, worker))
  log.info(`CurseForge sha1 反查：${map.size}/${items.length} 命中（${via || '无'}）`)
  return { map, via, aborted }
}

/* --------------------------- mcmod 中文译名辅助索引 --------------------------- */

const MCMOD_SEARCH = 'https://search.mcmod.cn/s?key='
const CJK_RE = /[\u3400-\u9fff]/

export function hasCJK(text: string): boolean {
  return CJK_RE.test(text)
}

const unescapeHtml = (s: string): string =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

/**
 * 用 MC 百科搜索把中文关键词换成候选英文名。
 * 结果标题形如 `[JEI] JEI物品管理器 (Just Enough Items)`，取括号里的英文部分。
 */
export async function mcmodEnglishNames(query: string, limit = 4): Promise<string[]> {
  const q = query.trim()
  if (!q || !hasCJK(q)) return []
  try {
    const html = await fetchText(`${MCMOD_SEARCH}${encodeURIComponent(q)}`, {
      headers: {
        // mcmod 对非浏览器 UA 会直接给空页，这里伪装成桌面浏览器（末尾仍带上启动器标识）
        'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 ${RGL_UA}`,
        Accept: 'text/html,application/xhtml+xml'
      }
    })
    const names: string[] = []
    // 只取搜索结果条目标题里的 <a href=".../class/<id>.html">标题</a>
    const re = /href="(?:https?:)?\/\/(?:www\.)?mcmod\.cn\/class\/(\d+)\.html"[^>]*>([\s\S]{0,300}?)<\/a>/g
    for (const m of html.matchAll(re)) {
      const title = unescapeHtml(m[2])
      if (!title) continue
      for (const g of title.matchAll(/\(([^()]{2,80})\)/g)) {
        const en = g[1].trim()
        // 英文名至少两个拉丁字母，且不能还是中文
        if (/[A-Za-z]{2}/.test(en) && !CJK_RE.test(en) && !names.includes(en)) names.push(en)
      }
      if (names.length >= limit) break
    }
    log.info(`mcmod 译名辅助：${q} → ${names.join(' / ') || '（无）'}`)
    return names.slice(0, limit)
  } catch (e) {
    log.warn('mcmod 译名辅助失败，按原关键词搜索', String(e))
    return []
  }
}

/** 中文查询时给出「原词 + 译名候选」的搜索词列表 */
export async function cfSearchQueries(query: string): Promise<string[]> {
  const q = query.trim()
  if (!q) return ['']
  if (!hasCJK(q)) return [q]
  const extra = await mcmodEnglishNames(q)
  return [q, ...extra]
}
