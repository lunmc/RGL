import fs from 'node:fs'
import path from 'node:path'
import { launcherDataDirSafe } from '../paths'
import { log } from '../log'

/**
 * 启动器缓存目录：设置页「缓存与清理」里能看大小、能按目录清理。
 *
 * - tmp：整合包安装用的临时区。里面的整包（cf-pack-*.zip / *.mrpack）是可复用缓存，
 *   解压出来的 cf-<时间戳> / mrpack-<时间戳> 才是纯临时文件。
 * - installers：Forge / NeoForge 安装器 jar，装过一次后续同版本直接复用。
 * - optifine：OptiFine 安装器 jar，同样是复用缓存。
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
    desc: '整合包下载的原包与解压出来的安装源。清理会删掉解压目录和下载中的残片，整合包原包保留（下次装同一个包不用重新下载）。'
  },
  installers: {
    label: '加载器安装器缓存',
    desc: 'Forge / NeoForge 安装器 jar。留着的话重装同版本不用再下载；清理后下次安装会重新拉取。'
  },
  optifine: {
    label: 'OptiFine 安装器缓存',
    desc: 'OptiFine 各版本安装器 jar。清理后下次装 OptiFine 需要重新下载。'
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
 * 清理指定目录。tmp 只清临时件（解压目录、.part 残片），整合包原包保留。
 * 返回释放的字节数与每个目录的明细。
 */
export function cleanCache(keys: CacheKey[]): { freed: number; detail: { key: CacheKey; freed: number }[] } {
  const detail: { key: CacheKey; freed: number }[] = []
  for (const key of keys) {
    const dir = cacheDir(key)
    let freed = 0
    if (key === 'tmp') {
      let ents: fs.Dirent[] = []
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        ents = []
      }
      for (const e of ents) {
        const full = path.join(dir, e.name)
        if (e.isDirectory() && EXTRACT_DIR.test(e.name)) freed += rmrf(full)
        else if (e.isFile() && /\.part$/i.test(e.name)) {
          let before = 0
          try {
            before = fs.statSync(full).size
          } catch {
            before = 0
          }
          try {
            fs.rmSync(full, { force: true })
            freed += before
          } catch {
            /* 忽略 */
          }
        }
      }
    } else {
      freed = rmrf(dir)
      try {
        fs.mkdirSync(dir, { recursive: true })
      } catch {
        /* 忽略 */
      }
    }
    detail.push({ key, freed })
    if (freed > 0) log.info(`缓存已清理 ${key}：${(freed / 1048576).toFixed(1)}MB`)
  }
  return { freed: detail.reduce((s, d) => s + d.freed, 0), detail }
}

/**
 * 启动时自动清理（背景执行，不阻塞窗口）：
 * 1. tmp 里超过 7 天的解压目录（安装中断留下的）；
 * 2. natives 里超过 7 天的目录（每次启动游戏都会新建一份，游戏跑着的那份不会过期）；
 * 3. update 目录整棵树（更新助手自解压出来的整份程序），只留 apply-update.log。
 */
export function sweepLaunchCaches(): void {
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000

  // 1. 旧的整合包解压目录
  const tmpDir = cacheDir('tmp')
  try {
    for (const e of fs.readdirSync(tmpDir, { withFileTypes: true })) {
      if (!e.isDirectory() || !EXTRACT_DIR.test(e.name)) continue
      const full = path.join(tmpDir, e.name)
      try {
        if (fs.statSync(full).mtimeMs < weekAgo) {
          const { size } = dirSize(full)
          fs.rmSync(full, { recursive: true, force: true })
          log.info(`清理过期整合包解压目录 ${e.name}（${(size / 1048576).toFixed(1)}MB）`)
        }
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
        if (fs.statSync(full).mtimeMs < weekAgo) {
          const { size } = dirSize(full)
          fs.rmSync(full, { recursive: true, force: true })
          log.info(`清理过期 natives ${e.name}（${(size / 1048576).toFixed(1)}MB）`)
        }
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
