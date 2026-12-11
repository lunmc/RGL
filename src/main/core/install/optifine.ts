import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import AdmZip from 'adm-zip'
import { fetchJson } from '../http'
import { downloadFile } from '../downloader'
import { pickJava } from '../java'
import { gamePaths, launcherDataDirSafe, ensureDir } from '../../paths'
import { contentDirFor } from '../instance'
import { modsDirFor } from '../mods'
import type { ActiveDownload } from '../../../shared/types'
import { log } from '../../log'

/**
 * OptiFine 安装
 *
 * OptiFine 官方安装器是 Swing GUI，但它内部有静默入口：
 *   java -DQUIET=true -cp OptiFine_x.jar optifine.Installer
 * （jar 的 Main-Class 指向 GUI 的 InstallerFrame，必须显式指定安装类）
 *
 * 安装器通过 %APPDATA%\.minecraft（macOS 为 ~/Library/Application Support/minecraft）
 * 定位游戏目录，因此这里用临时目录 + 目录联接把 .minecraft 指到真实 gameDir，
 * 装完再清理链接。
 */

const BMCL = 'https://bmclapi2.bangbang93.com/optifine'

export interface OptifineBuild {
  type: string
  patch: string
  filename: string
  /** 预览版 */
  preview: boolean
}

export function optifineInstallerUrl(mc: string, type: string, patch: string): string {
  return `${BMCL}/${mc}/${type}/${patch}`
}

interface RawBuild {
  mcversion: string
  type: string
  patch: string
  filename: string
}

/** 自然序比较：HD_U_K3_pre10 排在 HD_U_K3_pre3 前面（按数字大小，新的在前） */
function naturalDesc(a: string, b: string): number {
  const ax = a.match(/\d+|\D+/g) ?? []
  const bx = b.match(/\d+|\D+/g) ?? []
  for (let i = 0; i < Math.max(ax.length, bx.length); i++) {
    const x = ax[i] ?? ''
    const y = bx[i] ?? ''
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(y) - Number(x)
    return x < y ? 1 : -1
  }
  return 0
}

/** 列出某个 MC 版本可用的 OptiFine 版本（来自 BMCLAPI 镜像，含预览版，新的在前） */
export async function listOptifineVersions(mc: string): Promise<OptifineBuild[]> {
  const list = await fetchJson<RawBuild[]>(`${BMCL}/${mc}`, { retries: 2 })
  return (list ?? [])
    .map((b) => ({
      type: b.type,
      patch: b.patch,
      filename: b.filename,
      preview: /preview|pre/i.test(b.patch) || /^preview_/i.test(b.filename)
    }))
    // 正式版在前（新版在前），预览版统一排在后面，避免 HD_U_G8_pre14 把正式版 G8 顶出列表
    .sort((a, b) => {
      if (a.preview !== b.preview) return a.preview ? 1 : -1
      return naturalDesc(a.type, b.type) || naturalDesc(a.patch, b.patch)
    })
}

async function removeLink(p: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(p)
    if (!st.isSymbolicLink() && !st.isDirectory()) return true
  } catch {
    return true // 不存在
  }
  try {
    if (process.platform === 'win32') {
      // 目录联接必须用 rmdir 删除，fs.rm 会把它当普通目录递归进去（Windows junction 的坑）
      await new Promise<void>((resolve) => {
        const c = spawn('cmd', ['/c', 'rmdir', p], { windowsHide: true })
        c.on('close', () => resolve())
        c.on('error', () => resolve())
      })
    } else {
      await fsp.unlink(p)
    }
  } catch {
    /* ignore */
  }
  try {
    await fsp.lstat(p)
    return false // 还在，别删临时目录，避免误删游戏目录
  } catch {
    return true
  }
}

/** 安装器读取的"游戏根目录"在不同平台位置不同 */
function gameRootInside(tempHome: string): string {
  if (process.platform === 'win32') return path.join(tempHome, '.minecraft')
  if (process.platform === 'darwin') return path.join(tempHome, 'Library', 'Application Support', 'minecraft')
  return path.join(tempHome, '.minecraft')
}

/** 把安装器 jar 下载/复用一份到缓存目录，返回本地路径 */
export async function ensureOptifineJar(
  mc: string,
  build: Pick<OptifineBuild, 'type' | 'patch' | 'filename'>,
  onProgress?: (p: { progress: number; message: string; speed?: number; active?: ActiveDownload[] }) => void
): Promise<string> {
  const report = onProgress ?? (() => undefined)
  const cacheDir = path.join(launcherDataDirSafe(), 'optifine')
  ensureDir(cacheDir)
  const jar = path.join(cacheDir, build.filename)
  if (!fs.existsSync(jar) || fs.statSync(jar).size < 100_000) {
    report({ progress: 0.05, message: `下载 ${build.filename}` })
    await downloadFile(optifineInstallerUrl(mc, build.type, build.patch), jar, (r, t) =>
      report({ progress: 0.05 + (t ? (r / t) * 0.35 : 0.2), message: '下载 OptiFine 安装器' })
    )
  }
  return jar
}

/** 看这个 OptiFine jar 自带哪些模组入口（决定能不能当模组塞进加载器） */
export function inspectOptifineJar(jar: string): { forgeMod: boolean; fabricMod: boolean; version?: string } {
  const zip = new AdmZip(jar)
  const names = new Set(zip.getEntries().map((e) => e.entryName))
  const manifest = names.has('META-INF/MANIFEST.MF') ? zip.readAsText('META-INF/MANIFEST.MF') : ''
  const forgeMod =
    names.has('META-INF/mods.toml') ||
    names.has('mcmod.info') ||
    /FMLCorePlugin|OptiFineForgeTweaker/i.test(manifest)
  const fabricMod =
    names.has('fabric.mod.json') || names.has('META-INF/fabric.mod.json')
  const m = /OptiFine[ _-]?(\d[\d.]*)[ _]?(HD_U_[A-Z0-9_]+)/i.exec(jar)
  return { forgeMod, fabricMod, version: m ? `${m[1]} ${m[2]}` : undefined }
}

/**
 * 把 OptiFine 当模组装进一个已经存在的加载器实例（mods 目录）
 * Forge 1.8.9~1.16.5 的 OptiFine jar 自带 mods.toml / TweakClass，直接放进去就能被加载
 */
export async function installOptifineMod(
  gameDir: string,
  targetVersionId: string,
  mc: string,
  build: Pick<OptifineBuild, 'type' | 'patch' | 'filename'>,
  opts: {
    /** 实例内容目录（隔离时是 versions/<id>，未隔离时是游戏根目录），默认按隔离实例算 */
    contentDir?: string
    onProgress?: (p: { progress: number; message: string; speed?: number; active?: ActiveDownload[] }) => void
  } = {}
): Promise<{ file: string; modsDir: string }> {
  const report = opts.onProgress ?? (() => undefined)
  const targetDir = path.join(gamePaths(gameDir).versions, targetVersionId)
  if (!fs.existsSync(path.join(targetDir, `${targetVersionId}.json`))) {
    throw new Error(`实例 ${targetVersionId} 不存在`)
  }
  // 官方口径：OptiFine 只到 1.16.5 还支持跟 Forge 一起加载，1.17 起必须单独跑
  const vm = /^1\.(\d+)(?:\.(\d+))?/.exec(mc)
  const minor = vm ? Number(vm[1]) : 99
  const patch = vm ? Number(vm[2] ?? 0) : 99
  if (!vm || minor < 8 || minor > 16 || (minor === 16 && patch > 5)) {
    throw new Error(`OptiFine 只在 1.8.9 ~ 1.16.5 能和 Forge 一起加载，${mc} 请用独立实例`)
  }
  const jar = await ensureOptifineJar(mc, build, report)
  report({ progress: 0.5, message: '检查 OptiFine 的模组入口' })
  const meta = inspectOptifineJar(jar)
  if (!meta.forgeMod) {
    throw new Error(
      `OptiFine_${build.type}_${build.patch} 没有 Forge 模组入口（缺 mods.toml），` +
        '这个版本只能作为独立版本启动。1.17 之后 OptiFine 官方不支持与 Forge 同时加载。'
    )
  }
  const modsDir = modsDirFor(opts.contentDir ?? contentDirFor(targetVersionId))
  ensureDir(modsDir)
  // 文件名去掉镜像的 preview_ 前缀，跟官方命名一致，方便玩家在 mods 里认出来
  const name = build.filename.replace(/^preview_/i, '')
  const dest = path.join(modsDir, name)
  report({ progress: 0.8, message: `复制到 ${path.basename(modsDir)}` })
  await fsp.copyFile(jar, dest)
  log.info('OptiFine 已作为模组装入实例', targetVersionId, dest)
  report({ progress: 1, message: `已放入 ${targetVersionId} 的 mods` })
  return { file: dest, modsDir }
}

export interface OptifineInstallOptions {
  javaMajor?: number
  onProgress?: (p: { progress: number; message: string; speed?: number; active?: ActiveDownload[] }) => void
}

/**
 * 执行 OptiFine 安装，返回生成的版本目录名
 * 前置：该 MC 版本的原版必须已安装（安装器要读 versions/<mc>/<mc>.jar 与 json）
 */
export async function installOptifine(
  gameDir: string,
  mc: string,
  build: Pick<OptifineBuild, 'type' | 'patch' | 'filename'>,
  opts: OptifineInstallOptions = {}
): Promise<{ versionId: string }> {
  const report = opts.onProgress ?? (() => undefined)
  const gp = gamePaths(gameDir)
  if (!fs.existsSync(path.join(gp.versions, mc, `${mc}.json`))) {
    throw new Error(`请先安装 ${mc} 原版再装 OptiFine`)
  }

  const cacheDir = path.join(launcherDataDirSafe(), 'optifine')
  ensureDir(cacheDir)
  const jar = path.join(cacheDir, build.filename)
  if (!fs.existsSync(jar) || fs.statSync(jar).size < 100_000) {
    report({ progress: 0.05, message: `下载 ${build.filename}` })
    await downloadFile(optifineInstallerUrl(mc, build.type, build.patch), jar, (r, t) =>
      report({ progress: 0.05 + (t ? (r / t) * 0.35 : 0.2), message: '下载 OptiFine 安装器' })
    )
  }

  const java = await pickJava(opts.javaMajor ?? 8)
  if (!java) throw new Error('未找到可用的 Java，无法运行 OptiFine 安装器')

  const before = new Set(fs.existsSync(gp.versions) ? fs.readdirSync(gp.versions) : [])

  // 临时 HOME + 目录联接，把安装器的 .minecraft 指到真实目录
  const tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'rgl-of-'))
  const linkTarget = gameRootInside(tempHome)
  await fsp.mkdir(path.dirname(linkTarget), { recursive: true })
  try {
    await fsp.symlink(gameDir, linkTarget, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (e) {
    if (await removeLink(linkTarget)) await fsp.rm(tempHome, { recursive: true, force: true }).catch(() => undefined)
    throw new Error(`无法创建临时目录链接：${String(e)}`)
  }

  report({ progress: 0.45, message: '执行 OptiFine 安装器（静默）' })
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (process.platform === 'win32') env.APPDATA = tempHome
  env.HOME = tempHome
  env.USERPROFILE = tempHome

  const args = ['-DQUIET=true', '-cp', jar, 'optifine.Installer']
  let output: { ok: boolean; text: string } = { ok: false, text: '' }
  try {
    output = await new Promise<{ ok: boolean; text: string }>((resolve) => {
      const child = spawn(java.path, args, { cwd: gameDir, env, windowsHide: true })
      let text = ''
      let step = 0
      const onData = (d: Buffer): void => {
        const s = d.toString()
        text += s
        for (const line of s.split(/\r?\n/)) {
          const t = line.trim()
          if (!t) continue
          step++
          // 安装器会刷几百行 "Same: xxx.class"，只挑有意义的行上报
          if (/^(Source|Dest|Update JSON|OptiFine Version|Minecraft Version|OptiFine Edition|Install|Patch)/i.test(t)) {
            report({ progress: Math.min(0.9, 0.45 + step * 0.005), message: t.slice(0, 90) })
          }
        }
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.on('error', (e) => resolve({ ok: false, text: String(e) }))
      child.on('close', (code) => resolve({ ok: code === 0, text }))
    })
  } finally {
    const linkGone = await removeLink(linkTarget)
    if (linkGone) {
      await fsp.rm(tempHome, { recursive: true, force: true }).catch(() => undefined)
    } else {
      log.warn('临时目录链接未能移除，已保留目录避免误删游戏文件', tempHome)
    }
  }

  const after = fs.existsSync(gp.versions) ? fs.readdirSync(gp.versions) : []
  const created = after.filter((id) => !before.has(id))
  const expected = `${mc}-OptiFine_${build.type}_${build.patch}`
  const versionId = created[0] ?? (after.includes(expected) ? expected : '')

  if (!versionId) {
    log.error('OptiFine 安装失败', output.text.slice(-800))
    throw new Error(`OptiFine 安装失败：${output.text.split('\n').filter(Boolean).slice(-3).join(' / ') || '安装器没有生成版本目录'}`)
  }
  report({ progress: 1, message: `OptiFine 安装完成：${versionId}` })
  log.info('OptiFine 安装完成', versionId)
  return { versionId }
}
