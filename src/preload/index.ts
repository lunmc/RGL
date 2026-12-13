import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  Account,
  CfProjectInfo,
  HidDevice,
  InstalledVersion,
  JavaInfo,
  JavaRuntimeManifest,
  LaunchOptions,
  LogLine,
  ModFile,
  ModSearchResult,
  ModVersionInfo,
  PackFile,
  PackFilterMeta,
  PackSearchQuery,
  PackSearchResult,
  PackSource,
  ExportFormat,
  PackProbe,
  ProgressEvent,
  SaveInfo,
  Settings,
  ApplyUpdateResult,
  UpdateInfo,
  UpdateProgress
} from '../shared/types'

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args) as Promise<T>

const api = {
  settings: {
    get: () => invoke<Settings>('settings:get'),
    set: (patch: Partial<Settings>) => invoke<Settings>('settings:set', patch),
    pickDir: () => invoke<string | null>('settings:pickDir')
  },
  cache: {
    stats: () =>
      invoke<{ key: 'tmp' | 'installers' | 'optifine'; label: string; desc: string; dir: string; size: number; files: number }[]>(
        'cache:stats'
      ),
    clean: (keys: ('tmp' | 'installers' | 'optifine')[]) =>
      invoke<{ freed: number; detail: { key: string; freed: number }[] }>('cache:clean', keys)
  },
  app: {
    openPath: (p: string) => invoke<void>('app:openPath', p),
    openExternal: (url: string) => invoke<void>('app:openExternal', url),
    paths: () => invoke<{ root: string; config: string; defaultGameDir: string }>('app:paths'),
    minimizeToTray: () => invoke<boolean>('app:minimize-to-tray'),
    quit: () => invoke<boolean>('app:quit'),
    show: () => invoke<boolean>('app:show'),
    closeChoice: (action: 'quit' | 'tray', remember: boolean) =>
      invoke<boolean>('app:close-choice', { action, remember }),
    /** 主进程拦截窗口关闭时通知界面弹选择框 */
    onCloseRequest: (cb: (defaultAction: 'quit' | 'tray') => void) => {
      const h = (_e: unknown, a: 'quit' | 'tray'): void => cb(a)
      ipcRenderer.on('app:close-request', h)
      return () => {
        ipcRenderer.removeListener('app:close-request', h)
      }
    }
  },
  /** 通用文件下载（http/https/磁力），进度走左下角下载面板 */
  download: {
    defaultDir: () => invoke<string>('download:default-dir'),
    file: (p: { url: string; dir?: string }) =>
      invoke<{ taskId: string; dir: string }>('download:file', p),
    cancel: (taskId: string) => invoke<boolean>('download:cancel', taskId)
  },
  update: {
    check: (force = false) => invoke<UpdateInfo>('update:check', force),
    version: () => invoke<string>('update:version'),
    apply: () => invoke<ApplyUpdateResult>('update:apply'),
    onProgress: (cb: (p: UpdateProgress) => void) => {
      const h = (_e: unknown, p: UpdateProgress): void => cb(p)
      ipcRenderer.on('update:progress', h)
      return () => {
        ipcRenderer.removeListener('update:progress', h)
      }
    }
  },
  versions: {
    manifest: () => invoke<{ latest: { release: string; snapshot: string }; versions: { id: string; type: string; url: string; time: string; releaseTime: string }[] }>('versions:list-manifest'),
    installed: () => invoke<InstalledVersion[]>('versions:list-installed'),
    installVanilla: (id: string, name?: string) => invoke<string>('versions:install-vanilla', id, name),
    installLoader: (p: { mc: string; loader: 'fabric' | 'quilt' | 'forge' | 'neoforge'; loaderVersion: string; name?: string }) =>
      invoke<string>('versions:install-loader', p),
    loaderVersions: (p: { loader: 'fabric' | 'quilt' | 'forge' | 'neoforge'; mc: string }) =>
      invoke<{ version: string; stable: boolean }[]>('versions:loader-versions', p),
    remove: (id: string) => invoke<boolean>('versions:delete', id),    openFolder: (id: string) => invoke<void>('versions:open-folder', id),
    contentDir: (id: string) => invoke<string>('versions:content-dir', id),
    isolationInfo: (id: string) => invoke<{ isolated: boolean; custom: boolean; dir: string }>('versions:isolation-info', id),
    setIsolated: (id: string, on: boolean) =>
      invoke<{ isolated: boolean; custom: boolean; dir: string }>('versions:set-isolated', id, on),
    /** 体检并补全实例环境（缺失的版本文件 / jar / 依赖库 / 资源） */
    repair: (id: string) => invoke<string>('versions:repair', id),
    optifineVersions: (mc: string) =>
      invoke<{ type: string; patch: string; filename: string; preview: boolean }[]>('versions:optifine-versions', mc),
    installOptifine: (p: { mc: string; type: string; patch: string; filename: string; name?: string }) =>
      invoke<string>('versions:install-optifine', p),
    installForge: (p: {
      mc: string
      loaderVersion: string
      optifine: { type: string; patch: string; filename: string } | null
      name?: string
    }) => invoke<{ versionId: string; optifine: boolean }>('versions:install-forge', p),
    installOptifineMod: (p: {
      mc: string
      targetVersionId: string
      type: string
      patch: string
      filename: string
    }) => invoke<string>('versions:install-optifine-mod', p),
    fabricApiVersions: (p: { mc: string }) =>
      invoke<{ id: string; versionNumber: string; fileSize: number }[]>('versions:fabric-api-versions', p),
    installFabricWithApi: (p: { mc: string; loaderVersion: string; apiVersionId: string | null }) =>
      invoke<string>('versions:install-fabric-with-api', p),
    addonSupport: (p: { mc: string }) =>
      invoke<{
        fabric: boolean
        quilt: boolean
        forge: boolean
        neoforge: boolean
        optifine: boolean
        labymod: boolean
        fabricApi: boolean
        qfapi: boolean
      }>('versions:addon-support', p),
    companionVersions: (p: { kind: 'fabric-api' | 'qfapi'; mc: string }) =>
      invoke<{ id: string; versionNumber: string; fileSize: number }[]>('versions:companion-versions', p),
    installLoaderWithCompanion: (p: {
      mc: string
      loader: 'fabric' | 'quilt'
      loaderVersion: string
      companion: 'fabric-api' | 'qfapi' | null
      companionVersionId: string | null
      name?: string
    }) => invoke<string>('versions:install-loader-with-companion', p),
    labymodDownload: () => invoke<boolean>('versions:labymod-download'),
    labymodVersions: (p: { mc: string }) =>
      invoke<{ channel: 'production' | 'snapshot'; label: string; version: string; mcVersion: string }[]>(
        'versions:labymod-versions',
        p
      ),
    installLabyMod: (p: { mc: string; channel: 'production' | 'snapshot'; name?: string }) =>
      invoke<string>('versions:install-labymod', p)
  },
  accounts: {
    list: () => invoke<{ accounts: Account[]; activeId: string | null }>('accounts:list'),
    addOffline: (name: string) => invoke<Account>('accounts:add-offline', name),
    remove: (id: string) => invoke<boolean>('accounts:remove', id),
    setActive: (id: string) => invoke<boolean>('accounts:set-active', id),
    msStart: () => invoke<{ deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number; message: string }>('accounts:ms-start'),
    msPoll: (deviceCode: string) => invoke<{ status: 'pending' | 'slow' | 'ok'; account?: Account; error?: string }>('accounts:ms-poll', deviceCode),
    msRefresh: (id: string) => invoke<Account>('accounts:ms-refresh', id),
    msLiveLogin: () => invoke<Account>('accounts:ms-live-login'),
    yggdrasilLogin: (p: { server: string; username: string; password: string }) => invoke<Account>('accounts:yggdrasil-login', p),
    probeServer: (server: string) => invoke<{ ok: boolean; message: string; name?: string }>('accounts:probe-server', server)
  },
  java: {
    list: () => invoke<JavaInfo[]>('java:list'),
    runtimes: () => invoke<JavaRuntimeManifest[]>('java:list-runtimes'),
    install: (major: number) => invoke<string>('java:install', major),
    probe: (p: string) => invoke<JavaInfo | null>('java:probe', p),
    managedDir: () => invoke<string>('java:managed-dir')
  },
  launch: {
    start: (opts: LaunchOptions) => invoke<{ pid: number; instanceDir: string }>('launch:start', opts),
    kill: () => invoke<boolean>('launch:kill'),
    preview: (opts: LaunchOptions) => invoke<{ javaPath: string; args: string[]; cwd: string; classpath: string[] }>('launch:preview', opts)
  },
  mods: {
    list: (versionId: string) => invoke<ModFile[]>('mods:list', versionId),
    toggle: (versionId: string, fileName: string) => invoke<string>('mods:toggle', versionId, fileName),
    remove: (versionId: string, fileName: string) => invoke<boolean>('mods:delete', versionId, fileName),
    openFolder: (versionId: string) => invoke<void>('mods:open-folder', versionId),
    search: (p: { query: string; gameVersion?: string; loader?: string; offset?: number }) => invoke<ModSearchResult[]>('mods:search', p),
    searchUnified: (p: PackSearchQuery) =>
      invoke<{ results: PackSearchResult[]; total: number }>('mods:search-unified', p),
    filterMeta: () => invoke<PackFilterMeta>('mods:filter-meta'),
    files: (p: { source: PackSource; projectId: string; gameVersion?: string; loader?: string }) =>
      invoke<PackFile[]>('mods:files', p),
    installCfFile: (p: {
      versionId: string
      fileId: number
      fileName: string
      fileSize?: number
      title?: string
    }) => invoke<{ file: string; title: string; fileName: string; installed: string[]; replaced?: string[]; missing: unknown[] }>(
      'mods:install-cf-file',
      p
    ),
    versions: (p: { projectId: string; gameVersion?: string; loader?: string }) => invoke<ModVersionInfo[]>('mods:versions', p),
    install: (p: {
      versionId: string
      version: ModVersionInfo
      gameVersion?: string
      loader?: string
      projectId?: string
    }) =>
      invoke<{
        file: string
        installed: string[]
        missing: { projectId: string; reason: string }[]
        skippedInstalled?: string[]
        replaced?: string[]
      }>('mods:install', p),
    installCurse: (p: { versionId: string; input: string; gameVersion?: string; loader?: string }) =>
      invoke<{ file: string; title: string; fileName: string; replaced?: string[] }>('mods:install-curse', p),
    /** 中文核对：走 mcmod 查译名，已核对过的条目跳过 */
    checkChinese: (versionId: string) =>
      invoke<{ checked: number; found: number; skipped: number }>('mods:check-chinese', versionId),
    /** 已安装模组的读取进度（整合包几百个模组时用） */
    onProgress: (cb: (p: { versionId: string; done: number; total: number }) => void) => {
      const handler = (_e: unknown, data: { versionId: string; done: number; total: number }): void => cb(data)
      ipcRenderer.on('mods:progress', handler)
      return (): void => {
        ipcRenderer.removeListener('mods:progress', handler)
      }
    },
    /** 中文核对的进度 */
    onChineseProgress: (cb: (p: { versionId: string; done: number; total: number; name: string }) => void) => {
      const handler = (_e: unknown, data: { versionId: string; done: number; total: number; name: string }): void =>
        cb(data)
      ipcRenderer.on('mods:cn-progress', handler)
      return (): void => {
        ipcRenderer.removeListener('mods:cn-progress', handler)
      }
    }
  },
  modpacks: {
    search: (p: PackSearchQuery) => invoke<{ results: PackSearchResult[]; total: number }>('modpacks:search', p),
    filterMeta: () => invoke<PackFilterMeta>('modpacks:filter-meta'),
    files: (p: { source: PackSource; projectId: string; gameVersion?: string }) =>
      invoke<PackFile[]>('modpacks:files', p),
    installCfFile: (p: {
      projectId: string
      fileId: number
      fileName: string
      fileSize?: number
      title?: string
    }) => invoke<string>('modpacks:install-cf-file', p),
    versions: (p: { projectId: string; gameVersion?: string }) => invoke<ModVersionInfo[]>('modpacks:versions', p),
    install: (p: { version: ModVersionInfo }) => invoke<string>('modpacks:install', p),
    installFile: () => invoke<string | null>('modpacks:install-file'),
    installCurse: (p: { input: string; gameVersion?: string }) => invoke<string>('modpacks:install-curse', p),
    /** 选择本地整合包并识别格式（不安装） */
    probeFile: () => invoke<PackProbe | null>('modpacks:probe-file'),
    /** 按磁盘路径识别整合包（拖入文件用；不支持的格式会抛错） */
    probeArchive: (archive: string) => invoke<PackProbe>('modpacks:probe-archive', archive),
    /** 把本地整合包导入成实例；包里没声明版本时用 mc/loader 补齐 */
    importArchive: (p: {
      archive: string
      mc?: string
      loader?: '' | 'forge' | 'neoforge' | 'fabric' | 'quilt'
      loaderVersion?: string
      name?: string
    }) => invoke<string>('modpacks:import', p),
    /** 把实例导出为整合包（弹出保存对话框，取消返回 null） */
    exportInstance: (p: { versionId: string; format: ExportFormat; includeSaves?: boolean; version?: string }) =>
      invoke<string | null>('modpacks:export', p)
  },
  curse: {
    preview: (p: { input: string; kind?: string }) => invoke<CfProjectInfo>('curse:preview', p)
  },
  saves: {
    list: (versionId: string) => invoke<SaveInfo[]>('saves:list', versionId),
    backup: (versionId: string, folder: string) => invoke<string>('saves:backup', versionId, folder),
    remove: (versionId: string, folder: string) => invoke<boolean>('saves:delete', versionId, folder),
    openFolder: (versionId: string, folder?: string) => invoke<void>('saves:open-folder', versionId, folder)
  },
  gamepad: {
    hidDevices: () => invoke<HidDevice[]>('gamepad:hid-devices'),
    hidAvailable: () => invoke<boolean>('gamepad:hid-available'),
    openHid: (p: string) => invoke<{ ok: boolean; message: string }>('gamepad:open-hid', p),
    closeHid: (p: string) => invoke<boolean>('gamepad:close-hid', p),
    readHid: (p: string) => invoke<{ data: string } | null>('gamepad:read-hid', p)
  },
  /** 拖入文件：Electron 33 起 File.path 已移除，必须用 webUtils 换真实路径 */
  drop: {
    /** 取拖入文件的磁盘路径；拿不到返回空串 */
    pathForFile: (file: unknown): string => {
      try {
        return webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]) || ''
      } catch {
        return ''
      }
    }
  },

  onProgress: (cb: (e: ProgressEvent) => void) => {    const handler = (_e: unknown, data: ProgressEvent): void => cb(data)
    ipcRenderer.on('progress', handler)
    return () => ipcRenderer.removeListener('progress', handler)
  },
  onLog: (cb: (line: LogLine | LogLine[]) => void) => {
    const handler = (_e: unknown, data: LogLine | LogLine[]): void => cb(data)
    ipcRenderer.on('launch:log', handler)
    return () => ipcRenderer.removeListener('launch:log', handler)
  }
}

contextBridge.exposeInMainWorld('rgl', api)

export type RglApi = typeof api
