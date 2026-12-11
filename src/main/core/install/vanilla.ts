import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { API, fetchJson, mirrorUrl } from '../http'
import { Downloader, DownloadItem, downloadConcurrency } from '../downloader'
import type { ActiveDownload } from '../../../shared/types'
import { ensureDir, gamePaths } from '../../paths'
import {
  Artifact,
  Library,
  OS_NAME,
  VersionJson,
  libraryPath,
  mergeVersionJson,
  osArch,
  ruleAllows
} from '../version-json'
import { log } from '../../log'

export interface VersionManifestEntry {
  id: string
  type: string
  url: string
  time: string
  releaseTime: string
  sha1?: string
}

export interface VersionManifest {
  latest: { release: string; snapshot: string }
  versions: VersionManifestEntry[]
}

export async function getVersionManifest(): Promise<VersionManifest> {
  return fetchJson<VersionManifest>(API.versionManifest)
}

export async function fetchVersionJsonByUrl(url: string): Promise<VersionJson> {
  return fetchJson<VersionJson>(url)
}

export function versionDir(gameDir: string, id: string): string {
  return path.join(gamePaths(gameDir).versions, id)
}

export function versionJsonPath(gameDir: string, id: string): string {
  return path.join(versionDir(gameDir, id), `${id}.json`)
}

export function versionJarPath(gameDir: string, id: string): string {
  return path.join(versionDir(gameDir, id), `${id}.jar`)
}

/** 读取已安装版本的 JSON（含 inheritsFrom 合并） */
export function loadInstalledVersionJson(gameDir: string, id: string, depth = 0): VersionJson {
  const file = versionJsonPath(gameDir, id)
  const json = JSON.parse(fs.readFileSync(file, 'utf8')) as VersionJson
  if (!json.id) json.id = id
  if (json.inheritsFrom && depth < 4) {
    try {
      const parent = loadInstalledVersionJson(gameDir, json.inheritsFrom, depth + 1)
      const merged = mergeVersionJson(json, parent)
      merged.__jar = findJarInChain(gameDir, id, parent)
      return merged
    } catch (e) {
      log.warn('父版本缺失', json.inheritsFrom, String(e))
    }
  }
  return json
}

function findJarInChain(gameDir: string, id: string, parent: VersionJson): string {
  // 自身目录优先找 jar，找不到则用父版本 jar
  const own = versionJarPath(gameDir, id)
  if (fs.existsSync(own)) return own
  const parentId = parent.id
  if (parentId) {
    const pj = versionJarPath(gameDir, parentId)
    if (fs.existsSync(pj)) return pj
  }
  return own
}

export interface InstallPlan {
  versionJson: VersionJson
  items: DownloadItem[]
  natives: { jar: string; exclude: string[]; targetDirName: string }[]
  jarPath: string
}

/**
 * 生成原版安装计划（客户端 jar / 库 / 资源索引 / 资源对象 / 日志配置）
 */
export async function planVanillaInstall(
  gameDir: string,
  entry: VersionManifestEntry,
  versionJson: VersionJson,
  onStage?: (msg: string) => void
): Promise<InstallPlan> {
  const gp = gamePaths(gameDir)
  ensureDir(gp.versions, gp.libraries, gp.assets, gp.indexes, gp.objects)
  const dir = versionDir(gameDir, entry.id)
  ensureDir(dir)

  const items: DownloadItem[] = []
  const natives: InstallPlan['natives'] = []

  // 1. 版本 JSON 落盘
  const jsonPath = versionJsonPath(gameDir, entry.id)
  await fsp.writeFile(jsonPath, JSON.stringify(versionJson, null, 2), 'utf8')

  // 2. 客户端 jar
  const jarPath = versionJarPath(gameDir, entry.id)
  if (versionJson.downloads?.client) {
    items.push({
      url: versionJson.downloads.client.url,
      dest: jarPath,
      sha1: versionJson.downloads.client.sha1,
      size: versionJson.downloads.client.size
    })
  }

  // 3. 库文件
  onStage?.('解析依赖库')
  for (const lib of versionJson.libraries ?? []) {
    if (!ruleAllows(lib.rules)) continue
    const artifact = pickArtifact(lib)
    if (artifact) {
      items.push(artifactToItem(artifact, gp.libraries, lib.name))
    }
    // natives 分类器
    if (lib.natives) {
      const classifierKey = lib.natives[OS_NAME]
      if (classifierKey) {
        const key = classifierKey.replace('${arch}', process.arch === 'ia32' ? '32' : '64')
        const nativeArtifact = lib.downloads?.classifiers?.[key]
        if (nativeArtifact) {
          const item = artifactToItem(nativeArtifact, gp.libraries, lib.name)
          items.push(item)
          natives.push({
            jar: item.dest,
            exclude: lib.extract?.exclude ?? ['META-INF/'],
            targetDirName: `${entry.id}-natives`
          })
        }
      }
    }
  }

  // 4. 资源索引
  if (versionJson.assetIndex) {
    const ai = versionJson.assetIndex
    const indexPath = path.join(gp.indexes, `${ai.id}.json`)
    items.push({
      url: ai.url,
      dest: indexPath,
      sha1: ai.sha1,
      size: ai.size
    })
  }

  // 5. 日志配置（log4j）
  if (versionJson.logging?.client?.file) {
    const f = versionJson.logging.client.file
    const id = f.path ?? path.posix.basename(new URL(f.url).pathname)
    items.push({
      url: f.url,
      dest: path.join(gp.assets, 'log_configs', id),
      sha1: f.sha1,
      size: f.size
    })
  }

  return { versionJson, items, natives, jarPath }
}

/** 解析 assets 索引，返回对象文件下载列表 */
export async function planAssets(gameDir: string, assetIndexId: string): Promise<DownloadItem[]> {
  const gp = gamePaths(gameDir)
  const indexPath = path.join(gp.indexes, `${assetIndexId}.json`)
  if (!fs.existsSync(indexPath)) return []
  const index = JSON.parse(await fsp.readFile(indexPath, 'utf8')) as {
    objects: Record<string, { hash: string; size: number }>
    map_to_resources?: boolean
    virtual?: boolean
  }
  // 统一用官方地址，交给 mirrorUrl() 转镜像；镜像挂了 Downloader 会自动回退官方源
  const base = 'https://resources.download.minecraft.net'
  const items: DownloadItem[] = []
  for (const [name, obj] of Object.entries(index.objects)) {
    const hash = obj.hash
    const sub = hash.slice(0, 2)
    items.push({
      url: `${base}/${sub}/${hash}`,
      dest: path.join(gp.objects, sub, hash),
      sha1: hash,
      size: obj.size,
      // 界面上显示资源对象名（minecraft/sounds/...），而不是 40 位哈希，方便看懂在下一堆什么
      label: name,
      // 资源文件缺一两张不至于玩不了，不该因为它整包失败
      optional: true
    })
  }
  return items
}

/** 旧版本（1.6 及以前）需要把资源对象映射成 resources/ 目录结构 */
export async function materializeLegacyAssets(gameDir: string, assetIndexId: string): Promise<void> {
  const gp = gamePaths(gameDir)
  const indexPath = path.join(gp.indexes, `${assetIndexId}.json`)
  if (!fs.existsSync(indexPath)) return
  const index = JSON.parse(await fsp.readFile(indexPath, 'utf8')) as {
    objects: Record<string, { hash: string; size: number }>
    map_to_resources?: boolean
    virtual?: boolean
  }
  const targetRoot = index.map_to_resources
    ? path.join(gp.root, 'resources')
    : path.join(gp.assets, 'virtual', 'legacy')
  if (!index.virtual && !index.map_to_resources) return
  for (const [name, obj] of Object.entries(index.objects)) {
    const src = path.join(gp.objects, obj.hash.slice(0, 2), obj.hash)
    const dest = path.join(targetRoot, name)
    if (fs.existsSync(src) && !fs.existsSync(dest)) {
      await fsp.mkdir(path.dirname(dest), { recursive: true })
      await fsp.copyFile(src, dest)
    }
  }
}

/** 下载缺失的库文件（加载器 profile 的库不在安装阶段下载，启动前补齐） */
export async function ensureLibraries(
  gameDir: string,
  json: VersionJson,
  onProgress?: (
    done: number,
    total: number,
    extra?: { done?: number; total?: number; speed?: number; active?: ActiveDownload[]; current?: string }
  ) => void
): Promise<number> {
  const gp = gamePaths(gameDir)
  const items: DownloadItem[] = []
  for (const lib of json.libraries ?? []) {
    if (!ruleAllows(lib.rules)) continue
    const rel = lib.downloads?.artifact?.path ?? (lib.name ? libraryPath(lib.name) : undefined)
    if (!rel) continue
    const dest = path.join(gp.libraries, rel)
    if (fs.existsSync(dest)) continue
    const url =
      lib.downloads?.artifact?.url ??
      `${(lib.url ?? 'https://libraries.minecraft.net/').replace(/\/?$/, '/')}${rel}`
    items.push({
      url,
      dest,
      sha1: lib.downloads?.artifact?.sha1,
      size: lib.downloads?.artifact?.size,
      label: rel.split('/').slice(-1)[0]
    })
  }
  if (!items.length) return 0
  const dl = new Downloader({
    concurrency: downloadConcurrency(),
    retryFailed: true,
    onProgress: (p) =>
      onProgress?.(p.done, p.total, {
        done: p.done,
        total: p.total,
        speed: p.speed,
        active: p.active,
        current: p.current
      })
  })
  await dl.run(items)
  return items.length
}

function pickArtifact(lib: Library): Artifact | null {
  if (lib.downloads?.artifact) return lib.downloads.artifact
  // 声明了 downloads 但没有 artifact：说明只有 natives 分类器，跳过主文件
  if (lib.downloads) return null
  if (lib.name && lib.url) {
    // 部分加载器库只给出 maven base url
    return { url: `${lib.url.replace(/\/?$/, '/')}${libraryPath(lib.name)}`, path: libraryPath(lib.name) }
  }
  if (lib.name) {
    return {
      url: `https://libraries.minecraft.net/${libraryPath(lib.name)}`,
      path: libraryPath(lib.name)
    }
  }
  return null
}

function artifactToItem(artifact: Artifact, librariesRoot: string, name: string): DownloadItem {
  const rel = artifact.path ?? libraryPath(name)
  return {
    url: artifact.url,
    dest: path.join(librariesRoot, rel),
    sha1: artifact.sha1,
    size: artifact.size
  }
}

/** 解压 natives（跳过 META-INF 与 exclude 规则） */
export async function extractNatives(plan: InstallPlan, gameDir: string, nativesDir: string): Promise<void> {
  await fsp.mkdir(nativesDir, { recursive: true })
  for (const n of plan.natives) {
    if (!fs.existsSync(n.jar)) continue
    try {
      const zip = new AdmZip(n.jar)
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue
        const name = entry.entryName
        if (n.exclude.some((ex) => name.startsWith(ex))) continue
        if (name.includes('/') || name.includes('\\')) continue
        if (name.endsWith('.git') || name.endsWith('.sha1')) continue
        await fsp.writeFile(path.join(nativesDir, name), entry.getData())
      }
    } catch (e) {
      log.warn('解压 natives 失败', n.jar, String(e))
    }
  }
}

export function archTag(): string {
  return `${OS_NAME}-${osArch()}`
}

export function ensureMirrorOk(url: string): string {
  return mirrorUrl(url)
}
