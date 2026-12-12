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

function rmrf(p: string): number {
  const { size } = dirSize(p)
  try {
    fs.rmSync(p, { recursive: true, force: true })
    return size
  } catch (e) {
    log.warn('删除缓存失败', p, String(e))
    return 0
  }
}

/**
 * 清理指定目录：手动清理就是把选中的目录整个清空（tmp 里的整合包原包也一并删），
 * 清完把目录重建好，路径还在。返回释放的字节数与每个目录的明细。
 */
export function cleanCache(keys: CacheKey[]): { freed: number; detail: { key: CacheKey; freed: number }[] } {
  const detail: { key: CacheKey; freed: number }[] = []
  for (const key of keys) {
    const dir = cacheDir(key)
    const freed = rmrf(dir)
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* 忽略 */
    }
    detail.push({ key, freed })
    if (freed > 0) log.info(`缓存已清理 ${key}：${(freed / 1048576).toFixed(1)}MB`)
  }
  return { freed: detail.reduce((s, d) => s + d.freed, 0), detail }
}

/**
 * 启动时自动清理（背景执行，不阻塞窗口），每次启动都清一遍，范围固定：
 * 1. tmp 里所有整合包解压目录（安装中断留下的）；
 * 2. natives 里所有目录（每次启动游戏都会新建一份，这里清的是之前留下的）；
 * 3. update 目录整棵树（更新助手自解压出来的整份程序），只留 apply-update.log。
 * 可复用的整合包原包、安装器缓存不在范围内。
 */
export function sweepLaunchCaches(): void {
  // 1. 旧的整合包解压目录
  const tmpDir = cacheDir('tmp')
  try {
    for (const e of fs.readdirSync(tmpDir, { withFileTypes: true })) {
      if (!e.isDirectory() || !EXTRACT_DIR.test(e.name)) continue
      const full = path.join(tmpDir, e.name)
      try {
        const { size } = dirSize(full)
        fs.rmSync(full, { recursive: true, force: true })
        log.info(`清理整合包解压目录 ${e.name}（${(size / 1048576).toFixed(1)}MB）`)
      } catch {
        /* 正在被其它进程使用，下次再说 */
      }
    }
  } catch {
    /* tmp 不存在 */
  }

  // 2. natives
  const nativesDir = path.join(launcherDataDirSafe(), 'natives')
  try {
    for (const e of fs.readdirSync(nativesDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const full = path.join(nativesDir, e.name)
      try {
        const { size } = dirSize(full)
        fs.rmSync(full, { recursive: true, force: true })
        log.info(`清理 natives ${e.name}（${(size / 1048576).toFixed(1)}MB）`)
      } catch {
        /* 忽略 */
      }
    }
  } catch {
    /* natives 不存在 */
  }

  // 3. update 整棵树
  const updateDir = path.join(launcherDataDirSafe(), 'update')
  try {
    for (const e of fs.readdirSync(updateDir, { withFileTypes: true })) {
      if (e.name === 'apply-update.log') continue
      const full = path.join(updateDir, e.name)
      try {
        if (e.isDirectory()) {
          const { size } = dirSize(full)
          fs.rmSync(full, { recursive: true, force: true })
          if (size > 0) log.info(`清理更新残留 ${e.name}（${(size / 1048576).toFixed(1)}MB）`)
        } else if (/\.(exe|cmd|ps1|tmp|zip)$/i.test(e.name)) {
          fs.rmSync(full, { force: true })
        }
      } catch {
        /* 被占用就下次再清 */
      }
    }
  } catch {
    /* update 不存在 */
  }
}
