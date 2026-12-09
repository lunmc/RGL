import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import AdmZip from 'adm-zip'
import type { JavaInfo, JavaRuntimeManifest } from '../../shared/types'
import { launcherDataDir } from '../paths'
import { downloadFile } from './downloader'
import { fetchJson } from './http'
import { store } from '../store'
import { log } from '../log'

export function managedJavaDir(): string {
  const d = path.join(launcherDataDir(), 'java')
  fs.mkdirSync(d, { recursive: true })
  return d
}

const WIN = process.platform === 'win32'
const MAC = process.platform === 'darwin'
export const JAVA_BIN = WIN ? 'java.exe' : 'java'

function runCapture(cmd: string, args: string[], timeout = 15000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }, timeout)
    child.stdout?.on('data', (d) => (stdout += d.toString()))
    child.stderr?.on('data', (d) => (stderr += d.toString()))
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

/** 读取 java 可执行文件信息 */
export async function probeJava(javaPath: string): Promise<JavaInfo | null> {
  try {
    if (!fs.existsSync(javaPath)) return null
    const { stdout, stderr } = await runCapture(javaPath, [
      '-XshowSettings:properties',
      '-XshowSettings:locale',
      '-version'
    ])
    const text = `${stdout}\n${stderr}`
    const versionMatch = text.match(/version "([^"]+)"/)
    const version = versionMatch?.[1] ?? ''
    const major = parseMajor(version)
    if (!major) return null
    const archMatch = text.match(/os\.arch\s*=\s*(\S+)/)
    const vendorMatch = text.match(/java\.vendor\s*=\s*(.+)/)
    return {
      path: javaPath,
      version,
      major,
      arch: archMatch?.[1] ?? process.arch,
      vendor: (vendorMatch?.[1] ?? '').trim() || 'Unknown',
      managed: javaPath.startsWith(managedJavaDir())
    }
  } catch {
    return null
  }
}

export function parseMajor(version: string): number {
  if (version.startsWith('1.')) return parseInt(version.split('.')[1] ?? '0', 10) || 0
  return parseInt(version.split('.')[0] ?? '0', 10) || 0
}

function candidates(): string[] {
  const list: string[] = []
  if (process.env.JAVA_HOME) {
    list.push(path.join(process.env.JAVA_HOME, 'bin', JAVA_BIN))
  }
  if (WIN) {
    const roots = [
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Zulu',
      'C:\\Program Files\\BellSoft',
      'C:\\Program Files\\Amazon Corretto'
    ]
    for (const root of roots) {
      if (!fs.existsSync(root)) continue
      for (const dir of safeReaddir(root)) {
        list.push(path.join(root, dir, 'bin', JAVA_BIN))
      }
    }
  } else if (MAC) {
    for (const dir of safeReaddir('/Library/Java/JavaVirtualMachines')) {
      list.push(path.join('/Library/Java/JavaVirtualMachines', dir, 'Contents', 'Home', 'bin', JAVA_BIN))
    }
  } else {
    for (const dir of safeReaddir('/usr/lib/jvm')) {
      list.push(path.join('/usr/lib/jvm', dir, 'bin', JAVA_BIN))
    }
  }
  // 启动器管理的运行时
  for (const dir of safeReaddir(managedJavaDir())) {
    const base = path.join(managedJavaDir(), dir)
    list.push(path.join(base, 'bin', JAVA_BIN))
    // 解压后可能多一层目录
    for (const sub of safeReaddir(base)) {
      list.push(path.join(base, sub, 'bin', JAVA_BIN))
    }
  }
  list.push(JAVA_BIN)
  return [...new Set(list)]
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
}

/** 扫描系统内所有可用 Java */
export async function detectJavas(): Promise<JavaInfo[]> {
  const out = new Map<string, JavaInfo>()
  for (const c of candidates()) {
    const info = await probeJavaSameDir(c)
    if (info) out.set(info.path, info)
  }
  return [...out.values()].sort((a, b) => b.major - a.major)
}

async function probeJavaSameDir(p: string): Promise<JavaInfo | null> {
  if (p === JAVA_BIN) {
    // 依赖 PATH
    const info = await probeJava(JAVA_BIN)
    return info
  }
  return probeJava(p)
}

/** 选择最合适的 Java：优先用户指定，其次版本要求匹配 */
export async function pickJava(major?: number): Promise<JavaInfo | null> {
  const explicit = store.settings.javaPath
  if (explicit) {
    const info = await probeJava(explicit)
    if (info) return info
  }
  const all = await detectJavas()
  if (!all.length) return null
  if (major) {
    const sameMajor = all.filter((j) => j.major === major)
    if (sameMajor.length) return sameMajor[0]
    const newer = all.filter((j) => j.major >= major).sort((a, b) => a.major - b.major)
    if (newer.length) return newer[0]
  }
  return all.find((j) => j.major === 17) ?? all[0]
}

const ADOPTIUM_OS = WIN ? 'windows' : MAC ? 'mac' : 'linux'
const ADOPTIUM_ARCH = process.arch === 'arm64' ? 'aarch64' : process.arch === 'ia32' ? 'x86' : 'x64'

interface AdoptiumAsset {
  binary: {
    package: { link: string; name: string; size: number; checksum: string }
    image_type: string
  }
  version: { major: number; semver: string }
  release_name: string
}

/** 列出可下载的 Java 运行时（Adoptium Temurin JRE） */
export async function listRuntimes(majorRange: number[] = [8, 11, 16, 17, 21, 25]): Promise<JavaRuntimeManifest[]> {
  const out: JavaRuntimeManifest[] = []
  await Promise.all(
    majorRange.map(async (major) => {
      try {
        const data = await fetchJson<AdoptiumAsset[]>(
          `https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${ADOPTIUM_ARCH}&image_type=jre&os=${ADOPTIUM_OS}&vendor=eclipse`,
          { retries: 1 }
        )
        const asset = data[0]
        if (!asset) return
        out.push({
          major,
          released: asset.release_name,
          downloadUrl: asset.binary.package.link,
          size: asset.binary.package.size,
          name: `Temurin ${asset.version.semver} (JRE ${major})`
        })
      } catch (e) {
        log.warn('获取 Adoptium 版本失败', major, String(e))
      }
    })
  )
  return out.sort((a, b) => a.major - b.major)
}

/** 下载并安装指定大版本的 Java 运行时 */
export async function installRuntime(
  major: number,
  onProgress?: (p: number, msg: string) => void
): Promise<JavaInfo> {
  const list = await listRuntimes([major])
  const rt = list[0]
  if (!rt) throw new Error(`未找到 Java ${major} 的下载源`)
  const dir = path.join(managedJavaDir(), `temurin-${major}`)
  const archive = path.join(managedJavaDir(), path.basename(new URL(rt.downloadUrl).pathname))
  onProgress?.(0, `下载 ${rt.name}`)
  await downloadFile(rt.downloadUrl, archive, (r, t) => onProgress?.(t ? r / t : 0.5, `下载 ${rt.name}`))
  onProgress?.(0.8, '解压运行时')
  await fsp.rm(dir, { recursive: true, force: true })
  await fsp.mkdir(dir, { recursive: true })
  if (archive.endsWith('.zip')) {
    const zip = new AdmZip(archive)
    zip.extractAllTo(dir, true)
  } else {
    await runCapture('tar', ['-xzf', archive, '-C', dir], 120_000)
  }
  await fsp.rm(archive, { force: true })
  // 找到 bin/java
  const found = await findJavaBin(dir)
  if (!found) throw new Error('运行时解压后未找到 java 可执行文件')
  const info = await probeJava(found)
  if (!info) throw new Error('运行时无法执行')
  onProgress?.(1, '安装完成')
  return info
}

async function findJavaBin(dir: string): Promise<string | null> {
  const direct = path.join(dir, 'bin', JAVA_BIN)
  if (fs.existsSync(direct)) return direct
  for (const sub of safeReaddir(dir)) {
    const p = path.join(dir, sub, 'bin', JAVA_BIN)
    if (fs.existsSync(p)) return p
    if (MAC) {
      const mac = path.join(dir, sub, 'Contents', 'Home', 'bin', JAVA_BIN)
      if (fs.existsSync(mac)) return mac
    }
  }
  return null
}
