import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ensureDir, gamePaths, instanceDir } from '../paths'
import { log } from '../log'
import { downloadConcurrency, downloadFile, Downloader } from './downloader'
import { installLoader, installVanilla } from './install'
import { ensureLibraries, loadInstalledVersionJson, planAssets } from './install/vanilla'
import { createInstanceVersion } from './instance'
import { flattenAfterInstall } from './flatten'
import { readInstanceMeta, writeInstanceMeta } from './instance-meta'
import type { VersionJson } from './version-json'
import type { ActiveDownload } from '../../shared/types'

/**
 * 实例环境自检 / 自动补全
 *
 * 整合包导入、实例被人手动删过文件、盘上只剩 mods 目录……这些情况都不该等到
 * 「启动后崩在 ClassNotFound」才暴露。这里在导入完成后与每次启动前做一次体检：
 *  1) 实例 json 缺失 → 用元信息重建（继承父版本再摊平）
 *  2) 父版本 / 客户端 jar 缺失 → 补装原版与加载器，重新摊平成自包含实例
 *  3) 加载器的依赖库缺失 → 按 profile 清单补齐
 *  4) 资源索引 / 资源对象缺失 → 补下索引（对象按需补，缺一两张不影响启动）
 *
 * 健康实例只做几次 fileExists，不产生网络请求。
 */

export type RepairProgress = (
  message: string,
  ratio?: number,
  extra?: { done?: number; total?: number; speed?: number; active?: ActiveDownload[] }
) => void

function exists(p: string): boolean {
  try {
    return fs.existsSync(p)
  } catch {
    return false
  }
}

const REPAIRABLE_LOADERS = new Set(['forge', 'neoforge', 'fabric', 'quilt'])

/** 补齐「基础版本」：原版 + 加载器，返回最终应被继承的版本 id */
async function restoreBase(
  gameDir: string,
  mc: string,
  loader: string | undefined,
  loaderVersion: string | undefined,
  onProgress: RepairProgress
): Promise<string> {
  const gp = gamePaths(gameDir)
  const vanillaJson = path.join(gp.versions, mc, `${mc}.json`)
  const vanillaJar = path.join(gp.versions, mc, `${mc}.jar`)
  if (!exists(vanillaJson) || !exists(vanillaJar)) {
    onProgress(`补装原版 ${mc}`)
    await installVanilla(gameDir, mc, (p) => onProgress(p.message, p.progress))
  }
  if (loader && loaderVersion && REPAIRABLE_LOADERS.has(loader)) {
    onProgress(`补装 ${loader} ${loaderVersion}（${mc}）`)
    const r = await installLoader(gameDir, mc, loader as 'forge' | 'neoforge' | 'fabric' | 'quilt', loaderVersion, (p) =>
      onProgress(p.message, p.progress)
    )
    return r.versionId
  }
  return mc
}

function tryLoad(gameDir: string, id: string): VersionJson | null {
  try {
    return loadInstalledVersionJson(gameDir, id)
  } catch {
    return null
  }
}

/** 体检并补全一个实例，返回做过的动作（空数组表示一切正常） */
export async function ensureInstanceEnvironment(
  gameDir: string,
  versionId: string,
  onProgress: RepairProgress = () => undefined
): Promise<string[]> {
  const actions: string[] = []
  const dir = instanceDir(gameDir, versionId)
  const jsonPath = path.join(dir, `${versionId}.json`)
  const ownJar = path.join(dir, `${versionId}.jar`)
  const meta = readInstanceMeta(gameDir, versionId)

  if (!exists(dir)) {
    throw new Error(`实例目录不存在：${versionId}`)
  }

  // 1) 实例 json 缺失 → 重建
  if (!exists(jsonPath)) {
    if (!meta?.mc) throw new Error(`实例 ${versionId} 缺少版本文件，且没有可用的实例信息，无法自动补全`)
    onProgress('实例版本文件缺失，正在重建')
    const baseId = await restoreBase(gameDir, meta.mc, meta.loader, meta.loaderVersion, onProgress)
    createInstanceVersion(gameDir, versionId, baseId)
    await flattenAfterInstall(gameDir, versionId)
    actions.push('重建实例版本文件')
    if (!meta.kind) writeInstanceMeta(gameDir, { ...meta, id: versionId })
  } else {
    let raw: VersionJson | null = null
    try {
      raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as VersionJson
    } catch {
      raw = null
    }
    const merged = tryLoad(gameDir, versionId)

    // 2) json 读不出来 / 父版本缺失 / 合并后没有 mainClass → 重新继承基础版本再摊平
    const parentMissing =
      !!raw?.inheritsFrom && !exists(path.join(gamePaths(gameDir).versions, raw.inheritsFrom, `${raw.inheritsFrom}.json`))
    if (!raw || !merged || !merged.mainClass) {
      if (!meta?.mc) {
        throw new Error(`实例 ${versionId} 的版本信息不完整，且没有可用的实例信息，无法自动补全`)
      }
      onProgress(parentMissing ? `父版本 ${raw?.inheritsFrom} 缺失，正在补装` : '版本信息不完整，正在补装基础版本')
      const baseId = await restoreBase(gameDir, meta.mc, meta.loader, meta.loaderVersion, onProgress)
      const keep: Record<string, unknown> = {
        id: versionId,
        inheritsFrom: baseId,
        type: raw?.type ?? 'release',
        __instance: true
      }
      await fsp.writeFile(jsonPath, JSON.stringify(keep, null, 2), 'utf8')
      await flattenAfterInstall(gameDir, versionId)
      actions.push('补装基础版本并重新摊平')
    }
  }

  // 3) 客户端 jar 缺失（摊平后 jar 应该在实例目录里）
  const merged2 = tryLoad(gameDir, versionId)
  const chainJar = merged2?.__jar && exists(merged2.__jar) ? merged2.__jar : ''
  if (!exists(ownJar) && !chainJar) {
    if (!meta?.mc) throw new Error(`实例 ${versionId} 缺少客户端 jar，且没有可用的实例信息，无法自动补全`)
    onProgress('客户端 jar 缺失，正在补装')
    const baseId = await restoreBase(gameDir, meta.mc, meta.loader, meta.loaderVersion, onProgress)
    // 重新摊平会把父版本的 jar 复制进实例目录
    if (baseId !== versionId) await flattenAfterInstall(gameDir, versionId)
    if (!exists(ownJar)) {
      const baseJar = path.join(gamePaths(gameDir).versions, baseId, `${baseId}.jar`)
      if (exists(baseJar)) {
        await fsp.copyFile(baseJar, ownJar)
        log.info(`已把 ${baseId} 的客户端 jar 复制进实例 ${versionId}`)
      }
    }
    actions.push('补装客户端 jar')
  }

  // 4) 加载器依赖库 + 资源索引
  const merged3 = tryLoad(gameDir, versionId)
  if (merged3) {
    const missing = await ensureLibraries(gameDir, merged3, (done, total, extra) => {
      onProgress(`补齐依赖库 ${done}/${total}`, undefined, { ...extra, done, total })
    })
    if (missing > 0) actions.push(`补齐 ${missing} 个依赖库`)

    const gp = gamePaths(gameDir)
    const assetIndex = merged3.assetIndex
    if (assetIndex?.id && assetIndex.url) {
      const indexPath = path.join(gp.indexes, `${assetIndex.id}.json`)
      if (!exists(indexPath)) {
        onProgress('资源索引缺失，正在补下')
        try {
          ensureDir(gp.indexes)
          await downloadFile([assetIndex.url], indexPath, undefined, assetIndex.size, false, assetIndex.sha1)
          actions.push('补下资源索引')
        } catch (e) {
          log.warn('补下资源索引失败', String(e))
        }
      }
      // 资源对象整目录缺失时补一份（体积大，但缺了游戏里全是紫黑方块）
      if (exists(indexPath)) {
        const objectsDir = gp.objects
        const empty = !exists(objectsDir) || (await fsp.readdir(objectsDir).catch(() => [])).length === 0
        if (empty) {
          const items = await planAssets(gameDir, assetIndex.id)
          if (items.length) {
            onProgress(`补下资源文件（${items.length} 个）`, 0.2)
            const dl = new Downloader({
              concurrency: downloadConcurrency(),
              onProgress: (p) =>
                onProgress(`资源 ${p.done}/${p.total}`, p.done / Math.max(p.total, 1), {
                  done: p.done,
                  total: p.total,
                  speed: p.speed,
                  active: p.active
                })
            })
            await dl.run(items)
            actions.push('补下资源文件')
          }
        }
      }
    }
  }

  if (actions.length) log.info(`实例 ${versionId} 环境自检：${actions.join(' / ')}`)
  return actions
}
