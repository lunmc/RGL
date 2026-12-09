import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  defaultGameDir,
  launcherDataDir,
  legacyDefaultGameDir,
  legacyLauncherDataDir,
  portableRoot
} from './paths'
import { log } from './log'

/**
 * 便携化：配置目录从 `%AppData%\rgl-launcher` 移到启动器同级的 `rgl-launcher`。
 * 必须在 app ready 之前调用，否则 Chromium 已经在旧目录建好缓存了。
 */
export function setupPortableUserData(): void {
  const target = path.join(portableRoot(), 'rgl-launcher')
  try {
    fs.mkdirSync(target, { recursive: true })
    app.setPath('userData', target)
    app.setPath('sessionData', target)
    log.info('配置目录', target)
  } catch (e) {
    log.warn('切换便携配置目录失败，继续使用默认目录', e)
  }
}

function copyTree(src: string, dest: string, skip: Set<string>): void {
  fs.mkdirSync(dest, { recursive: true })
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(ent.name)) continue
    const from = path.join(src, ent.name)
    const to = path.join(dest, ent.name)
    if (ent.isDirectory()) copyTree(from, to, skip)
    else if (ent.isFile()) {
      if (fs.existsSync(to)) continue
      fs.copyFileSync(from, to)
    }
  }
}

/**
 * 「旧目录已导入」标记，放在 rgl-launcher 下（配置文件的上一层）。
 *
 * 之前是拿「新位置有没有 launcher.json」当判断依据，结果用户把 launcher.json 删掉后，
 * 下次启动又被当成首次启动，从 %AppData% 把账号原样搬回来。改成落一个独立标记：
 * 只要标记在，就再也不会回头导入旧目录。
 */
const LEGACY_IMPORTED_MARKER = '.legacy-imported'

function importedMarker(): string {
  return path.join(path.dirname(launcherDataDir()), LEGACY_IMPORTED_MARKER)
}

function markLegacyImported(): void {
  try {
    fs.writeFileSync(importedMarker(), new Date().toISOString(), 'utf8')
  } catch (e) {
    log.warn('写入迁移标记失败', String(e))
  }
}

/** 把旧位置（%AppData%）的启动器配置、账号、缓存搬迁到启动器目录，只搬一次 */
export function migrateLegacyLauncherData(): void {
  const target = launcherDataDir()
  if (fs.existsSync(importedMarker())) return
  // 新位置已经有配置（老版本升级上来的），补个标记就走，避免以后误判成首次启动
  if (fs.existsSync(path.join(target, 'launcher.json'))) {
    markLegacyImported()
    return
  }
  const legacy = legacyLauncherDataDir()
  if (!fs.existsSync(path.join(legacy, 'launcher.json'))) return
  try {
    // 日志、临时文件、老的原生库不搬（能重新生成，搬了纯浪费时间）
    copyTree(legacy, target, new Set(['logs', 'tmp', 'natives']))
    markLegacyImported()
    log.info('已把旧配置从', legacy, '迁移到', target, '（以后不再重复导入）')
  } catch (e) {
    log.warn('迁移旧配置失败', String(e))
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

function dirLooksUsed(dir: string): boolean {
  try {
    return fs.existsSync(dir) && fs.readdirSync(dir).length > 0
  } catch {
    return false
  }
}

/** Windows 上用 robocopy 多线程搬；其它平台退回递归复制 */
function copyGameDir(from: string, to: string): boolean {
  fs.mkdirSync(to, { recursive: true })
  if (process.platform === 'win32') {
    const r = spawnSync('robocopy', [from, to, '/E', '/MT:16', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1'], {
      windowsHide: true
    })
    const code = r.status ?? 1
    log.info('robocopy 游戏目录', String(code))
    return code >= 0 && code < 8
  }
  try {
    fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: false })
    return true
  } catch (e) {
    log.warn('复制游戏目录失败', String(e))
    return false
  }
}

/**
 * 默认游戏目录切到启动器同级 `.minecraft`。
 * 只有「配置里还是旧默认路径」时才动，用户手动改过的路径一律保留。
 * 旧目录里已有内容时先整份复制过去（旧目录保留，当作备份），再切到新路径。
 */
export function migrateGameDirIfNeeded(gameDir: string): { changed: boolean; gameDir: string } {
  const legacy = legacyDefaultGameDir()
  const target = defaultGameDir()
  if (!samePath(gameDir, legacy)) return { changed: false, gameDir }
  if (samePath(target, legacy)) return { changed: false, gameDir }
  if (dirLooksUsed(legacy) && !dirLooksUsed(target)) {
    log.info('把旧游戏目录复制到启动器同级：', legacy, '->', target)
    copyGameDir(legacy, target)
  } else if (dirLooksUsed(target)) {
    log.info('启动器同级已有 .minecraft，直接切过去', target)
  }
  return { changed: true, gameDir: target }
}
