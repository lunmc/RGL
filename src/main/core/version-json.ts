/**
 * Mojang 版本 JSON 类型 + 规则(rule)求值 + 库名解析
 */

export interface OsRule {
  name?: 'windows' | 'osx' | 'linux' | (string & {})
  arch?: string
  version?: string
}

export interface Rule {
  action: 'allow' | 'disallow'
  os?: OsRule
  features?: Record<string, boolean>
}

export interface LibraryDownloads {
  artifact?: Artifact
  classifiers?: Record<string, Artifact>
}

export interface Artifact {
  path?: string
  sha1?: string
  size?: number
  url: string
}

export interface Library {
  name: string
  downloads?: LibraryDownloads
  natives?: Record<string, string>
  extract?: { exclude?: string[] }
  rules?: Rule[]
  url?: string
  /** 部分加载器会用到 */
  checksums?: string[]
  clientreq?: boolean
  serverreq?: boolean
}

export interface VersionJson {
  id: string
  type?: string
  inheritsFrom?: string
  mainClass: string
  assetIndex?: { id: string; sha1?: string; size?: number; url: string; totalSize?: number }
  assets?: string
  downloads?: { client?: Artifact; server?: Artifact }
  libraries: Library[]
  javaVersion?: { component: string; majorVersion: number }
  arguments?: { game: (string | { rules?: Rule[]; value: string | string[] })[]; jvm?: (string | { rules?: Rule[]; value: string | string[] })[] }
  minecraftArguments?: string
  logging?: { client?: { argument: string; file: Artifact; type: string } }
  releaseTime?: string
  time?: string
  complianceLevel?: number
  /** 加载器自行附加 */
  __loader?: string
  __loaderVersion?: string
  /** 1.5.2 及更早的 Forge：类已合并进客户端 jar（jar mod） */
  __forgeJarMod?: string
  __jar?: string
  /** 摊平后保留的 MC 版本号（inheritsFrom 被删掉了，靠它认版本） */
  __mc?: string
}

export const OS_NAME = (() => {
  switch (process.platform) {
    case 'win32':
      return 'windows'
    case 'darwin':
      return 'osx'
    default:
      return 'linux'
  }
})()

export function osArch(): string {
  const a = process.arch
  if (a === 'x64') return 'x86_64'
  if (a === 'ia32') return 'x86'
  if (a === 'arm64') return 'arm64'
  return a
}

function featureValue(name: string, features: Record<string, boolean>): boolean {
  return features[name] === true
}

export function ruleAllows(rules: Rule[] | undefined, features: Record<string, boolean> = {}): boolean {
  if (!rules || rules.length === 0) return true
  let allowed = false
  for (const rule of rules) {
    if (!ruleMatches(rule, features)) continue
    allowed = rule.action === 'allow'
  }
  return allowed
}

function ruleMatches(rule: Rule, features: Record<string, boolean>): boolean {
  if (rule.os) {
    if (rule.os.name && rule.os.name !== OS_NAME) return false
    if (rule.os.arch) {
      const arch = rule.os.arch
      const mine = osArch()
      const ok =
        (arch === 'x86' && (mine === 'x86' || mine === 'i386')) ||
        ((arch === 'x86_64' || arch === 'amd64') && (mine === 'x86_64' || mine === 'amd64' || mine === 'x64')) ||
        (arch === 'arm64' && mine === 'arm64')
      if (!ok) return false
    }
  }
  if (rule.features) {
    for (const [k, v] of Object.entries(rule.features)) {
      if (featureValue(k, features) !== v) return false
    }
  }
  return true
}

/** group:artifact:version[:classifier][@ext] */
export interface ParsedLibraryName {
  group: string
  artifact: string
  version: string
  classifier?: string
  ext: string
}

export function parseLibraryName(name: string): ParsedLibraryName {
  let ext = 'jar'
  let body = name
  const at = body.indexOf('@')
  if (at >= 0) {
    ext = body.slice(at + 1)
    body = body.slice(0, at)
  }
  const parts = body.split(':')
  return {
    group: parts[0],
    artifact: parts[1],
    version: parts[2] ?? '',
    classifier: parts[3],
    ext
  }
}

export function libraryPath(name: string): string {
  const p = parseLibraryName(name)
  const file = `${p.artifact}-${p.version}${p.classifier ? '-' + p.classifier : ''}.${p.ext}`
  return `${p.group.replace(/\./g, '/')}/${p.artifact}/${p.version}/${file}`
}

export function libraryMavenUrl(name: string, base = 'https://libraries.minecraft.net/'): string {
  return base + libraryPath(name)
}

/** 合并子版本与父版本（inheritsFrom） */
export function mergeVersionJson(child: VersionJson, parent: VersionJson): VersionJson {
  return {
    ...parent,
    ...child,
    id: child.id,
    inheritsFrom: child.inheritsFrom,
    libraries: [...(parent.libraries ?? []), ...(child.libraries ?? [])],
    mainClass: child.mainClass || parent.mainClass,
    assetIndex: child.assetIndex ?? parent.assetIndex,
    assets: child.assets ?? parent.assets,
    downloads: { ...(parent.downloads ?? {}), ...(child.downloads ?? {}) },
    arguments: mergeArguments(parent.arguments, child.arguments),
    minecraftArguments: child.minecraftArguments ?? parent.minecraftArguments,
    javaVersion: child.javaVersion ?? parent.javaVersion,
    logging: child.logging ?? parent.logging,
    __jar: child.__jar
  }
}

/** 加载器版本通常只提供增量参数，父版本参数应保留 */
function mergeArguments(
  parent?: VersionJson['arguments'],
  child?: VersionJson['arguments']
): VersionJson['arguments'] {
  if (!parent) return child
  if (!child) return parent
  return {
    game: [...(parent.game ?? []), ...(child.game ?? [])],
    jvm: [...(parent.jvm ?? []), ...(child.jvm ?? [])]
  }
}

/** 展开 game/jvm 参数中的规则对象 */
export function expandArguments(
  args: (string | { rules?: Rule[]; value: string | string[] })[] | undefined,
  features: Record<string, boolean>
): string[] {
  if (!args) return []
  const out: string[] = []
  for (const a of args) {
    if (typeof a === 'string') out.push(a)
    else if (ruleAllows(a.rules, features)) {
      if (Array.isArray(a.value)) out.push(...a.value)
      else out.push(a.value)
    }
  }
  return out
}
