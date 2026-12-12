import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { Downloader, downloadConcurrency, downloadFile, fmtSpeed, sha1File } from './downloader'
import { ensureDir, gamePaths, launcherDataDirSafe } from '../paths'
import { installLoader } from './install'
import { cfFileUrls, getCfFilesByIds, getCfProject, type CfExactFile } from './curseforge'
import { createInstanceVersion, setIsolated, uniqueInstanceId } from './instance'
import { writeInstanceMeta } from './instance-meta'
import { flattenAfterInstall } from './flatten'
import type { LoaderType } from './install/loaders'
import type { ActiveDownload } from '../../shared/types'

/** 整合包安装进度：除了文字，还要带上聚合速度和「每条连接走的源」，下载面板展开才有的看 */
type ModpackProgress = (p: {
  progress: number
  message: string
  speed?: number
  active?: ActiveDownload[]
}) => void
import { log } from '../log'

interface MrpackIndex {
  formatVersion: number
  game: string
  versionId: string
  name: string
  summary?: string
  files: {
    path: string
    hashes: { sha1?: string; sha512?: string }
    env?: { client?: string; server?: string }
    downloads: string[]
    fileSize?: number
  }[]
  dependencies: Record<string, string>
}

export interface ModpackInstallResult {
  versionId: string
  instanceDir: string
  name: string
  /** 无法自动下载的条目（CurseForge 需要授权等） */
  skipped: string[]
}

export function safeInstanceName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 60) || 'modpack'
}

/** 从 mrpack 索引的 dependencies 推断加载器 */
function resolveLoader(deps: Record<string, string>): { loader: LoaderType; version: string } | null {
  if (deps['fabric-loader']) return { loader: 'fabric', version: deps['fabric-loader'] }
  if (deps['quilt-loader']) return { loader: 'quilt', version: deps['quilt-loader'] }
  if (deps['neoforge']) return { loader: 'neoforge', version: deps['neoforge'] }
  if (deps['forge']) return { loader: 'forge', version: deps['forge'] }
  return null
}

/**
 * 安装 Modrinth 整合包（.mrpack）
 * 结构：modrinth.index.json + overrides/ + client-overrides/
 */
export async function installMrpack(
  gameDir: string,
  archive: string,
  onProgress: ModpackProgress
): Promise<ModpackInstallResult> {
  const tmp = path.join(launcherDataDirSafe(), 'tmp', `mrpack-${Date.now()}`)
  ensureDir(tmp)
  // 不管装成功还是中途报错，解压出来的安装源都要删掉（下载的 .mrpack 原包保留在 tmp 里可复用）
  try {
  onProgress({ progress: 0.02, message: '解压整合包' })
  const zip = new AdmZip(archive)
  zip.extractAllTo(tmp, true)

  const indexFile = path.join(tmp, 'modrinth.index.json')
  if (!fs.existsSync(indexFile)) throw new Error('不是有效的 Modrinth 整合包（缺少 modrinth.index.json）')
  const index = JSON.parse(await fsp.readFile(indexFile, 'utf8')) as MrpackIndex

  const mcVersion = index.dependencies.minecraft
  if (!mcVersion) throw new Error('整合包未声明 Minecraft 版本')

  const name = index.name || path.basename(archive, path.extname(archive))

  // 1. 安装加载器
  const loader = resolveLoader(index.dependencies)
  let baseId = mcVersion
  if (loader) {
    onProgress({ progress: 0.05, message: `安装 ${loader.loader} ${loader.version}` })
    const r = await installLoader(gameDir, mcVersion, loader.loader, loader.version, (p) =>
      onProgress({ progress: 0.05 + p.progress * 0.4, message: p.message, speed: p.speed, active: p.active })
    )
    baseId = r.versionId
  }

  // 2. 建立实例版本：versions/<实例名>/ 里只放一个继承父版本的 json，
  //    模组、存档、配置全部写进这个文件夹，一个实例 = 一个完整文件夹
  const instanceId = uniqueInstanceId(gameDir, safeInstanceName(name))
  const instanceDir = createInstanceVersion(gameDir, instanceId, baseId)
  await setIsolated(instanceId, true)
  writeInstanceMeta(gameDir, {
    id: instanceId,
    name,
    mc: mcVersion,
    loader: loader?.loader,
    loaderVersion: loader?.version,
    kind: 'modrinth',
    sourceName: path.basename(archive),
    createdAt: Date.now()
  })

  // 3. 下载整合包文件
  const files = index.files.filter((f) => f.env?.client !== 'unsupported')
  onProgress({ progress: 0.45, message: `下载整合包内容 (${files.length} 个文件)` })
  const items = files
    .filter((f) => f.downloads?.length)
    .map((f) => {
      const dest = path.join(instanceDir, ...f.path.split('/'))
      if (!dest.startsWith(instanceDir)) throw new Error(`非法文件路径: ${f.path}`)
      return { url: f.downloads[0], dest, sha1: f.hashes?.sha1, size: f.fileSize }
    })

  const dl = new Downloader({
    concurrency: downloadConcurrency(),
    retryFailed: true,
    onProgress: (p) =>
      onProgress({
        progress: 0.45 + (p.done / Math.max(p.total, 1)) * 0.4,
        message: `下载 ${p.current}${fmtSpeed(p.speed) ? ' · ' + fmtSpeed(p.speed) : ''}`,
        speed: p.speed,
        active: p.active
      })
  })
  await dl.run(items)

  // 4. 覆盖文件
  onProgress({ progress: 0.88, message: '写入覆盖配置' })
  for (const dir of ['overrides', 'client-overrides']) {
    const src = path.join(tmp, dir)
    if (fs.existsSync(src)) await copyDir(src, instanceDir)
  }

  // 摊平成自包含实例：实例目录里同时有完整 json 与 jar，versions 里不再有第二个文件夹
  await flattenAfterInstall(gameDir, instanceId)
  onProgress({ progress: 1, message: '整合包安装完成' })
  return { versionId: instanceId, instanceDir, name, skipped: [] }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}

interface CurseManifest {
  minecraft: { version: string; modLoaders: { id: string; primary: boolean }[] }
  name: string
  version?: string
  author?: string
  files: { projectID: number; fileID: number; required: boolean }[]
  overrides?: string
}

/**
 * 安装 CurseForge 整合包（.zip）
 *
 * 官方 API 需要 Key，这里走社区镜像 api.cfwidget.com（无需 Key）把 manifest 里的
 * projectID / fileID 解析出文件名，再用 ForgeCDN 固定路径规则直链下载。
 * 个别文件在镜像上缺元数据时会被记为 skipped，界面会展示清单。
 */
export async function installCursePack(
  gameDir: string,
  archive: string,
  curseApiKey: string,
  onProgress: ModpackProgress
): Promise<ModpackInstallResult> {
  const tmp = path.join(launcherDataDirSafe(), 'tmp', `cf-${Date.now()}`)
  ensureDir(tmp)
  // 同上：装完或报错都清掉解压出来的安装源，.zip 原包保留
  try {
  onProgress({ progress: 0.02, message: '解压整合包' })
  new AdmZip(archive).extractAllTo(tmp, true)
  const manifestFile = path.join(tmp, 'manifest.json')
  if (!fs.existsSync(manifestFile)) throw new Error('不是有效的 CurseForge 整合包（缺少 manifest.json）')
  const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8')) as CurseManifest
  const mcVersion = manifest.minecraft.version
  const primary = manifest.minecraft.modLoaders.find((m) => m.primary) ?? manifest.minecraft.modLoaders[0]

  let baseId = mcVersion
  let primaryLoader: { loader: LoaderType; version: string } | null = null
  if (primary) {
    const id = primary.id // forge-47.2.0 / fabric-0.15.0 / neoforge-21.1.0
    const dash = id.indexOf('-')
    const kind = dash > 0 ? id.slice(0, dash) : id
    const ver = dash > 0 ? id.slice(dash + 1) : ''
    const loader =
      kind === 'forge' ? 'forge' : kind === 'fabric' ? 'fabric' : kind === 'quilt' ? 'quilt' : kind === 'neoforge' ? 'neoforge' : null
    if (loader && ver) {
      primaryLoader = { loader: loader as LoaderType, version: ver }
      onProgress({ progress: 0.05, message: `安装 ${loader} ${ver}` })
      const r = await installLoader(gameDir, mcVersion, loader as LoaderType, ver, (p) =>
        onProgress({ progress: 0.05 + p.progress * 0.4, message: p.message, speed: p.speed, active: p.active })
      )
      baseId = r.versionId
    }
  }

  // 实例版本：versions/<实例名>/，模组与配置直接写进这个完整文件夹
  const instanceId = uniqueInstanceId(gameDir, safeInstanceName(manifest.name))
  const instanceDir = createInstanceVersion(gameDir, instanceId, baseId)
  await setIsolated(instanceId, true)
  writeInstanceMeta(gameDir, {
    id: instanceId,
    name: manifest.name,
    mc: mcVersion,
    loader: primaryLoader?.loader,
    loaderVersion: primaryLoader?.version,
    kind: 'curseforge',
    sourceName: path.basename(archive),
    createdAt: Date.now()
  })

  /* 1. 优先按 fileID 批量解析精确文件；失败时再退回 cfwidget 项目列表 */
  const files = manifest.files ?? []
  const skipped: string[] = []
  const plan: { urls: string[]; dest: string; size?: number; sha1?: string }[] = []
  const projectCache = new Map<number, Awaited<ReturnType<typeof getCfProject>>>()
  const modsDir = path.join(instanceDir, 'mods')
  ensureDir(modsDir)

  let exactFiles = new Map<number, CfExactFile>()
  if (files.length) {
    onProgress({ progress: 0.45, message: `批量解析 ${files.length} 个文件` })
    try {
      exactFiles = await getCfFilesByIds(files.map((f) => f.fileID), curseApiKey)
    } catch (e) {
      log.warn('CurseForge 批量文件查询失败，退回逐项目解析', String(e))
    }
  }

  let resolved = 0
  let fileCursor = 0
  const resolveWorker = async (): Promise<void> => {
    while (fileCursor < files.length) {
      const f = files[fileCursor++]
      try {
        const exact = exactFiles.get(f.fileID)
        if (exact && exact.modId === f.projectID && exact.name) {
          const dest = path.join(modsDir, path.basename(exact.name))
          plan.push({ urls: cfFileUrls(exact.id, exact.name), dest, size: exact.size, sha1: exact.sha1 })
          resolved++
          onProgress({
            progress: 0.45 + (resolved / Math.max(files.length, 1)) * 0.08,
            message: `解析文件 ${resolved}/${files.length}`
          })
          continue
        }
        let project = projectCache.get(f.projectID)
        if (!project) {
          // 同一项目的并发请求会各发一次，但 cfwidget 很快，换来整体解析提速
          project = await getCfProject({ id: f.projectID, kind: 'mc-mods' })
          projectCache.set(f.projectID, project)
        }
        const file = project.files.find((x) => x.id === f.fileID)
        if (!file) {
          skipped.push(`${project.title} (file ${f.fileID})`)
        } else {
          const dest = path.join(modsDir, path.basename(file.name || `${f.fileID}.jar`))
          plan.push({ urls: cfFileUrls(file.id, path.basename(dest)), dest, size: file.size })
        }
      } catch (e) {
        log.warn('解析 CurseForge 文件失败', f.projectID, f.fileID, String(e))
        skipped.push(`${f.projectID}/${f.fileID}`)
      }
      resolved++
      onProgress({
        progress: 0.45 + (resolved / Math.max(files.length, 1)) * 0.08,
        message: `解析文件 ${resolved}/${files.length}`
      })
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, Math.max(files.length, 1)) }, resolveWorker))

  /* 2. 并发下载（单个失败不影响整体，记入 skipped） */
  if (plan.length) {
    onProgress({ progress: 0.54, message: `下载模组 ${plan.length} 个` })
    let done = 0
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < plan.length) {
        const item = plan[cursor++]
        try {
          let valid = false
          if (fs.existsSync(item.dest)) {
            const sizeOk = !item.size || fs.statSync(item.dest).size === item.size
            valid = sizeOk && (!item.sha1 || (await sha1File(item.dest)) === item.sha1)
          }
          if (!valid) await downloadFile(item.urls, item.dest, undefined, item.size, false, item.sha1)
        } catch (e) {
          log.warn('CurseForge 文件下载失败', item.urls.join(' → '), String(e))
          skipped.push(path.basename(item.dest))
        }
        done++
        onProgress({
          progress: 0.54 + (done / plan.length) * 0.32,
          message: `下载 ${done}/${plan.length} · ${path.basename(item.dest)}`
        })
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, plan.length) }, worker))
  }

  /* 3. 覆盖文件（整合包自带的 config / 脚本 / 少量 jar） */
  onProgress({ progress: 0.88, message: '写入覆盖配置' })
  const overridesDir = path.join(tmp, manifest.overrides ?? 'overrides')
  if (fs.existsSync(overridesDir)) await copyDir(overridesDir, instanceDir)
  await flattenAfterInstall(gameDir, instanceId)
  onProgress({ progress: 1, message: skipped.length ? `安装完成（${skipped.length} 个文件未能下载）` : '整合包安装完成' })
  return { versionId: instanceId, instanceDir, name: manifest.name, skipped }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 统一入口：根据压缩包内容自动识别格式 */
export async function installModpack(
  gameDir: string,
  archive: string,
  curseApiKey: string,
  onProgress: ModpackProgress
): Promise<ModpackInstallResult> {
  let zip: AdmZip
  try {
    zip = new AdmZip(archive)
    // 坏档通常在读目录时才炸（ADM-ZIP: Invalid CEN header），这里翻译成人话
    zip.getEntries()
  } catch (e) {
    log.warn('整合包压缩包损坏', archive, String(e))
    throw new Error(`整合包文件已损坏或不完整（${path.basename(archive)}），请重新下载后再试`)
  }
  if (zip.getEntry('modrinth.index.json')) return installMrpack(gameDir, archive, onProgress)
  if (zip.getEntry('manifest.json')) return installCursePack(gameDir, archive, curseApiKey, onProgress)
  throw new Error('无法识别的整合包格式（仅支持 Modrinth .mrpack 与 CurseForge .zip）')
}

async function copyDir(src: string, dest: string): Promise<void> {
  await fsp.mkdir(dest, { recursive: true })
  for (const ent of await fsp.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name)
    const d = path.join(dest, ent.name)
    if (ent.isDirectory()) await copyDir(s, d)
    else if (ent.isFile()) {
      await fsp.mkdir(path.dirname(d), { recursive: true })
      await fsp.copyFile(s, d)
    }
  }
}


