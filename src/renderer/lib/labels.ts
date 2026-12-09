/** 版本加载器的展示名 */
export const LOADER_LABEL: Record<string, string> = {
  vanilla: '原版',
  fabric: 'Fabric',
  quilt: 'Quilt',
  forge: 'Forge',
  neoforge: 'NeoForge',
  optifine: 'OptiFine',
  labymod: 'LabyMod',
  unknown: '其它'
}

export function loaderLabel(loader: string): string {
  return LOADER_LABEL[loader] ?? loader
}

/**
 * 拆出「被其它版本继承的基础版本」。
 * 例：装了 Forge 后 versions 里同时有 26.3 与 26.3-forge-66.1.9，
 * 26.3 只是给 Forge 提供 jar，列表上没必要再单独占一行（PCL2/HMCL 也是这个显示逻辑）。
 */
export function splitBaseVersions<T extends { id: string; inheritedFrom?: string }>(
  versions: T[]
): { playable: T[]; bases: T[] } {
  const parents = new Set(versions.map((v) => v.inheritedFrom).filter(Boolean) as string[])
  const bases = versions.filter((v) => parents.has(v.id))
  const playable = versions.filter((v) => !parents.has(v.id))
  return { playable, bases }
}
