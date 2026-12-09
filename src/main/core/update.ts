import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { app, shell } from 'electron'
import type { ApplyUpdateResult, ReleaseAsset, UpdateInfo, UpdateProgress } from '../../shared/types'
import { launcherDataDir } from '../paths'
import { fetchJson } from './http'
import { RGL_UA } from './ua'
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
    // 缓存里的 hasUpdate 可能已经过时（版本刚被覆盖升级），按当前版本重算
    return { ...state.info, current, hasUpdate: compareVersion(state.info.latest, current) > 0, fromCache: true }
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
    if (state.info) return { ...state.info, current, hasUpdate: compareVersion(state.info.latest, current) > 0, fromCache: true }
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
    hasUpdate: compareVersion(latest, current) > 0,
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

/* ------------------------------- 自动更新：下载 + 覆盖 + 重启 ------------------------------- */

function updateDir(): string {
  const dir = path.join(launcherDataDir(), 'update')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function assetFor(info: UpdateInfo): ReleaseAsset | undefined {
  if (!info.downloadUrl) return undefined
  return info.assets.find((a) => a.url === info.downloadUrl)
}

/** 下载新版本到 <配置目录>/update/，边下边回报进度 */
async function downloadUpdate(info: UpdateInfo, onProgress: (p: UpdateProgress) => void): Promise<string> {
  const url = info.downloadUrl
  if (!url) throw new Error('发行版里没有可下载的安装包')
  const asset = assetFor(info)
  const name = asset?.name && /\.exe$/i.test(asset.name) ? asset.name : `RGL-${info.latest}-${process.arch}.exe`
  const dest = path.join(updateDir(), name)
  fs.rmSync(dest, { force: true })

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 10 * 60_000)
  let res: Response
  try {
    res = await fetch(url, { headers: { 'User-Agent': RGL_UA }, signal: ac.signal })
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`)

  const total = Number(res.headers.get('content-length')) || asset?.size || 0
  const out = fs.createWriteStream(dest)
  let received = 0
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      out.write(Buffer.from(chunk))
      received += chunk.length
      onProgress({
        phase: 'download',
        received,
        total,
        percent: total ? Math.min(99, Math.round((received / total) * 100)) : 0
      })
    }
    await new Promise<void>((resolve, reject) => out.end(() => resolve()))
  } catch (e) {
    out.destroy()
    fs.rmSync(dest, { force: true })
    throw e
  }
  if (total && received !== total) {
    fs.rmSync(dest, { force: true })
    throw new Error(`下载不完整（${received}/${total} 字节），请重试`)
  }
  log.info(`更新包已下载：${dest}（${received} 字节）`)
  return dest
}

/**
 * 等主进程退出后把新 exe 覆盖到当前路径，再启动它。
 * 用批处理是因为它在这个环境里能以 detached 方式活过父进程退出（powershell.exe 不行）；
 * 脚本按 GBK 写盘，这样中文文件名不会因代码页变成乱码。
 */
function launchReplacer(src: string, target: string): void {
  const dir = updateDir()
  const script = path.join(dir, 'apply-update.cmd')
  const logFile = path.join(dir, 'apply-update.log')
  const body = [
    '@echo off',
    'setlocal',
    `set "SRC=${src}"`,
    `set "TGT=${target}"`,
    `set "LOG=${logFile}"`,
    'set "DIR="',
    'for %%I in ("%TGT%") do set "DIR=%%~dpI"',
    'echo [%time%] waiting for launcher exit>>"%LOG%"',
    'set /a N=0',
    ':retry',
    'copy /y "%SRC%" "%TGT%" >nul 2>&1',
    'if not errorlevel 1 goto replaced',
    'set /a N+=1',
    'if %N% GEQ 90 goto failed',
    'ping -n 2 127.0.0.1 >nul',
    'goto retry',
    ':replaced',
    'echo [%time%] replaced>>"%LOG%"',
    'rem 清掉同目录里带版本号的旧启动器；用户改过名的文件不匹配，名字会保留',
    'for %%F in ("%DIR%RGL-*.exe") do (',
    '  if /I not "%%~fF"=="%TGT%" del /f /q "%%~fF" >nul 2>&1',
    ')',
    'goto launch',
    ':failed',
    'echo [%time%] replace-failed after %N% tries>>"%LOG%"',
    ':launch',
    'start "" "%TGT%"',
    'ping -n 2 127.0.0.1 >nul',
    'del "%SRC%" >nul 2>&1',
    '(goto) 2>nul & del "%~f0"'
  ].join('\r\n')
  writeGbk(script, body)
  log.info(`启动替换脚本：${script} → ${target}`)
  spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

/** 用系统的 GBK(936) 代码页写批处理：cmd 按本地代码页解析，中文路径才不会乱码 */
function writeGbk(file: string, text: string): void {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, text, 'utf8')
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  const cmd = [
    `$t = [IO.File]::ReadAllText('${tmp.replace(/'/g, "''")}', [Text.Encoding]::UTF8)`,
    `[IO.File]::WriteAllText('${file.replace(/'/g, "''")}', $t, [Text.Encoding]::GetEncoding(936))`
  ].join('; ')
  const r = spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { windowsHide: true })
  fs.rmSync(tmp, { force: true })
  if (r.status !== 0) {
    // 转码失败就退回 UTF-8 + 代码页 65001
    fs.writeFileSync(file, `chcp 65001 >nul\r\n${text}`, 'utf8')
  }
}

/**
 * 启动时清理同目录里带版本号的旧启动器（例如 RGL-0.1.2-x64.exe）。
 * 只匹配「RGL-数字.数字.数字…-架构.exe」，用户改过名或手动备份的文件不受影响。
 */
export function cleanupOldLaunchers(): void {
  if (!app.isPackaged || process.platform !== 'win32') return
  const target = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
  const dir = path.dirname(target)
  let names: string[] = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const isVersionedOld = /^RGL-\d+\.\d+\.\d+.*\.exe$/i.test(name)
    const isRenamedAway = /\.rgl-old$/i.test(name)
    if (!isVersionedOld && !isRenamedAway) continue
    if (path.join(dir, name).toLowerCase() === target.toLowerCase()) continue
    try {
      fs.rmSync(path.join(dir, name), { force: true })
      log.info(`清理旧启动器文件：${name}`)
    } catch {
      /* 被占用就下次启动再清 */
    }
  }
}

/**
 * 下载新版本并覆盖当前 exe，随后由外部脚本重启。
 * 返回后调用方应尽快 app.quit()，否则文件一直被占用。
 */
export async function applyUpdate(onProgress: (p: UpdateProgress) => void): Promise<ApplyUpdateResult> {
  if (!app.isPackaged) throw new Error('开发模式下不支持自动覆盖，请用打包版测试')
  if (process.platform !== 'win32') {
    const info = await checkUpdate(true)
    await shell.openExternal(info.downloadUrl ?? info.pageUrl)
    return { restarted: false, message: '当前平台请手动下载安装包' }
  }

  const info = (await checkUpdate(false)) as UpdateInfo
  if (compareVersion(info.latest, info.current) <= 0) {
    throw new Error(info.hasUpdate ? '当前版本比仓库发行版更新，已跳过' : '已经是最新版本')
  }
  if (!info.downloadUrl) throw new Error('发行版里没有可下载的 exe，请到发行版页面手动下载')

  const file = await downloadUpdate(info, onProgress)
  onProgress({ phase: 'replace', received: 1, total: 1, percent: 100 })
  // 便携版（electron-builder portable）运行时真正的 exe 是临时解压目录里的那份，
  // 要覆盖的是用户双击的那个文件，electron-builder 会把它放在 PORTABLE_EXECUTABLE_FILE。
  const target = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
  log.info(`更新目标可执行文件：${target}（execPath=${process.execPath}）`)
  launchReplacer(file, target)
  return { restarted: true, message: `已下载 v${info.latest}，启动器即将重启` }
}
