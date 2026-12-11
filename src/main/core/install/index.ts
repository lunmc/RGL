import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import AdmZip from 'adm-zip'
import type { InstalledVersion } from '../../../shared/types'
import { Downloader, downloadConcurrency, downloadFile, fmtSpeed, sha1File } from '../downloader'
import { fetchText } from '../http'
import { flattenAfterInstall } from '../flatten'
import { contentDirFor } from '../instance'
import { modsDirFor } from '../mods'
import { installWithDependencies, listProjectVersions } from '../modrinth'

import { COMPANIONS, CompanionKind } from './addons'

/** Modrinth 上的 Fabric API 项目 ID */
export const FABRIC_API_PROJECT = 'P7dR8mSH'
import { gamePaths, ensureDir, launcherDataDirSafe } from '../../paths'
import {
  InstallPlan,
  extractNatives,
  fetchVersionJsonByUrl,
  getVersionManifest,
  loadInstalledVersionJson,
  materializeLegacyAssets,
  planAssets,
  planVanillaInstall,
  ensureLibraries,
  versionDir,
  versionJarPath,
  versionJsonPath
} from './vanilla'
import {
  InstallerRunResult,
  LOADER_LABEL,
  LoaderType,
  detectLoader,
  forgeInstallerUrl,
  forgeInstallerUrls,
  inspectInstaller,
  installLegacyForge,
  readLegacyForgeProfile,
  installFabricLike,
  neoforgeInstallerUrl,
  prefetchInstallerLibraries,
  prepareForgeInstaller,
  resolveInstalledId,
  runInstaller
} from './loaders'
import { installForgeJarMod } from './forge-jarmod'
import { log } from '../../log'
import { resolveMcVersion } from '../mc-version'
import { installOptifine, installOptifineMod } from './optifine'
import type { ActiveDownload } from '../../../shared/types'

export type Progress = (p: {
  progress: number
  message: string
  current?: number
  total?: number
  speed?: number
  active?: ActiveDownload[]
}) => void

/** 按 MC 版本推断所需 Java 大版本 */
export function javaMajorForMc(mc: string): number {
  const m = mc.match(/^1\.(\d+)(?:\.(\d+))?/)
  if (!m) return 21
  const minor = Number(m[1])
  const patch = Number(m[2] ?? 0)
  if (minor >= 21) return 21
  if (minor >= 20 && patch >= 5) return 21
  if (minor >= 18) return 17
  if (minor >= 17) return 17
  return 8
}

export function listInstalledVersions(gameDir: string): InstalledVersion[] {
  const gp = gamePaths(gameDir)
  if (!fs.existsSync(gp.versions)) return []
  const out: InstalledVersion[] = []
  for (const ent of fs.readdirSync(gp.versions, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const jsonPath = path.join(gp.versions, ent.name, `${ent.name}.json`)
    if (!fs.existsSync(jsonPath)) continue
    try {
      const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
      let detected = detectLoader(raw)
      let javaMajor = raw.javaVersion?.majorVersion
      // 整合包实例只是继承了父版本的 json，加载器与 Java 要从父版本读
      if (raw.inheritsFrom && (detected.loader === 'unknown' || !javaMajor)) {
        try {
          const parent = JSON.parse(
            fs.readFileSync(path.join(gp.versions, raw.inheritsFrom, `${raw.inheritsFrom}.json`), 'utf8')
          )
          if (detected.loader === 'unknown') detected = detectLoader(parent)
          javaMajor = javaMajor ?? parent.javaVersion?.majorVersion
        } catch {
          /* 父版本缺失就保持原样 */
        }
      }
      const stat = fs.statSync(jsonPath)
      out.push({
        id: ent.name,
        inheritedFrom: raw.inheritsFrom,
        mcVersion: resolveMcVersion(raw, ent.name, gp.versions),
        loader: detected.loader as InstalledVersion['loader'],
        loaderVersion: detected.loaderVersion,
        javaMajor,
        dir: path.join(gp.versions, ent.name),
        lastPlayed: stat.mtimeMs,
        instance: Boolean(raw.__instance)
      })
    } catch (e) {
      log.warn('读取版本 JSON 失败', ent.name, String(e))
    }
  }
  return out.sort((a, b) => (b.lastPlayed ?? 0) - (a.lastPlayed ?? 0))
}

/** 安装原版（客户端 + 库 + 资源） */
export async function installVanilla(
  gameDir: string,
  versionId: string,
  onProgress: Progress
): Promise<{ versionId: string; plan: InstallPlan }> {
  onProgress({ progress: 0.01, message: '获取版本清单' })
  const manifest = await getVersionManifest()
  const entry = manifest.versions.find((v) => v.id === versionId)
  if (!entry) throw new Error(`版本清单中不存在 ${versionId}`)
  onProgress({ progress: 0.03, message: '读取版本信息' })
  const versionJson = await fetchVersionJsonByUrl(entry.url)
  const plan = await planVanillaInstall(gameDir, entry, versionJson, (m) =>
    onProgress({ progress: 0.05, message: m })
  )

  onProgress({ progress: 0.06, message: '下载客户端与依赖库' })
  const libStart = Date.now()
  const dl = new Downloader({
    concurrency: downloadConcurrency(),
    retryFailed: true,
    onProgress: (p) =>
      onProgress({
        progress: 0.06 + (p.done / Math.max(p.total, 1)) * 0.5,
        message: `下载 ${p.current}${fmtSpeed(p.speed) ? ' · ' + fmtSpeed(p.speed) : ''}`,
        current: p.done,
        total: p.total,
        speed: p.speed,
        active: p.active
      })
  })
  const libRes = await dl.run(plan.items)
  log.info(
    `客户端与依赖库：${libRes.downloaded} 个 / ${((Date.now() - libStart) / 1000).toFixed(1)}s`
  )

  onProgress({ progress: 0.57, message: '解析资源索引' })
  const assetItems = await planAssets(gameDir, plan.versionJson.assetIndex?.id ?? plan.versionJson.assets ?? '')
  let assetFailed = 0
  if (assetItems.length) {
    onProgress({ progress: 0.58, message: `下载资源文件 (${assetItems.length})` })
    const assetStart = Date.now()
    // 资源都是几十 KB 的小文件，瓶颈在往返延迟：连接开得多才快（HMCL 也是几十路）
    const assetDl = new Downloader({
      concurrency: downloadConcurrency(),
      // 资源缺了也能启动：先记下来继续跑，第一轮都跑完后统一换源补一遍
      // （镜像对这个文件限流/不给数据是最常见的，换到官方源基本都能补齐）
      softFail: true,
      retryFailed: true,
      onProgress: (p) =>
        onProgress({
          progress: 0.58 + (p.done / Math.max(p.total, 1)) * 0.38,
          message: `资源 ${p.done}/${p.total}${fmtSpeed(p.speed) ? ' · ' + fmtSpeed(p.speed) : ''}`,
          current: p.done,
          total: p.total,
          speed: p.speed,
          active: p.active
        })
    })
    // 大文件先排队：几十 MB 的音频/材质在末尾单独收尾会拖很久，
    // 先把它们丢进去和小文件一起并行，整体完成时间明显缩短
    assetItems.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
    // 资源缺失不影响启动，所以给整段设一个上限：万一某个源对个别文件
    // 一直返错又不超时，不能让安装无限挂着
    const assetBudget = Math.max(
      240_000,
      Math.min(2_400_000, (assetItems.reduce((s, i) => s + (i.size ?? 0), 0) / 1048576) * 1400)
    )
    let budgetTimer: NodeJS.Timeout | undefined
    const assetRes = await Promise.race([
      assetDl.run(assetItems).catch(() => null),
      new Promise<null>((resolve) => {
        budgetTimer = setTimeout(() => {
          assetDl.abort()
          resolve(null)
        }, assetBudget)
      })
    ])
    if (budgetTimer) clearTimeout(budgetTimer)
    assetFailed = assetRes ? assetRes.failed.length : assetItems.length
    log.info(
      `资源文件：${assetItems.length - assetFailed}/${assetItems.length} 个 / ${((Date.now() - assetStart) / 1000).toFixed(1)}s`
    )
  }

  onProgress({ progress: 0.97, message: '整理旧版资源目录' })
  await materializeLegacyAssets(gameDir, plan.versionJson.assetIndex?.id ?? '')

  // 解压 natives 到版本目录（启动时会再同步到临时目录）
  const nativesDir = path.join(versionDir(gameDir, versionId), 'natives')
  await extractNatives(plan, gameDir, nativesDir)

  onProgress({
    progress: 1,
    message: assetFailed ? `安装完成（${assetFailed} 个资源文件没下到，游戏仍可启动）` : '安装完成'
  })
  return { versionId, plan }
}

/** 安装加载器（Fabric / Quilt 直接生成 profile，Forge / NeoForge 走官方 installer） */
export async function installLoader(
  gameDir: string,
  mcVersion: string,
  loader: LoaderType,
  loaderVersion: string,
  onProgress: Progress
): Promise<{ versionId: string }> {
  // 确保基础版本存在
  const gp = gamePaths(gameDir)
  const baseJson = path.join(gp.versions, mcVersion, `${mcVersion}.json`)
  const baseJar = versionJarPath(gameDir, mcVersion)
  // 只看 json 不够：上一次安装被打断时经常只留下 json、没有客户端 jar，
  // 这时 Forge 安装器会自己去 Mojang 抓 client（国内基本连不上）并报
  // "Downloading minecraft client failed, invalid checksum"，所以 jar 也要查
  if (!fs.existsSync(baseJson) || !fs.existsSync(baseJar)) {
    onProgress({ progress: 0.02, message: `安装基础版本 ${mcVersion}` })
    await installVanilla(gameDir, mcVersion, (p) => onProgress({ ...p, progress: p.progress * 0.75 }))
  }

  const base = 0.78
  if (loader === 'fabric' || loader === 'quilt') {
    onProgress({ progress: base, message: `获取 ${LOADER_LABEL[loader]} 配置` })
    const result = await installFabricLike(gameDir, mcVersion, loader, loaderVersion)
    // profile 里带着加载器自己要用的库（fabric-loader / intermediary / asm / mixin…），
    // 以前只写 json 不下载，进游戏前才被启动时的补全逻辑抓下来，用户看到的是「缺依赖」。
    // 这里装完就把它们下齐，依赖走的是和原版库同一条多镜像通道。
    onProgress({ progress: 0.85, message: `补齐 ${LOADER_LABEL[loader]} 依赖库` })
    await ensureLibraries(gameDir, result.json, (done, total, extra) =>
      onProgress({
        progress: 0.85 + (done / Math.max(total, 1)) * 0.13,
        message: `依赖库 ${done}/${total}`,
        speed: extra?.speed,
        active: extra?.active
      })
    )
    onProgress({ progress: 0.99, message: '整理为单文件夹实例' })
    await flattenAfterInstall(gameDir, result.versionId)
    onProgress({ progress: 1, message: '安装完成' })
    return { versionId: result.versionId }
  }

  // 1.5.2 及更早：Forge 只发布 universal 文件（1.4.x 连安装器都没有），
  // 必须把类合并进客户端 jar，没有可执行的安装器。
  const [mcMajor, mcMinor] = mcVersion.split('.').map((x) => Number(x))
  if (loader === 'forge' && mcMajor === 1 && mcMinor <= 5) {
    onProgress({ progress: 0.78, message: '老版 Forge：合并进客户端 jar' })
    const id = await installForgeJarMod(gameDir, mcVersion, loaderVersion, onProgress)
    onProgress({ progress: 0.99, message: '整理为单文件夹实例' })
    await flattenAfterInstall(gameDir, id)
    onProgress({ progress: 1, message: '安装完成' })
    return { versionId: id }
  }

  // Forge / NeoForge
  const cacheDir = path.join(launcherDataDirSafe(), 'installers')
  ensureDir(cacheDir)
  const full = loader === 'forge' ? `${mcVersion}-${loaderVersion}` : loaderVersion
  const urls =
    loader === 'forge'
      ? await forgeInstallerUrls(mcVersion, loaderVersion)
      : [neoforgeInstallerUrl(loaderVersion)]
  const jar = path.join(cacheDir, `${loader}-${full}-installer.jar`)
  // 先验缓存：镜像偶尔会给出同样大小但内容损坏的安装器，java 会直接报 Invalid or corrupt jarfile
  if (fs.existsSync(jar)) {
    try {
      if (new AdmZip(jar).getEntries().length === 0) throw new Error('空压缩包')
    } catch (e) {
      log.warn('安装器缓存损坏，重新下载', jar, String(e))
      await fsp.rm(jar, { force: true })
    }
  }
  const fetchInstaller = async (): Promise<void> => {
    onProgress({ progress: base, message: `下载 ${LOADER_LABEL[loader]} 安装器` })
    let lastErr: unknown
    for (const url of urls) {
      const expect = await fetchText(`${url}.sha1`)
        .then((s) => s.trim().split(/\s+/)[0].toLowerCase())
        .catch(() => '')
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await downloadFile(url, jar, (r, t) =>
            onProgress({ progress: base + (t ? (r / t) * 0.04 : 0.02), message: '下载安装器' })
          )
          if (expect && (await sha1File(jar)) !== expect) throw new Error('安装器校验失败')
          if (new AdmZip(jar).getEntries().length === 0) throw new Error('安装器内容损坏')
          lastErr = undefined
          break
        } catch (e) {
          lastErr = e
          await fsp.rm(jar, { force: true }).catch(() => undefined)
        }
      }
      if (!lastErr) break
    }
    if (lastErr) {
      const why = String(lastErr).replace(/^Error:\s*/, '')
      const net = /fetch failed|ECONN|ETIMEDOUT|aborted|timeout/i.test(why)
      throw new Error(
        net
          ? `${LOADER_LABEL[loader]} 安装器下载失败：镜像与官方源都连不上（${why}）。可在「设置 → 下载源」切换后重试`
          : `${LOADER_LABEL[loader]} 安装器下载失败（可能是镜像返回了损坏文件，请重试）：${why}`
      )
    }
  }
  if (!fs.existsSync(jar)) await fetchInstaller()

  // 老 Forge（1.8.x）安装器只有 GUI，没有 --installClient：直接按 install_profile 落盘
  if (loader === 'forge') {
    const legacy = readLegacyForgeProfile(jar)
    if (legacy) {
      const id = `${mcVersion}-forge-${loaderVersion}`
      onProgress({ progress: 0.9, message: '老版 Forge：按安装器清单直接写入版本' })
      const r = await installLegacyForge(jar, gameDir, id)
      onProgress({ progress: 0.94, message: `补齐依赖库（${r.libraries} 项）` })
      await ensureLibraries(gameDir, r.json, (done, total, extra) =>
        onProgress({
          progress: 0.94 + (done / Math.max(total, 1)) * 0.04,
          message: `依赖库 ${done}/${total}`,
          speed: extra?.speed,
          active: extra?.active
        })
      )
      onProgress({ progress: 0.99, message: '整理为单文件夹实例' })
      await flattenAfterInstall(gameDir, id)
      onProgress({ progress: 1, message: '安装完成' })
      return { versionId: id }
    }
  }

  let targetId: string | undefined
  try {
    targetId = inspectInstaller(jar).targetId
  } catch {
    /* ignore */
  }

  // 预取依赖库：用启动器自己的并发下载器（镜像 + 校验），避免安装器串行慢速下载
  let prefetched = 0
  try {
    onProgress({ progress: 0.83, message: '解析安装器依赖清单' })
    const pf = await prefetchInstallerLibraries(jar, gameDir, (done, total, current, extra) => {
      onProgress({
        progress: 0.84 + (done / Math.max(total, 1)) * 0.09,
        message: `预下载依赖库 ${done}/${total} · ${current}`,
        current: done,
        total,
        speed: extra?.speed,
        active: extra?.active
      })
    })
    prefetched = pf.total
    log.info(`已预取 ${pf.downloaded}/${pf.total} 个依赖库`)
  } catch (e) {
    log.warn('预取安装器依赖失败，回退给安装器自行下载', String(e))
  }

  onProgress({
    progress: 0.94,
    message: prefetched
      ? `${LOADER_LABEL[loader]} 正在执行 processor（依赖已预取 ${prefetched} 个）`
      : `运行 ${LOADER_LABEL[loader]} 安装器`
  })
  const majorHint = javaMajorForMc(mcVersion)
  let runJar = jar
  let canOffline = false
  try {
    const prep = await prepareForgeInstaller(
      jar,
      gameDir,
      mcVersion,
      (msg) => onProgress({ progress: 0.93, message: msg }),
      majorHint
    )
    runJar = prep.jar
    canOffline = prep.offline
  } catch (e) {
    log.warn('安装器预处理失败，按原样运行', String(e))
    runJar = jar
  }
  let installerRatio = 0.94
  // 安装器（尤其 Forge 的 Data/Patching 阶段）会刷几百行输出，界面进度只需每 250ms 更新一次
  let lastEmitAt = 0
  const emitInstaller = (message: string): void => {
    const now = Date.now()
    if (now - lastEmitAt < 250) return
    lastEmitAt = now
    const short = message.length > 100 ? message.slice(0, 100) + '…' : message
    onProgress({ progress: installerRatio, message: short })
  }
  const runIt = (
    jarPath: string,
    offline = false
  ): Promise<InstallerRunResult & { elapsed: number }> => {
    const startedAt = Date.now()
    return runInstaller(
      jarPath,
      gameDir,
      (line) => emitInstaller(line.length > 110 ? line.slice(0, 110) + '…' : line),
      majorHint,
      (ratio, message) => {
        installerRatio = Math.max(installerRatio, 0.94 + ratio * 0.055)
        emitInstaller(message)
      },
      offline
    ).then((r) => Object.assign(r, { elapsed: Date.now() - startedAt }))
  }
  let result = await runIt(runJar, canOffline)

  // 离线模式跑不动（老安装器不认 --offline，或确实缺文件）就退回联网模式再试一次
  if (!result.ok && canOffline) {
    log.warn('安装器离线模式未成功，改用联网模式重试', String(result.code))
    canOffline = false
    result = await runIt(runJar)
  }

  // 秒退（<12s）且是安装器自检报错：多半是安装器缓存损坏，删掉重下再跑一次
  if (!result.ok && result.elapsed < 12_000 && /A problem installing was detected/i.test(result.output)) {
    log.warn('安装器秒退，判定安装器文件损坏，重新下载后重试')
    try {
      await fsp.rm(jar, { force: true }).catch(() => undefined)
      await fetchInstaller()
      const prep = await prepareForgeInstaller(
        jar,
        gameDir,
        mcVersion,
        (msg) => onProgress({ progress: 0.93, message: msg }),
        majorHint
      )
      runJar = prep.jar
      canOffline = prep.offline
      result = await runIt(runJar, canOffline)
      if (!result.ok && canOffline) result = await runIt(runJar)
    } catch (e) {
      log.warn('重新下载安装器失败', String(e))
    }
  }

  if (!result.ok) {
    const netIssue = /ConnectException|timed out|UnknownHost|SSLHandshake/i.test(result.output)
    const stalled = /无响应已中止/.test(result.output)
    const hint = netIssue || stalled
      ? '\n（安装器需要访问 Mojang 下载映射/依赖，当前网络连不上，请换网络或开启加速后重试）'
      : ''
    throw new Error(
      `${LOADER_LABEL[loader]} 安装器执行失败 (code ${result.code})${hint}\n${result.output.slice(-1500)}`
    )
  }

  const resolved = await resolveInstalledId(gameDir, {
    targetId,
    mc: mcVersion,
    loader,
    loaderVersion
  })
  if (!resolved) throw new Error('安装器执行完成，但未找到生成的版本目录')
  onProgress({ progress: 0.99, message: '整理为单文件夹实例' })
  await flattenAfterInstall(gameDir, resolved)
  onProgress({ progress: 1, message: '安装完成' })
  return { versionId: resolved }
}

/**
 * 安装 OptiFine（会自动先补原版）
 * 与 Forge 等加载器一样，OptiFine 属于“加装项”，原版是前置。
 */
export async function installOptifineVersion(
  gameDir: string,
  mcVersion: string,
  build: { type: string; patch: string; filename: string },
  onProgress: Progress
): Promise<{ versionId: string }> {
  const vd = versionDir(gameDir, mcVersion)
  const hasVanilla = fs.existsSync(path.join(vd, `${mcVersion}.json`))
  let base = 0
  if (!hasVanilla) {
    onProgress({ progress: 0.01, message: `安装原版 ${mcVersion}` })
    await installVanilla(gameDir, mcVersion, (p) =>
      onProgress({ progress: p.progress * 0.72, message: p.message, current: p.current, total: p.total, speed: p.speed, active: p.active })
    )
    base = 0.72
  }
  const span = 1 - base
  const r = await installOptifine(gameDir, mcVersion, build, {
    javaMajor: javaMajorForMc(mcVersion),
    onProgress: (p) => onProgress({ progress: base + p.progress * span, message: p.message, speed: p.speed, active: p.active })
  })
  await flattenAfterInstall(gameDir, r.versionId)
  onProgress({ progress: 1, message: '安装完成' })
  return r
}

/**
 * 把 OptiFine 当模组装进一个已有的加载器实例（Forge 1.8.9~1.16.5 这类 jar 自带 mods.toml 的版本）
 * 目标实例的 mods 目录由版本隔离设置决定，所以调用方需要先把它切成隔离实例
 */
export async function installOptifineIntoInstance(
  gameDir: string,
  mcVersion: string,
  build: { type: string; patch: string; filename: string },
  targetVersionId: string,
  onProgress: Progress,
  contentDir?: string
): Promise<{ file: string; modsDir: string }> {
  return installOptifineMod(gameDir, targetVersionId, mcVersion, build, {
    contentDir,
    onProgress: (p) => onProgress({ ...p })
  })
}

/**
 * 新建 Forge 实例时顺带把 OptiFine 当模组装进同一个实例
 * （OptiFine 1.8.9~1.16.5 的 jar 带 mods.toml，Forge 会当普通模组加载）
 */
export async function installForgeWithOptifine(
  gameDir: string,
  mcVersion: string,
  loaderVersion: string,
  optifine: { type: string; patch: string; filename: string } | null,
  onProgress: Progress,
  /** Forge 装完后、放 OptiFine 前调用（IPC 用它把实例切成隔离，保证 mods 落在实例目录） */
  beforeOptifine?: (versionId: string) => Promise<void>
): Promise<{ versionId: string; optifineFile: string | null }> {
  onProgress({ progress: 0.02, message: `安装 Forge ${loaderVersion}` })
  const r = await installLoader(gameDir, mcVersion, 'forge', loaderVersion, (p) =>
    onProgress({ ...p, progress: Math.min(0.86, 0.02 + p.progress * 0.84) })
  )
  if (!optifine) {
    onProgress({ progress: 1, message: `Forge ${loaderVersion} 安装完成` })
    return { versionId: r.versionId, optifineFile: null }
  }
  await beforeOptifine?.(r.versionId)
  onProgress({ progress: 0.9, message: `把 OptiFine ${optifine.type}_${optifine.patch} 放进实例 mods` })
  const mod = await installOptifineMod(gameDir, r.versionId, mcVersion, optifine, {
    onProgress: (p) => onProgress({ progress: 0.9 + p.progress * 0.09, message: p.message, speed: p.speed, active: p.active })
  })
  onProgress({ progress: 1, message: `Forge ${loaderVersion} + OptiFine 安装完成` })
  return { versionId: r.versionId, optifineFile: mod.file }
}

/** 取某个配套模组（Fabric API / QFAPI）在指定 MC 版本下的构建列表 */
export async function listCompanionVersions(kind: CompanionKind, mcVersion: string) {
  const def = COMPANIONS[kind]
  return listProjectVersions(def.projectId, mcVersion, def.listingLoader)
}

/**
 * 加载器 + 配套模组的完整安装（Fabric → Fabric API；Quilt → QFAPI 或 Fabric API，二选一）
 * companion = null 表示只装加载器
 */
export async function installLoaderWithCompanion(
  gameDir: string,
  mcVersion: string,
  loader: 'fabric' | 'quilt',
  loaderVersion: string,
  companion: CompanionKind | null,
  companionVersionId: string | null,
  onProgress: Progress,
  /** 加载器装完后、装配套前调用（IPC 用它把实例切成隔离，保证配套落进实例的 mods） */
  beforeCompanion?: (versionId: string) => Promise<void>
): Promise<{ versionId: string; companion: CompanionKind | null; companionVersion: string | null; files: string[] }> {
  onProgress({ progress: 0.02, message: `安装 ${LOADER_LABEL[loader]} 加载器 ${loaderVersion}` })
  const r = await installLoader(gameDir, mcVersion, loader, loaderVersion, (x) =>
    onProgress({ progress: Math.min(0.8, 0.02 + x.progress * 0.78), message: x.message, speed: x.speed, active: x.active })
  )
  if (!companion) {
    onProgress({ progress: 1, message: `${LOADER_LABEL[loader]} 安装完成` })
    return { versionId: r.versionId, companion: null, companionVersion: null, files: [] }
  }
  await beforeCompanion?.(r.versionId)

  const def = COMPANIONS[companion]
  onProgress({ progress: 0.84, message: `获取 ${def.label} 版本信息` })
  const list = await listCompanionVersions(companion, mcVersion)
  const version = companionVersionId === 'latest'
    ? list[0]
    : (list.find((v) => v.id === companionVersionId) ?? list[0])
  if (!version) throw new Error(`${def.label} 没有支持 ${mcVersion} 的版本`)
  onProgress({ progress: 0.88, message: `安装 ${def.label} ${version.versionNumber}` })
  const res = await installWithDependencies({
    version,
    // 实例隔离时 mods 落在 versions/<实例>/mods；未隔离时回落到全局 mods
    destDir: modsDirFor(contentDirFor(r.versionId)),
    gameVersion: mcVersion,
    loader: def.listingLoader,
    rootProjectId: def.projectId,
    onProgress: (m) => onProgress({ progress: 0.92, message: m })
  })
  onProgress({
    progress: 1,
    message: `${LOADER_LABEL[loader]} ${loaderVersion} + ${def.label} ${version.versionNumber} 安装完成`
  })
  return {
    versionId: r.versionId,
    companion,
    companionVersion: version.versionNumber,
    files: res.installed
  }
}

/** Fabric 完整安装（旧入口，等价于 installLoaderWithCompanion 的 Fabric + Fabric API） */
export async function installFabricWithApi(
  gameDir: string,
  mcVersion: string,
  loaderVersion: string,
  apiVersionId: string | null,
  onProgress: Progress,
  beforeApi?: (versionId: string) => Promise<void>
): Promise<{ versionId: string; api: string | null; files: string[] }> {
  const r = await installLoaderWithCompanion(
    gameDir,
    mcVersion,
    'fabric',
    loaderVersion,
    apiVersionId ? 'fabric-api' : null,
    apiVersionId,
    onProgress,
    beforeApi
  )
  return { versionId: r.versionId, api: r.companionVersion, files: r.files }
}

/** 删除版本目录 */
export async function deleteVersion(gameDir: string, versionId: string): Promise<void> {
  const dir = versionDir(gameDir, versionId)
  const root = gamePaths(gameDir).versions
  if (!dir.startsWith(root)) throw new Error('非法路径')
  await fsp.rm(dir, { recursive: true, force: true })
}

export function loadVersionForLaunch(gameDir: string, versionId: string) {
  return loadInstalledVersionJson(gameDir, versionId)
}

export { versionJsonPath }
