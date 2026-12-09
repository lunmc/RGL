import fs from 'node:fs'
import path from 'node:path'

/**
 * 实例 → MC 版本的解析。
 *
 * 摊平（单文件夹实例）之后 json 里已经没有 inheritsFrom 了，
 * 光看 id 也不行（`fabric-loader-0.20.1-26.3`、`LabyMod-50.7-1.21.10`）。
 * 所以三路兜底：json 里的 `__mc` → 继承链 → 命名约定。
 */

/** 从实例 id 里猜 MC 版本 */
export function mcFromId(id: string): string | undefined {
  const patterns: RegExp[] = [
    /^fabric-loader-[\d.]+-(.+)$/,
    /^quilt-loader-[\d.]+-(.+)$/,
    /^forge-[\d.]+-(.+)$/,
    /^neoforge-[\d.]+-(.+)$/,
    /^(.+)-forge-[\d.]+$/,
    /^(.+)-neoforge-[\d.]+$/,
    /^LabyMod-[\d.]+-(.+)$/,
    /^(.+?)-OptiFine_/,
    /^(.+?)-fabric-[a-z]+$/i
  ]
  for (const re of patterns) {
    const m = id.match(re)
    if (m?.[1]) return m[1]
  }
  // NeoForge 的实例 id 是 neoforge-<版本>，版本号前两段就是 MC：26.3.0.119 → 26.3、21.1.209 → 1.21.1
  const nf = id.match(/^neoforge-(\d+)\.(\d+)[.\-]/)
  if (nf) {
    const major = Number(nf[1])
    return major >= 24 ? `${nf[1]}.${nf[2]}` : `1.${nf[1]}.${nf[2]}`
  }
  // 原版实例本身就是 MC 版本号（26.3 / 1.20.1 / 1.21）
  if (/^\d+\.\d+(\.\d+)?$/.test(id)) return id
  return undefined
}

/** 顺着 inheritsFrom 链找到真正的 MC 版本 */
export function resolveMcVersion(
  raw: { __mc?: string; inheritsFrom?: string },
  id: string,
  versionsRoot: string
): string | undefined {
  if (raw.__mc) return raw.__mc
  let cur: { inheritsFrom?: string; __mc?: string } = raw
  let curId = id
  for (let i = 0; i < 5; i++) {
    if (!cur.inheritsFrom) break
    curId = cur.inheritsFrom
    try {
      cur = JSON.parse(fs.readFileSync(path.join(versionsRoot, curId, `${curId}.json`), 'utf8'))
    } catch {
      break
    }
    if (cur.__mc) return cur.__mc
  }
  return mcFromId(curId) ?? mcFromId(id)
}
