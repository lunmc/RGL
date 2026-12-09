import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { ReleaseAsset, UpdateInfo } from '../../shared/types'
import { launcherDataDir } from '../paths'
import { fetchJson } from './http'
import { log } from '../log'

/**
 * 更新检查：Gitee 公开仓库的 Releases API（匿名可读，无需 token）
 *
 * - 仓库：https://gitee.com/JBountyWave/rgl
 * - 接口：/api/v5/repos/{owner}/{repo}/releases/latest
 * - 频率：默认一天只请求一次（启动时），手动点「检查更新」强制请求
 * - 判定：tag_name 与当前 app.getVersion() 不同即视为有新版本
 */

export const GITEE_REPO = 'JBountyWave/rgl'
const RELEASES_API = `https://gitee.com/api/v5/repos/${GITEE_REPO}/releases?page=1&per_page=10&direction=desc`
export const RELEASES_PAGE = `https://gitee.com/${GITEE_REPO}/releases`

interface State {
  /** 上次网络检查的本地日期（YYYY-MM-DD） */
  day?: string
  info?: UpdateInfo
}

function stateFile(): string {
  return path.join(launcherDataDir(), 'update.json')
}

function readState(): State {
  try {
    if (fs.existsSync(stateFile())) return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as State
  } catch (e) {
    log.warn('读取更新状态失败', String(e))
  }
  return {}
}

function writeState(s: State): void {
  try {
    fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2), 'utf8')
  } catch (e) {
    log.warn('写入更新状态失败', String(e))
  }
}

function today(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 版本号规范化：去掉前导 v / 结尾说明，只留数字段用于比较 */
export function parseVersion(v: string): number[] {
  const cleaned = String(v)
    .trim()
    .replace(/^[vV]/, '')
    .split(/[^\d]/)
    .filter(Boolean)
  return cleaned.slice(0, 4).map((x) => Number(x) || 0)
}

/** a > b 返回 1，相等 0，a < b 返回 -1 */
export function compareVersion(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? 0
    const q = y[i] ?? 0
    if (p !== q) return p > q ? 1 : -1
  }
  return 0
}

function pickDownload(assets: ReleaseAsset[]): string | undefined {
  const exe = assets.find((a) => /\.exe$/i.test(a.name))
  if (exe) return exe.url
  const zip = assets.find((a) => /\.(zip|7z)$/i.test(a.name))
  return zip?.url
}

interface GiteeRelease {
  tag_name?: string
  name?: string
  body?: string
  html_url?: string
  created_at?: string
  assets?: { name?: string; browser_download_url?: string; size?: number }[]
}

/**
 * 检查更新。
 * force=false 时当天已检查过就直接返回缓存，不发请求（对应「每天第一次打开」）；
 * 同一天的并发调用共用同一次网络请求。
 */
let inflight: Promise<UpdateInfo> | null = null

export function checkUpdate(force = false): Promise<UpdateInfo> {
  if (!force && inflight) return inflight
  const p = runCheck(force).finally(() => {
    if (inflight === p) inflight = null
  })
  if (!force) inflight = p
  return p
}

async function runCheck(force: boolean): Promise<UpdateInfo> {
  const state = readState()
  const current = app.getVersion()
  if (!force && state.day === today() && state.info) {
    return { ...state.info, current, fromCache: true }
  }

  let rel: GiteeRelease | null = null
  let fetchError: unknown = null
  try {
    // 仓库还没发过版时 /releases/latest 会 404，直接用列表接口取最新一条更稳
    const list = await fetchJson<GiteeRelease[]>(RELEASES_API, {
      headers: { Accept: 'application/json' },
      retries: 1
    })
    const arr = Array.isArray(list) ? list : []
    arr.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
    rel = arr.find((r) => String(r.tag_name ?? '').trim()) ?? null
  } catch (e) {
    fetchError = e
  }

  if (fetchError) {
    log.warn('检查更新失败', String(fetchError))
    // 有旧数据就先给旧的；没有则把错误抛给调用方（手动检查会提示）
    if (state.info) return { ...state.info, current, fromCache: true }
    throw new Error(`检查更新失败：${String(fetchError).replace(/^Error:\s*/, '').slice(0, 120)}`)
  }

  // 仓库存在但还没有任何发行版：不算错误，当作「已是最新」
  if (!rel) {
    const info: UpdateInfo = {
      current,
      latest: current,
      tag: '',
      hasUpdate: false,
      title: '暂无发行版',
      notes: '仓库还没有发布任何发行版，等作者发布后会在这里提示。',
      pageUrl: RELEASES_PAGE,
      assets: [],
      checkedAt: Date.now()
    }
    writeState({ day: today(), info })
    log.info('更新检查：仓库暂无发行版')
    return info
  }

  const tag = String(rel.tag_name ?? rel.name ?? '').trim()
  const latest = tag.replace(/^[vV]/, '')
  const assets: ReleaseAsset[] = (rel.assets ?? []).map((a) => ({
    name: a.name ?? '',
    url: a.browser_download_url ?? '',
    size: a.size ?? 0
  }))
  const info: UpdateInfo = {
    current,
    latest,
    tag,
    hasUpdate: compareVersion(latest, current) !== 0,
    title: rel.name?.trim() || `RGL ${latest}`,
    notes: (rel.body ?? '').trim(),
    pageUrl: rel.html_url || RELEASES_PAGE,
    assets,
    checkedAt: Date.now(),
    downloadUrl: pickDownload(assets)
  }
  writeState({ day: today(), info })
  log.info(`更新检查：当前 ${current} / 最新 ${latest}${info.hasUpdate ? '（有新版本）' : '（已是最新）'}`)
  return info
}
