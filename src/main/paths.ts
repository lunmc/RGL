import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 启动器根目录（便携模式的关键）。
 *
 * - 打包成 portable exe 时，electron-builder 的引导程序会把解压目录写进
 *   `PORTABLE_EXECUTABLE_DIR`，那就是用户双击的那个 exe 所在的文件夹；
 * - 装成普通安装版（NSIS）时用它自己的 exe 目录；
 * - 开发态（`electron .`）用工程根目录。
 *
 * 配置、缓存、Java、日志、默认 .minecraft 全部挂在这个目录下，
 * 拷走整个启动器文件夹就能在别的机器上继续用（多端适配）。
 */
export function portableRoot(): string {
  const portable = process.env.PORTABLE_EXECUTABLE_DIR
  if (portable) return portable
  if (app.isPackaged) return path.dirname(process.execPath)
  return app.getAppPath()
}

/** 启动器自身数据目录（配置、缓存、下载的 Java），位于启动器同级 rgl-launcher/rgl */
export function launcherDataDir(): string {
  const dir = path.join(app.getPath('userData'), 'rgl')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 同 launcherDataDir，供 core 模块使用 */
export function launcherDataDirSafe(): string {
  return launcherDataDir()
}

/** 默认游戏目录：启动器同级的 .minecraft（跟着启动器走，不再写死到用户目录） */
export function defaultGameDir(): string {
  if (process.platform === 'darwin') {
    return path.join(portableRoot(), 'minecraft')
  }
  return path.join(portableRoot(), '.minecraft')
}

/** 旧版本的默认游戏目录（%APPDATA%\.minecraft），只在迁移时用到 */
export function legacyDefaultGameDir(): string {
  if (process.platform === 'win32') return path.join(app.getPath('appData'), '.minecraft')
  if (process.platform === 'darwin') return path.join(app.getPath('appData'), 'minecraft')
  return path.join(app.getPath('home'), '.minecraft')
}

/** 旧版本的配置目录（%APPDATA%\rgl-launcher\rgl），只在迁移时用到 */
export function legacyLauncherDataDir(): string {
  return path.join(app.getPath('appData'), 'rgl-launcher', 'rgl')
}

export interface GamePaths {
  root: string
  versions: string
  libraries: string
  assets: string
  indexes: string
  objects: string
  mods: string
  saves: string
  resourcepacks: string
  logs: string
}

export function gamePaths(root: string): GamePaths {
  return {
    root,
    versions: path.join(root, 'versions'),
    libraries: path.join(root, 'libraries'),
    assets: path.join(root, 'assets'),
    indexes: path.join(root, 'assets', 'indexes'),
    objects: path.join(root, 'assets', 'objects'),
    mods: path.join(root, 'mods'),
    saves: path.join(root, 'saves'),
    resourcepacks: path.join(root, 'resourcepacks'),
    logs: path.join(root, 'logs')
  }
}

export function ensureDir(...dirs: string[]): void {
  for (const d of dirs) fs.mkdirSync(d, { recursive: true })
}

/** 版本实例目录：<gameDir>/versions/<版本>，版本文件与存档/模组放在同一个完整文件夹里 */
export function instanceDir(root: string, versionId: string): string {
  return path.join(root, 'versions', versionId)
}

/** 路径展示：能缩成相对启动器根目录的就缩，方便日志和界面跨端阅读 */
export function prettyPath(p: string): string {
  const root = portableRoot()
  const rel = path.relative(root, p)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p
}
