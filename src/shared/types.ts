/**
 * 主进程 <-> 渲染进程 共享类型定义
 */

export interface Settings {
  /** 游戏根目录（.minecraft） */
  gameDir: string
  /** 选择的 Java 路径，null 表示自动检测 */
  javaPath: string | null
  /** 最大内存 (MB) */
  maxMemory: number
  /** 最小内存 (MB) */
  minMemory: number
  /** 额外 JVM 参数（空格分隔） */
  jvmArgs: string
  /** 窗口尺寸 */
  windowWidth: number
  windowHeight: number
  /** 是否全屏启动 */
  fullscreen: boolean
  /** 启动游戏时启动器窗口怎么处理 */
  launchWindowAction: 'keep' | 'minimize' | 'quit'
  /** 关闭启动器时的默认行为 */
  closeAction: 'quit' | 'tray'
  /** 点关闭按钮时先弹窗询问（取消勾选后直接按 closeAction 处理） */
  askOnClose: boolean
  /** 下载源 */
  downloadSource: 'official' | 'bmclapi'
  /** 下载并发数 */
  concurrency: number
  /** 通用文件下载的保存目录（空 = 系统下载文件夹） */
  downloadDir: string
  /** 界面语言 */
  language: 'zh-CN' | 'en-US'
  /** 是否启用手柄导航 */
  gamepadEnabled: boolean
  /** 手柄死区 */
  gamepadDeadzone: number
  /** 手柄重复触发间隔(ms) */
  gamepadRepeatDelay: number
  /** 整合包/模组下载源偏好 */
  modSource: 'modrinth' | 'curseforge'
  /** CurseForge API Key（可选） */
  curseforgeApiKey: string
  /** 微软登录 client id（可填入自建 Azure 应用） */
  msClientId: string
  /** 已安装的整合包隔离目录列表（版本 -> 独立 gameDir 子目录） */
  isolatedInstances: Record<string, boolean>
  /** 版本 -> 内容目录（实例目录，模组/存档/config 所在处） */
  instanceDirs: Record<string, string>
  /** 新安装的版本默认开启隔离 */
  autoIsolateNew: boolean
}

export interface Account {
  id: string
  type: 'offline' | 'microsoft' | 'yggdrasil'
  name: string
  uuid: string
  /** 皮肤/Avatar 地址 */
  avatar?: string
  accessToken?: string
  refreshToken?: string
  /** 微软账号需要过期时间 */
  expiresAt?: number
  /** yggdrasil 服务器地址 */
  authServer?: string
  /** 微软账号的授权方式：live = 内置应用经典授权页，msal = 自建 Azure 应用设备码 */
  authFlow?: 'live' | 'msal'
}

export interface VersionSummary {
  id: string
  type: string
  url: string
  time: string
  releaseTime: string
}

export interface InstalledVersion {
  id: string
  /** 基础版本（当为加载器安装时） */
  inheritedFrom?: string
  /** 这个实例对应的 MC 版本（26.3 / 1.20.1 …），模组搜索、存档、整合包都靠它 */
  mcVersion?: string
  /** 加载器类型 */
  loader: 'vanilla' | 'fabric' | 'quilt' | 'forge' | 'neoforge' | 'optifine' | 'labymod' | 'unknown'
  loaderVersion?: string
  javaMajor?: number
  /** 版本目录的完整路径 */
  dir: string
  /** 最后一次启动时间 */
  lastPlayed?: number
  /** 是否是整合包/手动创建的实例（只继承父版本 json，内容自带一份） */
  instance?: boolean
  /** 图标（base64 或 data uri） */
  icon?: string
}

export interface ProgressEvent {
  taskId: string
  /** 0-1 */
  progress: number
  /** 当前动作描述 */
  message: string
  /** 已完成文件数 */
  current?: number
  total?: number
  /** 当前聚合速度（字节/秒） */
  speed?: number
  /** 正在进行的下载明细：每个文件 / 每个分段用的是哪个源、实际多快 */
  active?: ActiveDownload[]
  status: 'running' | 'done' | 'error' | 'cancelled'
  error?: string
  /** 任务完成时的附加结果 */
  data?: unknown
}

/** 一个正在跑的下载连接（单文件下载，或多通道分段里的一段） */
export interface ActiveDownload {
  /** 显示名：文件名，分段时带「段 3/10」 */
  name: string
  /** 实际在用的源（主机名） */
  host: string
  /** 这条连接已收字节 */
  bytes: number
  /** 这条连接的总字节（未知为 0） */
  total: number
  /** 这条连接的实时速度（字节/秒） */
  speed: number
  /** 是否是多通道分段中的一段 */
  part?: boolean
}

export interface JavaInfo {
  path: string
  version: string
  major: number
  arch: string
  vendor: string
  /** 是否由启动器管理（下载安装） */
  managed: boolean
}

export interface JavaRuntimeManifest {
  major: number
  released: string
  downloadUrl: string
  size: number
  name: string
}

export interface ModFile {
  fileName: string
  path: string
  size: number
  enabled: boolean
  name?: string
  version?: string
  modId?: string
  description?: string
  authors?: string[]
  icon?: string
  loader?: string
  /** 中文核对拿到的中文名（mcmod），没有则为空 */
  cnName?: string
  /** 与列表里其它模组同身份（同 modId）被判为重复，已自动禁用 */
  duplicate?: boolean
  /** 重复时被保留的那一份的文件名 */
  duplicateOf?: string
  /** 该模组一共有几个文件份（含自己），>1 说明有重复 */
  duplicates?: number
}

export interface ModSearchResult {
  id: string
  slug: string
  title: string
  description: string
  iconUrl?: string
  downloads: number
  author: string
  categories: string[]
  versions: string[]
  projectType: string
}

export interface ModVersionInfo {
  id: string
  name: string
  versionNumber: string
  gameVersions: string[]
  loaders: string[]
  downloadUrl: string
  fileName: string
  fileSize: number
  /** 文件校验值（Modrinth 提供时带上，用于分段合并后校验） */
  sha1?: string
  dependencies: { projectId: string; dependencyType: string }[]
  versionType?: string
}

export interface ModpackSearchResult extends ModSearchResult {
  modpackVersions?: string[]
}

/** 整合包来源 */
export type PackSource = 'modrinth' | 'curseforge'

/** 本地整合包压缩包识别出的格式 */
export type PackKind = 'modrinth' | 'curseforge' | 'multimc' | 'atlauncher' | 'plain'

export interface PackProbe {
  archive: string
  kind: PackKind
  name: string
  mc?: string
  loader?: 'forge' | 'neoforge' | 'fabric' | 'quilt'
  loaderVersion?: string
  mods?: number
  /** 包里没有声明 MC 版本，需要用户选版本与加载器 */
  needsVersion: boolean
}

/** 导出方案 */
export type ExportFormat = 'mrpack' | 'curseforge' | 'multimc'

export interface ExportResult {
  path: string
  format: ExportFormat
  mods: number
  /** 写进清单、由客户端自行下载的模组数 */
  declared: number
  /** 直接打进 overrides 的模组数 */
  bundled: number
  note?: string
}

/** 统一整合包搜索结果（Modrinth / CurseForge 合并展示） */
export interface PackSearchResult {
  source: PackSource
  /** Modrinth project_id 或 CurseForge modId */
  id: string
  slug: string
  title: string
  description: string
  iconUrl?: string
  downloads: number
  author: string
  /** 展示用标签（已转成中文可读名称） */
  categories: string[]
  /** 支持的 MC 版本，新的在前 */
  gameVersions: string[]
  /** 支持的加载器（小写） */
  loaders: string[]
  /** 最近更新时间戳 */
  updated: number
  url?: string
}

export type PackSort = 'default' | 'downloads' | 'newest' | 'updated'

export interface PackSearchQuery {
  query: string
  /** 留空表示全部来源 */
  sources?: PackSource[]
  gameVersion?: string
  loader?: string
  /** 标签 key，见 main 侧 PACK_TAGS */
  tag?: string
  sort?: PackSort
  offset?: number
  limit?: number
}

/** 整合包可选文件（跨来源统一结构） */
export interface PackFile {
  source: PackSource
  /** Modrinth project_id / CurseForge modId */
  projectId: string
  id: string
  /** 展示用主标题（版本号或文件名） */
  label: string
  fileName: string
  gameVersions: string[]
  loaders: string[]
  size: number
  date: string
  releaseType?: string
  /** Modrinth 直接安装所需信息 */
  version?: ModVersionInfo
}

export interface PackFilterMeta {
  tags: { key: string; label: string }[]
  loaders: { key: string; label: string }[]
  versions: string[]
}

/** CurseForge 文件（无 Key 查询得到） */
export interface CfFileInfo {
  id: number
  name: string
  display: string
  version: string
  versions: string[]
  size: number
  uploadedAt: string
  releaseType: string
}

/** CurseForge 项目（链接预览） */
export interface CfProjectInfo {
  id: number
  slug: string
  kind: string
  title: string
  summary: string
  thumbnail?: string
  downloads: number
  pageUrl: string
  files: CfFileInfo[]
}

export interface SaveInfo {
  folder: string
  levelName: string
  version: string
  lastPlayed: number
  size: number
  icon?: string
  gameMode?: string
  cheats?: boolean
}

export interface GamepadDevice {
  index: number
  id: string
  mapping: string
  connected: boolean
  /** 归一化后的布局 */
  layout: string
  /** 原始轴/按钮快照（诊断用） */
  axes: number[]
  buttons: { pressed: number; touched: number; value: number }[]
  /** 电量 */
  battery?: number
}

export interface HidDevice {
  path: string
  vendorId: number
  productId: number
  product?: string
  manufacturer?: string
  usagePage?: number
  usage?: number
  interface?: number
  /** 推测的协议族 */
  family: 'xinput' | 'gip' | 'switch' | 'dualshock' | 'dualsense' | 'steamdeck' | 'generic'
}

export interface LaunchOptions {
  versionId: string
  accountId: string
  /** 实例内容目录（不填则用全局 gameDir） */
  instanceDir?: string
  /** 覆盖内存 */
  maxMemory?: number
  /** 全屏 */
  fullscreen?: boolean
  /** 服务器直连 */
  serverAddress?: string
  /** 自定义窗口尺寸 */
  width?: number
  height?: number
}

export interface LogLine {
  stream: 'stdout' | 'stderr' | 'launcher'
  time: number
  text: string
}

export interface TaskResult {
  ok: boolean
  message?: string
  data?: unknown
}

export type IpcChannel =
  | 'settings:get' | 'settings:set' | 'settings:pickDir'
  | 'update:check' | 'update:version' | 'update:apply'
  | 'versions:list-manifest' | 'versions:list-installed' | 'versions:install-vanilla'
  | 'versions:install-loader' | 'versions:delete' | 'versions:open-folder'
  | 'versions:content-dir' | 'versions:set-instance-dir' | 'versions:set-isolated' | 'versions:isolation-info'
  | 'versions:optifine-versions' | 'versions:install-optifine'
  | 'versions:install-forge' | 'versions:install-neoforge'
  | 'accounts:list' | 'accounts:add-offline' | 'accounts:remove' | 'accounts:set-active'
  | 'accounts:ms-start' | 'accounts:ms-poll' | 'accounts:ms-refresh' | 'accounts:ms-live-login' | 'accounts:yggdrasil-login'
  | 'java:list' | 'java:list-runtimes' | 'java:install' | 'java:pick'
  | 'launch:start' | 'launch:kill' | 'launch:log'
  | 'mods:list' | 'mods:toggle' | 'mods:delete' | 'mods:search' | 'mods:versions' | 'mods:install'
  | 'mods:install-curse' | 'modpacks:search' | 'modpacks:versions' | 'modpacks:install'
  | 'modpacks:install-curse' | 'curse:preview'
  | 'saves:list' | 'saves:delete' | 'saves:backup' | 'saves:open-folder'
  | 'gamepad:hid-devices' | 'gamepad:open-hid' | 'gamepad:close-hid' | 'gamepad:read-hid'
  | 'progress' | 'toast'

/* ------------------------------- 启动器更新 ------------------------------- */

export interface ReleaseAsset {
  name: string
  url: string
  size: number
}

export interface UpdateInfo {
  current: string
  latest: string
  tag: string
  hasUpdate: boolean
  title: string
  notes: string
  pageUrl: string
  assets: ReleaseAsset[]
  checkedAt: number
  /** 直接可下载的安装包（优先 .exe，其次 .zip） */
  downloadUrl?: string
  /** 结果来自当天缓存，这次没有发网络请求 */
  fromCache?: boolean
}

/** 自动更新进度（主进程 → 渲染进程） */
export interface UpdateProgress {
  phase: 'download' | 'replace'
  received: number
  total: number
  percent: number
}

export interface ApplyUpdateResult {
  restarted: boolean
  message: string
}
