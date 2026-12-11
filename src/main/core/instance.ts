import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ensureDir, gamePaths, instanceDir } from '../paths'
import { store } from '../store'
import { log } from '../log'
import { cleanInstanceName, INSTANCE_NAME_RE, instanceNameError } from '../../shared/instanceName'

export { INSTANCE_NAME_RE }

/**
 * 完整实例模型
 *
 * 隔离后的实例目录就是 `<gameDir>/versions/<版本>`：版本 json / jar / natives 与
 * mods / saves / config / options.txt 共处一个文件夹，启动时 `--gameDir` 指向它。
 * 模组、存档、配置的所有读写都通过 contentDirFor() 落到这个文件夹里。
 */

/** 属于“版本本体”的文件/目录，切回全局目录时不能搬走 */
const VERSION_OWN_FILES = ['natives']

function isVersionOwn(versionId: string, name: string): boolean {
  return (
    name === `${versionId}.json` ||
    name === `${versionId}.jar` ||
    VERSION_OWN_FILES.includes(name)
  )
}

/** 解析某个版本对应的内容目录（模组/存档/config 所在处） */
export function contentDirFor(versionId: string, override?: string): string {
  if (override) return override
  // 隔离开关默认开启；只有用户显式关掉的实例才回到游戏根目录共享 mods/saves/config
  if (store.settings.isolatedInstances?.[versionId] === false) return store.settings.gameDir
  return instanceDir(store.settings.gameDir, versionId)
}

/** 该版本「应有的」实例目录（不论当前是否隔离） */
export function instancePathFor(versionId: string): string {
  return instanceDir(store.settings.gameDir, versionId)
}

/** 递归合并目录：目标已存在的文件保留，源目录只剩空壳时删掉 */
async function mergeInto(src: string, dst: string, versionId?: string): Promise<number> {
  if (!fs.existsSync(src)) return 0
  let moved = 0
  await fsp.mkdir(dst, { recursive: true })
  for (const ent of await fsp.readdir(src, { withFileTypes: true })) {
    if (versionId && isVersionOwn(versionId, ent.name)) continue
    const from = path.join(src, ent.name)
    const to = path.join(dst, ent.name)
    if (ent.isDirectory()) {
      moved += await mergeInto(from, to, versionId)
    } else if (!fs.existsSync(to)) {
      try {
        await fsp.rename(from, to)
      } catch {
        await fsp.copyFile(from, to)
        await fsp.rm(from, { force: true })
      }
      moved++
    }
  }
  try {
    if ((await fsp.readdir(src)).length === 0) await fsp.rmdir(src)
  } catch {
    /* 源目录非空（有冲突文件）就留着 */
  }
  return moved
}

/** 新建一个「实例版本」：只写一个继承父版本的 json，本体仍在父版本目录里 */
export function createInstanceVersion(gameDir: string, instanceId: string, parentId: string): string {
  const dir = instanceDir(gameDir, instanceId)
  ensureDir(dir)
  const jsonPath = path.join(dir, `${instanceId}.json`)
  if (!fs.existsSync(jsonPath)) {
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({ id: instanceId, inheritsFrom: parentId, type: 'release', __instance: true }, null, 2),
      'utf8'
    )
  }
  return dir
}

/** 生成不冲突的实例版本号（整合包用包名当实例名） */
export function uniqueInstanceId(gameDir: string, base: string): string {
  const versionsRoot = gamePaths(gameDir).versions
  const clean = (base || 'instance').trim() || 'instance'
  let id = clean
  let i = 2
  while (fs.existsSync(path.join(versionsRoot, id, `${id}.json`))) {
    id = `${clean}-${i++}`
  }
  return id
}

/**
 * 版本隔离（默认为开，可以按实例关掉）
 *
 * 开：内容目录 = <gameDir>/versions/<版本>（完整实例，mods/saves/config 都在这）
 * 关：内容目录回到游戏根目录，和所有「未隔离」的版本共用 mods/saves/config
 *
 * 关闭时不动已有文件（原地保留，重新打开就能看到），只切目录指针。
 */
export async function setIsolated(versionId: string, on: boolean): Promise<void> {
  const s = store.settings
  if (!on) {
    if (s.isolatedInstances?.[versionId] === false) return
    store.patchSettings({ isolatedInstances: { ...s.isolatedInstances, [versionId]: false } })
    log.info(`已关闭版本隔离 ${versionId}：内容目录改为游戏根目录 ${s.gameDir}`)
    return
  }

  const target = instanceDir(s.gameDir, versionId)
  ensureDir(target)

  // 1) 旧版本把内容放在 instances/<版本>，搬到 versions/<版本>
  const legacy = path.join(s.gameDir, 'instances', versionId)
  if (fs.existsSync(legacy)) {
    const n = await mergeInto(legacy, target)
    log.info(`已迁移旧的隔离目录 ${versionId}：${n} 个文件 → versions/${versionId}`)
  }
  // 2) 历史「自定义内容目录」收回到 versions/<版本>（存量数据不能丢）
  const custom = s.instanceDirs?.[versionId]
  if (custom && path.resolve(custom) !== path.resolve(target) && fs.existsSync(custom)) {
    const n = await mergeInto(custom, target)
    log.info(`已把自定义目录 ${custom} 合并进 versions/${versionId}：${n} 个文件`)
  }

  const isolated = { ...s.isolatedInstances, [versionId]: true }
  const instanceDirs = { ...s.instanceDirs }
  delete instanceDirs[versionId]
  store.patchSettings({ isolatedInstances: isolated, instanceDirs })
}

/** 全局目录下这些子项属于「实例内容」，隔离后应该跟着版本走 */
const GLOBAL_CONTENT = [
  'mods',
  'saves',
  'config',
  'resourcepacks',
  'shaderpacks',
  'screenshots',
  'options.txt',
  'servers.dat'
]

/**
 * 启动时整理实例目录（隔离仍然是默认行为，但不再强制覆盖用户关掉的开关）：
 * 1) 每个版本建好 versions/<版本>；
 * 2) 历史 instances/<版本> 与自定义内容目录并进来；
 * 3) 全局目录里残留的实例内容（mods/saves/config…）在只有一个未隔离版本时搬过去；
 * 4) 没有开关记录的版本默认标记为隔离，显式关掉的保持关闭。
 */
export async function ensureAllInstances(): Promise<void> {
  const s = store.settings
  const root = gamePaths(s.gameDir).versions
  if (!fs.existsSync(root)) return

  const ids = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, `${d.name}.json`)))
    .map((d) => d.name)
  if (!ids.length) return

  const pending: string[] = []
  for (const id of ids) {
    if (s.isolatedInstances?.[id] === false) {
      pending.push(id)
      continue
    }
    const target = instanceDir(s.gameDir, id)
    ensureDir(target)
    if (!s.isolatedInstances?.[id]) pending.push(id)
    const legacy = path.join(s.gameDir, 'instances', id)
    if (fs.existsSync(legacy)) {
      const n = await mergeInto(legacy, target)
      log.info(`启动迁移 ${id}：${n} 个文件 → versions/${id}`)
    }
    const custom = s.instanceDirs?.[id]
    if (custom && path.resolve(custom) !== path.resolve(target) && fs.existsSync(custom)) {
      const n = await mergeInto(custom, target)
      log.info(`启动收拢自定义目录 ${custom} → versions/${id}：${n} 个文件`)
    }
  }

  // 全局目录里的历史内容只能归属一个实例；有实例显式关掉隔离时，这些内容本来就归它们用，不动
  const anyOff = ids.some((id) => s.isolatedInstances?.[id] === false)
  const leftovers = GLOBAL_CONTENT.filter((name) => fs.existsSync(path.join(s.gameDir, name)))
  if (leftovers.length && !anyOff) {
    if (pending.length === 1) {
      const dest = instanceDir(s.gameDir, pending[0])
      let moved = 0
      for (const name of leftovers) moved += await mergeInto(path.join(s.gameDir, name), path.join(dest, name))
      log.info(`已把全局目录的实例内容搬进 versions/${pending[0]}：${moved} 个文件`)
    } else if (pending.length > 1) {
      log.warn(
        `有 ${pending.length} 个未隔离版本共用全局目录，内容留在原处未搬动：${pending.join(', ')}（${leftovers.join(', ')}）`
      )
    }
  }

  const isolated = { ...s.isolatedInstances }
  for (const id of ids) if (isolated[id] === undefined) isolated[id] = true
  store.patchSettings({ isolatedInstances: isolated, instanceDirs: {} })

  const legacyRoot = path.join(s.gameDir, 'instances')
  try {
    if ((await fsp.readdir(legacyRoot)).length === 0) await fsp.rmdir(legacyRoot)
  } catch {
    /* ignore */
  }
}

/** 实例名规则见 src/shared/instanceName.ts（字母、数字、`.`、`-`、`_`） */

/**
 * 重命名实例：文件夹、json、jar 一起改名，json 里的 id 同步，
 * 隔离/内容目录配置也跟过去。目标已存在时直接报错，不做覆盖。
 */
export async function renameInstance(fromId: string, toId: string): Promise<string> {
  if (fromId === toId) return toId
  const err = instanceNameError(toId)
  if (err) throw new Error(err)
  toId = cleanInstanceName(toId)
  const s = store.settings
  const root = gamePaths(s.gameDir).versions
  const from = path.join(root, fromId)
  const to = path.join(root, toId)
  if (!fs.existsSync(from)) throw new Error(`实例不存在：${fromId}`)
  if (fs.existsSync(to)) throw new Error(`实例名已被占用：${toId}`)

  await fsp.rename(from, to)
  // json / jar 文件名跟着版本号走
  for (const ext of ['json', 'jar']) {
    const oldFile = path.join(to, `${fromId}.${ext}`)
    const newFile = path.join(to, `${toId}.${ext}`)
    if (fs.existsSync(oldFile)) await fsp.rename(oldFile, newFile)
  }
  const jsonPath = path.join(to, `${toId}.json`)
  if (fs.existsSync(jsonPath)) {
    try {
      const data = JSON.parse(await fsp.readFile(jsonPath, 'utf8'))
      data.id = toId
      await fsp.writeFile(jsonPath, JSON.stringify(data, null, 2), 'utf8')
    } catch (e) {
      log.warn(`重命名实例 ${fromId} -> ${toId}：改写 json 失败`, String(e))
    }
  }

  const isolated = { ...(s.isolatedInstances ?? {}) }
  if (isolated[fromId] !== undefined) {
    isolated[toId] = isolated[fromId]
    delete isolated[fromId]
  }
  const instanceDirs = { ...(s.instanceDirs ?? {}) }
  if (instanceDirs[fromId]) {
    instanceDirs[toId] = path.join(root, toId)
    delete instanceDirs[fromId]
  }
  store.patchSettings({ isolatedInstances: isolated, instanceDirs })
  log.info(`实例已重命名：${fromId} -> ${toId}`)
  return toId
}

/** 当前版本的隔离状态与内容目录 */
export function isolationInfo(versionId: string): { isolated: boolean; custom: boolean; dir: string } {
  const isolated = store.settings.isolatedInstances?.[versionId] !== false
  return {
    isolated,
    custom: false,
    dir: contentDirFor(versionId)
  }
}

export function globalPaths(): ReturnType<typeof gamePaths> {
  return gamePaths(store.settings.gameDir)
}
