import fs from 'node:fs'
import path from 'node:path'
import { instanceDir, gamePaths } from '../paths'
import { detectLoader } from './install/loaders'
import { loadInstalledVersionJson } from './install/vanilla'
import { resolveMcVersion } from './mc-version'

/**
 * 实例元信息（`versions/<实例>/rgl-instance.json`）
 *
 * 摊平后的实例 json 里已经没有 inheritsFrom，加载器也只能靠 `__loader` 猜。
 * 导出整合包、修复缺失环境、重新安装加载器都需要知道「这个实例原本是什么版本 + 什么加载器」，
 * 所以安装/导入时把这几项固化到一个小文件里。老实例没有这个文件时按 json 反推。
 */
export interface InstanceMeta {
  id: string
  name: string
  mc: string
  loader?: 'vanilla' | 'forge' | 'neoforge' | 'fabric' | 'quilt' | 'optifine' | 'labymod' | 'unknown'
  loaderVersion?: string
  /** 来源：整合包导入时的格式，或 manual/unpacked */
  kind?: string
  sourceName?: string
  createdAt: number
}

export function instanceMetaPath(gameDir: string, id: string): string {
  return path.join(instanceDir(gameDir, id), 'rgl-instance.json')
}

export function writeInstanceMeta(gameDir: string, meta: InstanceMeta): void {
  const file = instanceMetaPath(gameDir, meta.id)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(meta, null, 2), 'utf8')
  } catch {
    /* 元信息写不进去不影响使用 */
  }
}

export function patchInstanceMeta(gameDir: string, id: string, patch: Partial<InstanceMeta>): void {
  const cur = readInstanceMeta(gameDir, id)
  writeInstanceMeta(gameDir, {
    id,
    name: patch.name ?? cur?.name ?? id,
    mc: patch.mc ?? cur?.mc ?? '',
    loader: patch.loader ?? cur?.loader,
    loaderVersion: patch.loaderVersion ?? cur?.loaderVersion,
    kind: patch.kind ?? cur?.kind,
    sourceName: patch.sourceName ?? cur?.sourceName,
    createdAt: cur?.createdAt ?? Date.now()
  })
}

/** 读实例元信息：优先读 rgl-instance.json，老实例按版本 json 反推 */
export function readInstanceMeta(gameDir: string, id: string): InstanceMeta | null {
  const file = instanceMetaPath(gameDir, id)
  if (fs.existsSync(file)) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<InstanceMeta>
      return {
        id,
        name: raw.name || id,
        mc: raw.mc || '',
        loader: raw.loader,
        loaderVersion: raw.loaderVersion,
        kind: raw.kind,
        sourceName: raw.sourceName,
        createdAt: raw.createdAt ?? Date.now()
      }
    } catch {
      /* 落坏了就走反推 */
    }
  }
  const dir = instanceDir(gameDir, id)
  const jsonPath = path.join(dir, `${id}.json`)
  if (!fs.existsSync(jsonPath)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Record<string, unknown>
    const merged = loadInstalledVersionJson(gameDir, id)
    const detected = detectLoader(merged)
    const mc =
      (merged as unknown as { __mc?: string }).__mc ||
      resolveMcVersion(raw as never, id, gamePaths(gameDir).versions) ||
      ''
    return {
      id,
      name: id,
      mc,
      loader: detected.loader as InstanceMeta['loader'],
      loaderVersion: detected.loaderVersion,
      createdAt: Date.now()
    }
  } catch {
    return null
  }
}
