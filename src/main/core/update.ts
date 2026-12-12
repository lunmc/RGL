import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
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
const RELEASES_API = `https://gitee.com/api/v5/repos/${GITEE_REPO}/releases?page=1&per_page=30&direction=desc`
export const RELEASES_PAGE = `https://gitee.com/${GITEE_REPO}/releases`

/** 检查更新用的地址；RGL_UPDATE_FEED 只给本地联调（起个 http 服务冒充发行版列表）用 */
function releasesApi(): string {
  return process.env.RGL_UPDATE_FEED || RELEASES_API
}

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

/** 便携单文件版（electron-builder portable）启动时会把真实 exe 解压到临时目录并设这两个变量 */
export function isPortableMode(): boolean {
  return Boolean(process.env.PORTABLE_EXECUTABLE_FILE)
}

/**
 * 从发行版资产里挑要下载的那个 exe。
 * 安装版要 Setup（跑安装包），便携版要 Portable（直接覆盖 exe）；
 * 老发行版只有一个 RGL-x64.exe 时按当前模式兜底用它。
 */
function pickDownload(assets: ReleaseAsset[], portable: boolean): string | undefined {
  const exes = assets.filter((a) => /\.exe$/i.test(a.name))
  const want = portable ? /portable/i : /setup/i
  const other = portable ? /setup/i : /portable/i
  const exact = exes.find((a) => want.test(a.name))
  if (exact) return exact.url
  const plain = exes.find((a) => !other.test(a.name))
  return (plain ?? exes[0])?.url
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

/**
 * 从发行版列表里挑「版本号最大」的一条。
 * 不能只看最新发布的那条：补发旧版本、按顺序发的多个版本都会让中间版本排在前面，
 * 只认版本号才能保证任何旧版本都能一次跳到最新。
 */
function pickLatestRelease(list: GiteeRelease[]): GiteeRelease | null {
  const tagged = list.filter((r) => /\d/.test(String(r.tag_name ?? '')))
  const withExe = tagged.filter((r) => (r.assets ?? []).some((a) => /\.exe$/i.test(a.name ?? '')))
  const pool = withExe.length ? withExe : tagged
  let best: GiteeRelease | null = null
  for (const r of pool) {
    if (!best || compareVersion(String(r.tag_name), String(best.tag_name)) > 0) best = r
  }
  return best
}

async function runCheck(force: boolean): Promise<UpdateInfo> {
  const state = readState()
  const current = app.getVersion()
  if (!force && state.day === today() && state.info) {
    // 缓存里的 hasUpdate 可能已经过时（版本刚被覆盖升级），按当前版本重算。
    // 本地版本已经追上缓存里的「最新」时，说明今天后面又发过更新的版本，重新请求一次，
    // 这样刚更新完就能立刻知道有没有更新的版本，而不是等到第二天。
    const cachedLatest = state.info.latest
    if (compareVersion(current, cachedLatest) <= 0) {
      return { ...state.info, current, hasUpdate: compareVersion(cachedLatest, current) > 0, fromCache: true }
    }
    log.info(`更新缓存落后于当前版本（缓存 ${cachedLatest} / 本地 ${current}），重新检查`)
  }

  let rel: GiteeRelease | null = null
  let fetchError: unknown = null
  try {
    // 仓库还没发过版时 /releases/latest 会 404，直接用列表接口取最新一条更稳
    const list = await fetchJson<GiteeRelease[]>(releasesApi(), {
      headers: { Accept: 'application/json' },
      retries: 1
    })
    const arr = Array.isArray(list) ? list : []
    rel = pickLatestRelease(arr)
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
    downloadUrl: pickDownload(assets, isPortableMode())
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
 * 下载好的新版本 exe 本身就是更新助手：以 --apply-update 启动它，
 * 它用独立 user-data-dir 跑一个无窗口实例，等旧进程退出后立刻覆盖，再拉起新版本。
 * 这样就无需批处理、无需 ping 等待，覆盖在几百毫秒内完成。
 */
function launchReplacer(src: string, target: string): void {
  const profile = path.join(updateDir(), 'helper-profile')
  spawn(src, ['--apply-update', target, `--user-data-dir=${profile}`], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  }).unref()
  log.info(`已启动更新助手：${src} → ${target}`)
}

/**
 * 更新助手主体：轮询把下载好的 exe 覆盖到目标路径（每 150ms 一次），成功后拉起目标并退出。
 * 覆盖沿用原文件名，所以用户改过名的启动器不会变名字。
 */
export async function applyUpdateFile(target: string, src: string): Promise<void> {
  const logFile = path.join(updateDir(), 'apply-update.log')
  const say = (m: string): void => {
    try {
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${m}\r\n`)
    } catch {
      /* 日志写不了也不影响更新 */
    }
  }
  say(`helper start → ${target}`)
  const launchTarget = (): void => {
    try {
      spawn(target, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } catch (e) {
      say(`launch failed: ${String(e)}`)
    }
  }
  /**
   * 覆盖目标 exe。直接 copyFileSync 在旧进程还没完全退出时会 EBUSY，
   * 所以顺手加一条「改名让位」的路子：先把旧文件改成 xxx.rgl-old（改名通常还能成功），
   * 再把新文件写进去；启动时会清掉 .rgl-old。两条都失败就等下一轮。
   */
  const tryReplace = (): boolean => {
    try {
      fs.copyFileSync(src, target)
      return true
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw e
    }
    try {
      const old = `${target}.rgl-old`
      try {
        fs.rmSync(old, { force: true })
      } catch {
        /* 上一轮的被占用，忽略 */
      }
      if (fs.existsSync(target)) fs.renameSync(target, old)
      fs.copyFileSync(src, target)
      say('replaced via rename')
      return true
    } catch {
      return false
    }
  }
  /**
   * 老版本被「关闭启动器」确认弹窗或最小化到托盘拦住时，进程会一直活着，文件永远 EBUSY。
   * 等 10 秒还覆盖不上，就把仍在运行同一个 exe 的旧进程强杀（按可执行文件路径精确匹配，
   * 不会误伤同名但不同路径的进程，也不会杀助手自己）。
   */
  const killHolders = (): void => {
    const safe = target.replace(/'/g, "''")
    const ps =
      `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -ieq '${safe}' -and $_.ProcessId -ne ${process.pid} } | ` +
      `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }, (e) => {
      if (e) say(`kill failed: ${e.message}`)
      else say('killed holders')
    })
  }
  for (let i = 0; i < 800; i++) {
    if (i === 40 || i === 120) killHolders()
    try {
      if (tryReplace()) {
        say(`replaced after ${i} tries`)
        launchTarget()
        setTimeout(() => app.exit(0), 300)
        return
      }
      if (i % 20 === 0) say(`retry ${i}: 目标文件被占用`)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? String(e)
      if (i % 20 === 0) say(`retry ${i}: ${code}`)
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  say('replace-failed')
  launchTarget()
  setTimeout(() => app.exit(0), 300)
}

/**
 * 清掉上一轮更新留下的东西：下载的 exe、助手用的临时配置目录。
 * 在启动时调用，此时不会有用到一半的下载。
 */
export function cleanupUpdateLeftovers(): void {
  const dir = updateDir()
  let names: string[] = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (name === 'apply-update.log') continue
    const p = path.join(dir, name)
    try {
      if (name === 'helper-profile' || name === 'rgl-launcher' || name === 'logs') {
        fs.rmSync(p, { recursive: true, force: true })
      } else if (/\.exe$/i.test(name) || /\.tmp$/i.test(name) || /\.cmd$/i.test(name) || /\.ps1$/i.test(name)) {
        fs.rmSync(p, { force: true })
      }
    } catch {
      /* 被占用就下次再清 */
    }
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

  if (!isPortableMode()) {
    // 安装版：下载的是 Setup，交给它自己覆盖整个安装目录。
    // 用 cmd 等几秒（主进程这时正在退出，文件还被锁着），再静默安装（/S），装完自动拉起新版本。
    const script = path.join(updateDir(), 'install-update.cmd')
    const name = path.basename(file)
    fs.writeFileSync(script, `@echo off\r\ntimeout /t 4 /nobreak >nul\r\nstart "" "%~dp0${name}" /S\r\n`, 'utf8')
    spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true, cwd: updateDir() }).unref()
    log.info(`已启动安装程序：${file}`)
    return { restarted: true, message: `已下载 v${info.latest}，正在安装并重启` }
  }

  // 便携版（electron-builder portable）运行时真正的 exe 是临时解压目录里的那份，
  // 要覆盖的是用户双击的那个文件，electron-builder 会把它放在 PORTABLE_EXECUTABLE_FILE。
  const target = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
  log.info(`更新目标可执行文件：${target}（execPath=${process.execPath}）`)
  launchReplacer(file, target)
  return { restarted: true, message: `已下载 v${info.latest}，启动器即将重启` }
}
