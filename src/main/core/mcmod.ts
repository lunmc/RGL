import { log } from '../log'
import { RGL_UA } from './ua'

/**
 * MC 百科（mcmod.cn）中文译名查询
 *
 * 站内搜索结果的条目标题形如：
 *   [JEI] JEI物品管理器 (Just Enough Items)
 *   钠 (Sodium)
 * 这里把「括号里的英文名」和「去掉 [缩写] 之后的中文名」拆出来，
 * 用英文名做匹配，命中才认中文名，避免把搜索结果第一条的名字乱扣到别的模组上。
 *
 * 只用于给已安装模组加中文前缀，不参与搜索与下载。
 */

const MCMOD_SEARCH = 'https://search.mcmod.cn/s?key='
const CN_RE = /[\u3400-\u9fff]/

/** 浏览器 UA：mcmod 对非浏览器 UA 会直接给空页（末尾仍带上启动器标识） */
const BROWSER_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 ${RGL_UA}`

function unescapeHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export interface McmodTitle {
  /** 中文译名（没有则空） */
  cn?: string
  /** 括号里的英文名 */
  en?: string
  /** 方括号里的简称（通常是英文缩写） */
  short?: string
}

/** 拆解 mcmod 搜索结果标题 */
export function parseMcmodTitle(raw: string): McmodTitle {
  let t = unescapeHtml(raw)
  const out: McmodTitle = {}
  // 末尾的英文名：(Just Enough Items) / （Sodium）
  const tail = /^(.*?)\s*[（(]\s*([^()（）]{2,80})\s*[)）]\s*$/.exec(t)
  if (tail) {
    t = tail[1].trim()
    out.en = tail[2].trim()
  }
  // 开头的 [JEI] 简称
  const head = /^\[([^\]]{1,24})\]\s*(.*)$/.exec(t)
  if (head) {
    out.short = head[1].trim()
    t = head[2].trim()
  }
  if (t && CN_RE.test(t)) out.cn = t
  else if (!out.cn && out.short && CN_RE.test(out.short)) out.cn = out.short
  return out
}

function norm(s?: string): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/** 搜索词去掉版本号 / 加载器后缀，`Create - 1.20.1-fabric` → `Create` */
function cleanQuery(name: string): string {
  return name
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[（(][^()（）]*[）)]/g, ' ')
    .replace(/\b(v|ver|version)?\s?\d+(\.\d+)+[0-9a-z.+-]*/gi, ' ')
    .replace(/\b(fabric|forge|neoforge|quilt)\b/gi, ' ')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 全局节流：任意两次请求之间至少间隔 1 秒。
 * mcmod 对短时间内的连续搜索会直接返回空页，所以这里不做并发，
 * 所有查询（包括兜底查询和重试）都排进同一队列，一秒一个。
 */
const MIN_INTERVAL_MS = 1000
let lastRequestAt = 0
/** 撞到限流后的整体冷却截止时间 */
let penaltyUntil = 0
let queue: Promise<unknown> = Promise.resolve()

/** 被限流后整体退避几秒，别顶着继续发 */
function noteThrottled(): void {
  penaltyUntil = Math.max(penaltyUntil, Date.now() + 2500)
}

/** 把一次请求排进串行队列，保证 1 个/秒 */
function schedule<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const notBefore = Math.max(lastRequestAt + MIN_INTERVAL_MS, penaltyUntil)
    const wait = notBefore - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    lastRequestAt = Date.now()
    return fn()
  })
  queue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/**
 * 真·没搜到：页面里会写「没有找到与“ xxx ”有关的内容」；
 * 被限流时页面只是少掉结果列表，没有这句话。两者必须区分开，
 * 否则「确实没有中文名」的模组会被当成限流反复重试、也缓存不下来。
 */
const NO_HIT_MARK = '没有找到与'

/** 单次请求：正常结果页和「确实没搜到」页都算有效，只有限流页返回 null */
async function fetchSearchPageOnce(query: string): Promise<string | null> {
  const res = await fetch(`${MCMOD_SEARCH}${encodeURIComponent(query)}`, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6'
    },
    signal: AbortSignal.timeout(12_000)
  })
  if (!res.ok) {
    if (res.status === 429 || res.status === 403) noteThrottled()
    throw new Error(`HTTP ${res.status}`)
  }
  const html = await res.text()
  if (html.includes('result-item') || html.includes('search-result-list')) return html
  if (html.includes(NO_HIT_MARK)) return html
  noteThrottled()
  log.warn(`mcmod 搜索 ${query} 被限流（空页 ${html.length} 字节）`)
  return null
}

/** mcmod 的搜索页有三种返回：正常结果页、确实没搜到、被限流的空页 */
async function fetchSearchPage(query: string): Promise<string | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const html = await schedule(() => fetchSearchPageOnce(query))
      if (html) return html
    } catch (e) {
      log.warn(`mcmod 搜索 ${query} 失败（第 ${attempt} 次）`, String(e))
    }
    // 被限流：越等越久（1.5s / 3s），再加上队列本身的 1 秒间隔
    await new Promise((r) => setTimeout(r, 1500 * attempt))
  }
  return null
}

/** 中文名去掉表情符号与多余标点：`玉 🔍` → `玉` */
function sanitizeCn(cn: string): string | null {
  const cleaned = cn
    .replace(/[^\u3400-\u9fffA-Za-z0-9·\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || null
}

/** 教程/攻略类条目不是模组本体，名字长这样的一律不要 */
const ARTICLE_RE = /指南|教程|介绍|攻略|汇总|列表|问答|资料|公告|日志|配置|安装|说明|更新|答疑/

function matchOne(html: string, key: string): { score: number; cn: string } | null {
  const re =
    /href="(?:https?:)?\/\/(?:www\.)?mcmod\.cn\/(?:class|item|modpack|post)\/(\d+)\.html"[^>]*>([\s\S]{0,300}?)<\/a>/g
  let best: { score: number; cn: string } | null = null
  let seen = 0
  for (const m of html.matchAll(re)) {
    const raw = unescapeHtml(m[2])
    const title = parseMcmodTitle(m[2])
    const cn = title.cn ? sanitizeCn(title.cn) : null
    if (!cn || cn.length > 24 || ARTICLE_RE.test(cn)) continue
    seen++
    const en = norm(title.en)
    const short = norm(title.short)
    let score = 0
    // 括号里的英文名和查的词完全一致：最可信
    if (en && en === key) score = 4
    // [AS] 这种方括号简称对上
    else if (short && short === key) score = 2
    else {
      // 英文名直接写在标题里（没有括号），去掉中文后应当只剩这个名字
      const rest = norm(raw.split(title.cn ?? '').join(' '))
      if (rest && rest === key) score = 3
    }
    if (score > (best?.score ?? 0)) best = { score, cn }
    if (best?.score === 4) break
    if (seen >= 40) break
  }
  // 只要对得上英文名的条目；一条都没对上就不硬凑
  return best && best.score >= 2 ? best : null
}

/**
 * 用模组英文名去 mcmod 查中文名，查不到时再用 modId 兜底查一次。
 * 找不到可信的对应条目不硬凑，返回 null（界面就不加前缀）。
 */
export async function mcmodChineseName(name: string, fallbackQuery?: string): Promise<string | null> {
  const queries: string[] = []
  for (const raw of [name, fallbackQuery]) {
    const q = cleanQuery(raw ?? '')
    if (!q || CN_RE.test(q)) continue
    if (norm(q).length < 2) continue
    if (!queries.includes(q)) queries.push(q)
  }
  if (!queries.length) return null

  for (const query of queries) {
    const html = await fetchSearchPage(query)
    if (!html) continue
    const hit = matchOne(html, norm(query))
    if (hit) {
      log.info(`mcmod 中文名：${query} → ${hit.cn}（匹配度 ${hit.score}）`)
      return hit.cn
    }
  }
  log.info(`mcmod 中文名：${queries.join(' / ')} → 未找到可信条目`)
  return null
}
