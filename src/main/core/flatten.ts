import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { gamePaths } from '../paths'
import { log } from '../log'
import type { Library, VersionJson } from './version-json'
import { parseLibraryName } from './version-json'
import { loadInstalledVersionJson, versionDir, versionJarPath } from './install/vanilla'
import { detectLoader } from './install/loaders'
import { resolveMcVersion } from './mc-version'

/**
 * 版本「摊平」：把 inheritsFrom 链解算进实例自己的 json，并把这颗 jar 复制进实例目录，
 * 然后删掉只被它继承的父版本文件夹 —— 结果是 versions 里一个实例就是一个完整文件夹，
 * 不会出现「装了 Forge 却有两个版本」。
 *
 * 与 PCL2-CE 的做法一致（实例目录里同时有 <实例>.jar 与完整 json）。
 * 只有在父版本不再被任何其它版本引用时才会删除父目录，共享的父版本会保留。
 */

/** 这些名字说明文件夹里已经有实例内容，删除前必须停下 */
const CONTENT_MARKERS = ['mods', 'saves', 'config', 'options.txt', 'logs']

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

/** 父版本 id -> 引用它的版本列表 */
function childrenMap(versionsRoot: string): Map<string, string[]> {
  const map = new Map<string, string[]>()
  if (!fs.existsSync(versionsRoot)) return map
  for (const ent of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const json = readJson<VersionJson>(path.join(versionsRoot, ent.name, `${ent.name}.json`))
    const parent = json?.inheritsFrom
    if (!parent) continue
    map.set(parent, [...(map.get(parent) ?? []), ent.name])
  }
  return map
}

/** 同 group:artifact[:classifier][@ext] 的库只保留一个，子版本（加载器）优先 */
function dedupeLibraries(libs: Library[]): Library[] {
  const order: string[] = []
  const byKey = new Map<string, Library>()
  for (const lib of libs ?? []) {
    if (!lib?.name) continue
    const p = parseLibraryName(lib.name)
    // classifier 与扩展名必须参与去重：同一个 group:artifact 的主体 jar 和 natives jar 是两份文件
    // 按系统限定的库（例如只有 macOS 才用的 lwjgl 2.9.2）要把版本也放进 key，
    // 否则会把基础版本里 Windows 用的 lwjgl 2.9.4 顶掉，启动时报 ClassNotFound
    const osScoped = Array.isArray(lib.rules) && lib.rules.some((r) => r?.os?.name)
    const key = `${p.group}:${p.artifact}:${p.classifier ?? ''}:${p.ext}${osScoped ? `:${p.version}` : ''}`
    if (!byKey.has(key)) order.push(key)
    byKey.set(key, lib)
  }
  return order.map((k) => byKey.get(k) as Library)
}

/** 把一个版本（连同它的继承链）合成单个自包含版本 */
export async function flattenVersion(
  gameDir: string,
  versionId: string
): Promise<{ flattened: boolean; removed: string[] }> {
  const gp = gamePaths(gameDir)
  const ownJsonPath = path.join(versionDir(gameDir, versionId), `${versionId}.json`)
  const raw = readJson<VersionJson>(ownJsonPath)
  if (!raw) return { flattened: false, removed: [] }
  if (!raw.inheritsFrom) return { flattened: false, removed: [] }

  // 1) 解算继承链
  const parentId0 = raw.inheritsFrom
  const parentJsonExists = fs.existsSync(path.join(versionDir(gameDir, parentId0), `${parentId0}.json`))
  if (!parentJsonExists) {
    log.warn(`摊平 ${versionId}：父版本 ${parentId0} 缺失，跳过`)
    return { flattened: false, removed: [] }
  }
  const merged = loadInstalledVersionJson(gameDir, versionId)
  const ownJar = versionJarPath(gameDir, versionId)
  const sourceJar = merged.__jar && fs.existsSync(merged.__jar) ? merged.__jar : ''
  if (!fs.existsSync(ownJar)) {
    if (!sourceJar) {
      log.warn(`摊平 ${versionId}：找不到客户端 jar，跳过`)
      return { flattened: false, removed: [] }
    }
    await fsp.copyFile(sourceJar, ownJar)
  }

  // 2) 写出自包含 json（去掉 inheritsFrom，库去重，jar 指向自己）
  const mc = resolveMcVersion(raw, versionId, gp.versions)
  // 摊平会丢掉 inheritsFrom，加载器就认不出来了；这里把识别结果固化进 json，
  // 之后「版本管理」直接读 __loader 即可（新版 Forge/NeoForge 的 mainClass 都是 BootstrapLauncher）
  const detected = detectLoader(merged)
  const stamp: Partial<VersionJson> = {}
  if (!merged.__loader && detected.loader !== 'vanilla' && detected.loader !== 'unknown') {
    stamp.__loader = detected.loader
    if (detected.loaderVersion) stamp.__loaderVersion = detected.loaderVersion
  }
  const selfContained: VersionJson = {
    ...merged,
    ...stamp,
    id: versionId,
    inheritsFrom: undefined,
    __mc: mc,
    libraries: dedupeLibraries(merged.libraries),
    __jar: undefined
  }
  if (!selfContained.mainClass) {
    log.warn(`摊平 ${versionId}：合并后缺少 mainClass，跳过`)
    return { flattened: false, removed: [] }
  }
  delete (selfContained as unknown as Record<string, unknown>).inheritsFrom
  delete (selfContained as unknown as Record<string, unknown>).__jar
  await fsp.writeFile(ownJsonPath, JSON.stringify(selfContained, null, 2), 'utf8')
  log.info(`已摊平 ${versionId}（原继承 ${raw.inheritsFrom}），jar ${path.basename(sourceJar || ownJar)}`)

  // 3) 清理不再被引用的祖先目录
  const removed: string[] = []
  let parentId: string | undefined = raw.inheritsFrom
  const seen = new Set<string>()
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const parentDir = versionDir(gameDir, parentId)
    const parentJson: VersionJson | null = readJson<VersionJson>(
      path.join(parentDir, `${parentId}.json`)
    )
    const stillUsed = childrenMap(gp.versions).get(parentId) ?? []
    const hasContent = CONTENT_MARKERS.some((m) => fs.existsSync(path.join(parentDir, m)))
    if (!parentJson || stillUsed.length > 0 || hasContent || !fs.existsSync(parentDir)) break
    try {
      await fsp.rm(parentDir, { recursive: true, force: true })
      removed.push(parentId)
      log.info(`已删除被合并的基础版本目录 ${parentId}（jar 已复制进 ${versionId}）`)
    } catch (e) {
      log.warn(`删除基础版本目录失败 ${parentId}`, String(e))
      break
    }
    parentId = parentJson.inheritsFrom
  }
  return { flattened: true, removed }
}

/** 单个版本安装完成后调用：只摊平这一条链 */
export async function flattenAfterInstall(gameDir: string, versionId: string): Promise<string[]> {
  try {
    const r = await flattenVersion(gameDir, versionId)
    return r.removed
  } catch (e) {
    log.warn(`摊平 ${versionId} 失败`, String(e))
    return []
  }
}

/** 启动时收尾：把历史上带 inheritsFrom 的版本一起摊平 */
export async function flattenAll(gameDir: string): Promise<string[]> {
  const gp = gamePaths(gameDir)
  if (!fs.existsSync(gp.versions)) return []
  const removed: string[] = []
  for (let pass = 0; pass < 6; pass++) {
    let changed = false
    for (const ent of fs.readdirSync(gp.versions, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const json = readJson<VersionJson>(path.join(gp.versions, ent.name, `${ent.name}.json`))
      if (!json?.inheritsFrom) continue
      const r = await flattenVersion(gameDir, ent.name)
      if (r.flattened) changed = true
      removed.push(...r.removed)
    }
    if (!changed) break
  }
  return removed
}
