import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { downloadFile } from '../downloader'
import { launcherDataDirSafe, gamePaths, ensureDir } from '../../paths'
import { versionDir, versionJarPath, versionJsonPath } from './vanilla'
import { log } from '../../log'
import { forgeCoords, installerExists } from './loaders'

/**
 * 1.5.2 及更早的 Forge 不是「加载器 + 安装器」，而是一坨要塞进 minecraft.jar 的类（jar mod）：
 * - 1.5.2 / 1.5.1 / 1.4.7 / 1.4.2 / 1.3.2 …… 官方都只发布 universal 文件；
 * - 1.4.x 的 maven 里根本没有 installer.jar（用户报的 1.4.2 404 就是这个）；
 * - 1.5.2 有 installer，但它只是把 universal 合进客户端 jar 的图形工具。
 * 所以这里自己合并：原版客户端 jar + Forge 类（去掉 META-INF），再写一份完整版本 json。
 */
export async function installForgeJarMod(
  gameDir: string,
  mcVersion: string,
  forgeVersion: string,
  onProgress: (p: { progress: number; message: string }) => void
): Promise<string> {
  const id = `${mcVersion}-forge-${forgeVersion}`
  const gp = gamePaths(gameDir)
  const baseJar = versionJarPath(gameDir, mcVersion)
  const baseJsonFile = versionJsonPath(gameDir, mcVersion)
  if (!fs.existsSync(baseJar) || !fs.existsSync(baseJsonFile)) {
    throw new Error(`缺少原版 ${mcVersion} 的客户端文件，无法合并 Forge`)
  }

  onProgress({ progress: 0.8, message: '查找老版 Forge 的 universal 文件' })
  const coords = await forgeCoords(mcVersion, forgeVersion)
  const cacheDir = path.join(launcherDataDirSafe(), 'installers')
  ensureDir(cacheDir)

  let sourceZip: string | null = null
  let usedCoord = ''
  for (const coord of coords) {
    // 先看有没有 installer（1.5.x），能直接从里面取 universal
    const installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${coord}/forge-${coord}-installer.jar`
    if (await installerExists(coord)) {
      const jar = path.join(cacheDir, `forge-${coord}-installer.jar`)
      if (!fs.existsSync(jar)) {
        onProgress({ progress: 0.82, message: '下载 Forge 安装器' })
        await downloadFile(installerUrl, jar)
      }
      const inner = readInstallerUniversal(jar)
      if (inner) {
        sourceZip = inner
        usedCoord = coord
        break
      }
    }
    // 再退回 universal.zip（1.4.x 及更早）
    const zipUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${coord}/forge-${coord}-universal.zip`
    for (const url of [zipUrl, zipUrl.replace('maven.minecraftforge.net', 'bmclapi2.bangbang93.com/maven')]) {
      const dest = path.join(cacheDir, `forge-${coord}-universal.zip`)
      try {
        if (!fs.existsSync(dest)) {
          onProgress({ progress: 0.82, message: '下载 Forge universal 文件' })
          await downloadFile(url, dest)
        }
        if (new AdmZip(dest).getEntries().length > 0) {
          sourceZip = dest
          usedCoord = coord
        }
      } catch (e) {
        log.warn('universal 下载失败', url, String(e))
      }
      if (sourceZip) break
    }
    if (sourceZip) break
  }
  if (!sourceZip) {
    throw new Error(
      `Forge ${forgeVersion}（${mcVersion}）官方没有发布安装器或 universal 文件，无法自动安装。可到 files.minecraftforge.net 手动下载`
    )
  }

  onProgress({ progress: 0.88, message: `把 Forge 合并进客户端 jar（${usedCoord}）` })
  const dir = versionDir(gameDir, id)
  ensureDir(dir)
  const outJar = path.join(dir, `${id}.jar`)
  mergeJar(baseJar, sourceZip, outJar)

  // 版本 json：直接沿用原版（老版本用 minecraftArguments），只改 id
  const baseJson = JSON.parse(await fsp.readFile(baseJsonFile, 'utf8')) as Record<string, unknown>
  delete baseJson.inheritsFrom
  baseJson.id = id
  baseJson.__forgeJarMod = usedCoord
  await fsp.writeFile(path.join(dir, `${id}.json`), JSON.stringify(baseJson, null, 2))
  log.info('老版 Forge（jar mod）已合并', id, '->', outJar, '源', usedCoord)
  onProgress({ progress: 0.96, message: 'Forge 已合并进客户端 jar' })
  return id
}

/** 从 1.5.x 的安装器里取出 universal jar（install_profile.install.filePath） */
function readInstallerUniversal(installerJar: string): string | null {
  try {
    const zip = new AdmZip(installerJar)
    const entry = zip.getEntry('install_profile.json')
    if (!entry) return null
    const profile = JSON.parse(entry.getData().toString('utf8')) as {
      install?: { filePath?: string }
    }
    const innerName = profile.install?.filePath
    if (!innerName) return null
    const inner = zip.getEntry(innerName)
    if (!inner) return null
    const out = path.join(path.dirname(installerJar), `forge-${path.basename(installerJar, '.jar')}-universal.jar`)
    fs.writeFileSync(out, inner.getData())
    return out
  } catch (e) {
    log.warn('读取安装器内的 universal 失败', installerJar, String(e))
    return null
  }
}

/** 客户端 jar + Forge 类 = jar mod；两边都丢掉 META-INF，避免签名/清单冲突 */
function mergeJar(baseJar: string, forgeZip: string, dest: string): void {
  const out = new AdmZip(baseJar)
  for (const e of out.getEntries()) {
    if (/^META-INF\//i.test(e.entryName)) out.deleteFile(e.entryName)
  }
  const src = new AdmZip(forgeZip)
  for (const e of src.getEntries()) {
    if (e.isDirectory) continue
    if (/^META-INF\//i.test(e.entryName)) continue
    if (out.getEntry(e.entryName)) out.deleteFile(e.entryName)
    out.addFile(e.entryName, e.getData())
  }
  out.writeZip(dest)
}
