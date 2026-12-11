import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Artifact, Library, VersionJson } from '../version-json'
import { Downloader, downloadConcurrency, downloadFile } from '../downloader'
import { fetchJson } from '../http'
import { ensureDir, gamePaths } from '../../paths'
import type { ActiveDownload } from '../../../shared/types'
import { log } from '../../log'
import { ensureLibraries, planAssets, versionDir, versionJsonPath } from './vanilla'

/**
 * LabyMod（现名 Laby Client）安装
 *
 * 官方对外提供的清单接口（第三方启动器就是用它做的）：
 *   /api/v1/manifest/{channel}/latest.json            -> 客户端版本号、commit、jar 的 sha1/size、支持的 MC 列表
 *   /api/v1/download/manifest/labymod4/{channel}/{mc}/{commit}.json  -> 该 MC 版本的完整版本 JSON
 *   /api/v1/libraries/{channel}.json                  -> LabyMod 自己的运行库（含 launchwrapper 4.x）
 *   /api/v1/download/labymod4/{channel}/{commit}.jar  -> 客户端核心 jar
 *
 * 所以 LabyMod 是能像 PCL2 那样一条龙安装的：拼出「原版 JSON + LabyMod 库 + 核心 jar」的自包含实例。
 */

const BASE = 'https://releases.r2.labymod.net/api/v1'
const LIB_PREFIX = 'https://releases.r2.labymod.net/libraries/'
export const LABY_DOWNLOAD_URL = 'https://labymod.net/download'

export type LabyChannel = 'production' | 'snapshot'

export interface LabyMcEntry {
  tag: string
  version: string
  type: string
  customManifestUrl: string
}

export interface LabyManifest {
  channel: LabyChannel
  /** 客户端版本号，例如 50.7 / 51 */
  version: string
  commit: string
  sha1: string
  size: number
  mc: LabyMcEntry[]
}

export interface LabyBuild {
  channel: LabyChannel
  /** 展示用名称：50.7 稳定版 */
  label: string
  version: string
  /** 该 MC 版本在清单里的实际版本号（1.8 -> 1.8.9、26.4 -> 26.4-snapshot-7） */
  mcVersion: string
}

const CHANNEL_LABEL: Record<LabyChannel, string> = {
  production: '稳定版',
  snapshot: '快照版'
}

const manifestCache = new Map<LabyChannel, { at: number; value: LabyManifest }>()
const MANIFEST_TTL = 5 * 60 * 1000

export async function fetchLabyModManifest(channel: LabyChannel): Promise<LabyManifest> {
  const hit = manifestCache.get(channel)
  if (hit && Date.now() - hit.at < MANIFEST_TTL) return hit.value

  const raw = await fetchJson<{
    labyModVersion: string
    commitReference: string
    sha1: string
    size: number
    minecraftVersions?: LabyMcEntry[]
  }>(`${BASE}/manifest/${channel}/latest.json`, { retries: 2 })

  if (!raw?.labyModVersion || !raw.commitReference) throw new Error(`LabyMod ${channel} 清单格式异常`)

  const value: LabyManifest = {
    channel,
    version: String(raw.labyModVersion),
    commit: String(raw.commitReference),
    sha1: String(raw.sha1 ?? ''),
    size: Number(raw.size ?? 0),
    mc: raw.minecraftVersions ?? []
  }
  manifestCache.set(channel, { at: Date.now(), value })
  return value
}

/** 找到一个 MC 版本对应的清单条目（1.8 要匹配到 1.8.9 这种） */
function pickMcEntry(man: LabyManifest, mc: string): LabyMcEntry | undefined {
  return (
    man.mc.find((v) => v.version === mc) ??
    man.mc.find((v) => v.tag === mc) ??
    man.mc.find((v) => v.tag.startsWith(`${mc}.`) || mc.startsWith(`${v.tag}.`))
  )
}

/** 某 MC 版本可用的 LabyMod 构建（稳定版 / 快照版），列不出来就返回空 */
export async function listLabyModBuilds(mc: string): Promise<LabyBuild[]> {
  const out: LabyBuild[] = []
  for (const channel of ['production', 'snapshot'] as LabyChannel[]) {
    try {
      const man = await fetchLabyModManifest(channel)
      const entry = pickMcEntry(man, mc)
      if (!entry) continue
      out.push({
        channel,
        label: `${man.version} ${CHANNEL_LABEL[channel]}`,
        version: man.version,
        mcVersion: entry.version
      })
    } catch (e) {
      log.warn('获取 LabyMod 清单失败', channel, String(e))
    }
  }
  return out
}

/** 支持判定：清单里有没有这个 MC 版本。网络异常时按「支持」处理，点进去再报具体错误 */
export async function hasLabyModBuild(mc: string): Promise<boolean> {
  for (const channel of ['production', 'snapshot'] as LabyChannel[]) {
    try {
      const man = await fetchLabyModManifest(channel)
      if (pickMcEntry(man, mc)) return true
    } catch {
      return true
    }
  }
  return false
}

interface LabyLibraryEntry {
  name: string
  url: string
  sha1?: string
  size?: number
  natives?: string[]
}

interface LabyLibraries {
  libraries: LabyLibraryEntry[]
}

function relFromUrl(url: string): string {
  const i = url.lastIndexOf(LIB_PREFIX)
  if (i >= 0) return url.slice(i + LIB_PREFIX.length)
  return url.slice(url.lastIndexOf('/') + 1)
}

function libKey(lib: Library): string {
  return lib.name ?? ''
}

export interface LabyInstallResult {
  versionId: string
  labyVersion: string
}

/**
 * 安装 LabyMod 实例：versions/LabyMod-<客户端版本>-<MC 版本>/
 * 目录里同时有 jar 与完整 json（和原版实例一样，是自包含的）
 */
export async function installLabyMod(
  gameDir: string,
  mc: string,
  channel: LabyChannel,
  onProgress: (p: {
    progress: number
    message: string
    speed?: number
    active?: ActiveDownload[]
  }) => void
): Promise<LabyInstallResult> {
  onProgress({ progress: 0.02, message: '获取 LabyMod 清单' })
  const man = await fetchLabyModManifest(channel)
  const entry = pickMcEntry(man, mc)
  if (!entry) throw new Error(`LabyMod ${man.version} 没有 ${mc} 的构建`)

  onProgress({ progress: 0.06, message: `下载 LabyMod ${man.version} 版本信息` })
  const versionJson = await fetchJson<VersionJson>(entry.customManifestUrl, { retries: 2 })

  const labyLibs = await fetchJson<LabyLibraries>(`${BASE}/libraries/${channel}.json`, { retries: 2 })

  const id = `LabyMod-${man.version}-${mc}`
  const dir = versionDir(gameDir, id)
  ensureDir(dir)

  // 1) 合并运行库：原版 → LabyMod 自己的库 → 核心 jar（同名以 LabyMod 的为准）
  const libs: Library[] = []
  const seen = new Set<string>()
  const push = (lib: Library): void => {
    if (!lib?.name || seen.has(libKey(lib))) return
    seen.add(libKey(lib))
    libs.push(lib)
  }

  for (const lib of labyLibs.libraries ?? []) {
    push({
      name: lib.name,
      downloads: {
        artifact: {
          url: lib.url,
          path: relFromUrl(lib.url),
          sha1: lib.sha1,
          size: lib.size
        }
      }
    })
  }
  for (const lib of versionJson.libraries ?? []) push(lib)

  const coreUrl = `${BASE}/download/labymod4/${channel}/${man.commit}.jar`
  // 注意：清单里的 sha1/size 与服务端实际文件对不上（本次实测差 13 字节），
  // 这里不带校验值，交给下载器的 content-length 校验，避免一个能用的 jar 被误杀
  push({
    name: 'net.labymod:LabyMod:4',
    downloads: {
      artifact: {
        url: coreUrl,
        path: 'net/labymod/LabyMod/4/LabyMod-4.jar'
      }
    }
  })

  const json: VersionJson & { labymod_data?: Record<string, string> } = {
    ...versionJson,
    id,
    libraries: libs,
    __loader: 'labymod',
    __loaderVersion: `${man.version} ${CHANNEL_LABEL[channel]}`,
    labymod_data: {
      channel,
      commit: man.commit,
      version: man.version,
      minecraft: mc
    }
  } as VersionJson

  await fsp.writeFile(versionJsonPath(gameDir, id), JSON.stringify(json, null, 2), 'utf8')

  // 2) 客户端 jar（LabyMod 的 JSON 里 downloads.client 就是对应原版 client.jar）
  const gp = gamePaths(gameDir)
  ensureDir(gp.libraries, gp.assets, gp.indexes, gp.objects)
  const client = versionJson.downloads?.client
  const jarPath = path.join(dir, `${id}.jar`)
  if (client?.url) {
    onProgress({ progress: 0.1, message: '下载客户端' })
    await downloadFile(client.url, jarPath, (r, t) =>
      onProgress({ progress: 0.1 + (t ? (r / t) * 0.18 : 0.05), message: '下载客户端' })
    )
  }

  // 3) 依赖库
  onProgress({ progress: 0.3, message: `下载依赖库（${libs.length}）` })
  const libTotal = await ensureLibraries(gameDir, json, (done, total, extra) =>
    onProgress({
      progress: 0.3 + (done / Math.max(total, 1)) * 0.35,
      message: `依赖库 ${done}/${total}`,
      speed: extra?.speed,
      active: extra?.active
    })
  )
  log.info(`LabyMod 依赖库：新增 ${libTotal} 个`)

  // 4) 资源索引 + 资源对象
  const logCfg = versionJson.logging?.client?.file as (Artifact & { id?: string }) | undefined
  if (logCfg?.url && logCfg.id) {
    const dest = path.join(gp.assets, 'log_configs', logCfg.id)
    if (!fs.existsSync(dest)) {
      ensureDir(path.dirname(dest))
      await downloadFile(logCfg.url, dest).catch((e) => log.warn('日志配置下载失败', String(e)))
    }
  }
  const index = versionJson.assetIndex
  if (index?.id) {
    const indexPath = path.join(gp.indexes, `${index.id}.json`)
    if (!fs.existsSync(indexPath) && index.url) {
      onProgress({ progress: 0.66, message: '下载资源索引' })
      await downloadFile(index.url, indexPath).catch((e) => log.warn('资源索引下载失败', String(e)))
    }
    const assetItems = await planAssets(gameDir, index.id)
    if (assetItems.length) {
      onProgress({ progress: 0.67, message: `下载资源文件（${assetItems.length}）` })
      const dl = new Downloader({
        concurrency: downloadConcurrency(),
        onProgress: (p) =>
          onProgress({
            progress: 0.67 + (p.done / Math.max(p.total, 1)) * 0.32,
            message: `资源 ${p.done}/${p.total}`,
            speed: p.speed,
            active: p.active
          })
      })
      const r = await dl.run(assetItems)
      if (r.failed.length) log.warn(`LabyMod 资源文件有 ${r.failed.length} 个没下到`)
    }
  }

  onProgress({ progress: 1, message: '安装完成' })
  return { versionId: id, labyVersion: man.version }
}
