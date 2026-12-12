import fs from 'node:fs'
import path from 'node:path'
import { launcherDataDirSafe } from '../paths'
import { log } from '../log'

/**
 * 启动器缓存目录：设置页「缓存与清理」里能看大小、能按目录清理。
 *
 * - tmp：整合包安装用的临时区。整包（cf-pack-*.zip / *.mrpack）是可复用缓存，
 *   解压出来的 cf-<时间戳> / mrpack-<时间戳> 是纯临时文件，启动时自动清。
 * - installers：Forge / NeoForge 安装器 jar，装过一次后续同版本直接复用。
 * - optifine：OptiFine 安装器 jar，同样是复用缓存。
 *
 * 手动清理（设置页）会把选中的目录整个清空。
 */
export type CacheKey = 'tmp' | 'installers' | 'optifine'

export interface CacheStat {
  key: CacheKey
  label: string
  desc: string
  dir: string
  /** 字节 */
  size: number
  /** 文件数 */
  files: number
}

const LABELS: Record<CacheKey, { label: string; desc: string }> = {
  tmp: {
    label: '临时目录（整合包安装）',
    desc: '整合包下载的原包与解压出来的安装源。手动清理会清空整个目录（含已下载的原包）；启动时会自动清掉解压目录，原包保留。'
  },
  installers: {
    label: '加载器安装器缓存',
    desc: 'Forge / NeoForge 安装器 jar。留着的话重装同版本不用再下载；手动清理后下次安装会重新拉取。'
  },
  optifine: {
    label: 'OptiFine 安装器缓存',
    desc: 'OptiFine 各版本安装器 jar。手动清理后下次装 OptiFine 需要重新下载。'
  }
}

export function cacheDir(key: CacheKey): string {
  return path.join(launcherDataDirSafe(), key)
}

function dirSize(dir: string): { size: number; files: number } {
  let size = 0
  let files = 0
  const walk = (p: string): void => {
    let ents: fs.Dirent[]
    try {
      ents = fs.readdirSync(p, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const full = path.join(p, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        try {
          size += fs.statSync(full).size
          files++
        } catch {
          /* 文件刚好被删掉，忽略 */
        }
      }
    }
  }
  walk(dir)
  return { size, files }
}

export function cacheStats(): CacheStat[] {
  const keys: CacheKey[] = ['tmp', 'installers', 'optifine']
  return keys.map((key) => {
    const dir = cacheDir(key)
    const { size, files } = dirSize(dir)
    return { key, label: LABELS[key].label, desc: LABELS[key].desc, dir, size, files }
  })
}

/** 解压目录：cf-<时间戳> / mrpack-<时间戳>，只有这种才在清理时删掉 */
const EXTRACT_DIR = /^(cf|mrpack)-\d+$/

/**
 * 清理指定目录：手动清理就是把选中的目录整个清空（tmp 里的整合包原包也一并删），
 * 清完把目录重建好，路径还在。返回释放的字节数与每个目录的明细。
 */
export async function cleanCache(keys: CacheKey[]): Promise<{
  freed: number
  detail: { key: CacheKey; freed: number }[]
}> {
  const detail: { key: CacheKey; freed: number }[] = []
  for (const key of keys) {
    const dir = cacheDir(key)
    const r = await rmTree(dir)
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* 忽略 */
    }
    detail.push({ key, freed: r.freed })
    if (r.freed > 0) log.info(`缓存已清理 ${key}：${(r.freed / 1048576).toFixed(1)}MB`)
    if (!r.ok) log.warn(`缓存目录未清干净：${dir}`)
  }
  return { freed: detail.reduce((s, d) => s + d.freed, 0), detail }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 删一个文件或整棵目录，带重试：更新助手刚退出时文件可能还被系统占用几百毫秒。
 * 返回释放的字节数与是否删干净。
 */
async function rmTree(p: string, tries = 4): Promise<{ freed: number; ok: boolean }> {
  if (!fs.existsSync(p)) return { freed: 0, ok: true }
  let size = 0
  try {
    size = fs.statSync(p).isDirectory() ? dirSize(p).size : fs.statSync(p).size
  } catch {
    size = 0
  }
  for (let i = 0; i < tries; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    } catch (e) {
      if (i === tries - 1) log.warn('删除失败（文件被占用）', p, String(e).slice(0, 160))
    }
    if (!fs.existsSync(p)) return { freed: size, ok: true }
    // 没删干净一般是还有句柄没放，等一会儿再试
    await sleep(250 * (i + 1))
  }
  return { freed: 0, ok: false }
}

/**
 * 清 update 目录里的更新残留（助手自解压出来的整份程序、下载的更新包），只留 apply-update.log。
 * 更新流程刚结束时这些文件常被占用，所以单独暴露成函数，启动后可以隔几秒再补几刀。
 * 返回释放的字节数。
 */
export async function sweepUpdateLeftovers(): Promise<number> {
  const updateDir = path.join(launcherDataDirSafe(), 'update')
  let names: string[] = []
  try {
    names = fs.readdirSync(updateDir)
  } catch {
    return 0
  }
  let freed = 0
  for (const name of names) {
    if (name === 'apply-update.log') continue
    const full = path.join(updateDir, name)
    const r = await rmTree(full)
    freed += r.freed
    if (r.ok && r.freed > 0) log.info(`清理更新残留 ${name}（${(r.freed / 1048576).toFixed(1)}MB）`)
    else if (!r.ok) log.warn(`更新残留暂时删不掉：${name}，稍后重试`)
  }
  return freed
}

/**
 * update 目录里还有没有残留（apply-update.log 不算）。用于决定要不要继续重试。
 */
export function hasUpdateLeftovers(): boolean {
  const updateDir = path.join(launcherDataDirSafe(), 'update')
  try {
    return fs.readdirSync(updateDir).some((n) => n !== 'apply-update.log')
  } catch {
    return false
  }
}

/**
 * 启动时自动清理（背景执行，不阻塞窗口），每次启动都清一遍，范围固定：
 * 1. tmp 里所有整合包解压目录（安装中断留下的）；
 * 2. natives 里所有目录（每次启动游戏都会新建一份，这里清的是之前留下的）；
 * 3. update 目录整棵树，只留 apply-update.log。
 * 可复用的整合包原包、安装器缓存不在范围内。
 */
export async function sweepLaunchCaches(): Promise<void> {
  // 1. 旧的整合包解压目录
  const tmpDir = cacheDir('tmp')
  let tmpNames: string[] = []
  try {
    tmpNames = fs.readdirSync(tmpDir)
  } catch {
    tmpNames = []
  }
  for (const name of tmpNames) {
    if (!EXTRACT_DIR.test(name)) continue
    const r = await rmTree(path.join(tmpDir, name))
    if (r.ok && r.freed > 0) log.info(`清理整合包解压目录 ${name}（${(r.freed / 1048576).toFixed(1)}MB）`)
  }

  // 2. natives
  const nativesDir = path.join(launcherDataDirSafe(), 'natives')
  let nativesNames: string[] = []
  try {
    nativesNames = fs.readdirSync(nativesDir)
  } catch {
    nativesNames = []
  }
  for (const name of nativesNames) {
    const full = path.join(nativesDir, name)
    let isDir = false
    try {
      isDir = fs.statSync(full).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) continue
    const r = await rmTree(full)
    if (r.ok && r.freed > 0) log.info(`清理 natives ${name}（${(r.freed / 1048576).toFixed(1)}MB）`)
  }

  // 3. update 整棵树
  await sweepUpdateLeftovers()
}
