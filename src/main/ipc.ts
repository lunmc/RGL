import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import type {
  Account,
  InstalledVersion,
  JavaInfo,
  JavaRuntimeManifest,
  LaunchOptions,
  LogLine,
  ModFile,
  ModSearchResult,
  ModVersionInfo,
  PackSearchQuery,
  PackSource,
  ProgressEvent,
  SaveInfo,
  Settings
} from '../shared/types'
import { store } from './store'
import { applyUpdate, checkUpdate } from './core/update'
import { cacheStats, cleanCache, type CacheKey } from './core/cache'
import { gamePaths, ensureDir, launcherDataDirSafe, defaultGameDir, portableRoot } from './paths'
import { log } from './log'
import {
  FABRIC_API_PROJECT,
  deleteVersion,
  installFabricWithApi,
  installLoader,
  installLoaderWithCompanion,
  installForgeWithOptifine,
  installOptifineIntoInstance,
  installOptifineVersion,
  installVanilla,
  listCompanionVersions,
  listInstalledVersions
} from './core/install'
import { addonSupport, CompanionKind, LABY_DOWNLOAD_URL } from './core/install/addons'
import { installLabyMod, listLabyModBuilds } from './core/install/labymod'
import { listOptifineVersions } from './core/install/optifine'
import { getVersionManifest } from './core/install/vanilla'
import { listForgeVersions, listLoaderVersions, listNeoForgeVersions } from './core/install/loaders'
import { detectJavas, installRuntime, listRuntimes, managedJavaDir, probeJava } from './core/java'
import { createOfflineAccount } from './core/auth/offline'
import { pollDeviceCode, refreshMicrosoft, startDeviceCode } from './core/auth/microsoft'
import { yggdrasilLogin, probeServer } from './core/auth/yggdrasil'
import { liveInteractiveLogin } from './core/auth/microsoft-live'
import { buildLaunchCommand, killGame, launch } from './core/launch'
import { contentDirFor, isolationInfo, renameInstance, setIsolated } from './core/instance'
import { checkModChineseNames, commitModFile, deleteMod, listMods, modsDirFor, toggleMod } from './core/mods'
import { downloadVersionTo, installWithDependencies, listProjectVersions, searchProjects } from './core/modrinth'
import { defaultExportName, exportInstance, importPack, probePack, type ExportFormat } from './core/packio'
import { ensureInstanceEnvironment, type RepairProgress } from './core/repair'
import { listPackFiles, listModFiles, modFilterMeta, packFilterMeta, searchModsUnified, searchPacks } from './core/pack-search'
import { cfFileUrls, getCfProject, parseCurseRef, pickCfFile, searchCfMods } from './core/curseforge'
import { backupSave, deleteSave, listSaves, savesDir } from './core/saves'
import { closeHid, hidAvailable, listHidDevices, openHid, readHid } from './core/gamepad-hid'
import { Downloader, downloadConcurrency, downloadFile } from './core/downloader'
import { applyLaunchWindowAction, hideToTray, markQuitting, quitApp, showMain } from './window'
import { cancelFileDownload, defaultDownloadDir, downloadAny } from './core/filedl'

function send(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload)
  }
}

/** 游戏原始日志完整写文件；界面只保留可读内容，去掉 log4j XML 外壳 */
function cleanLaunchLog(line: LogLine): LogLine | null {
  if (line.stream === 'launcher') return line
  let text = line.text.replace(/\r$/, '')
  const cdata = text.match(/<!\[CDATA\[([\s\S]*?)\]\]>/)
  if (cdata) text = cdata[1]
  else if (/^\s*<\/?log4j:/.test(text)) return null
  else text = text.replace(/<\/?log4j:[^>]+>/g, '')
  if (!text.trim()) return null
  return { ...line, text }
}

/**
 * 日志限流 + 连续重复折叠。每个 IPC 携带一批日志，渲染进程每批只更新一次，
 * 防止高频警告把 UI 队列塞满，游戏退出后还继续播放几分钟前的消息。
 */
function createLaunchLogSink(): { push: (line: LogLine) => void; stop: () => void } {
  let queue: LogLine[] = []
  let timer: NodeJS.Timeout | null = null
  let stopped = false
  let lastText = ''
  let lastAt = 0
  let repeats = 0
  let dropped = 0

  const flush = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!queue.length && !dropped) return
    const out = queue
    queue = []
    if (dropped) {
      out.push({
        stream: 'launcher',
        time: Date.now(),
        text: `日志产生过快，界面已省略 ${dropped} 条；完整原文见 logs/rgl-latest.log`
      })
      dropped = 0
    }
    send('launch:log', out)
  }

  const enqueue = (line: LogLine): void => {
    if (queue.length >= 200) {
      dropped += queue.length - 99
      queue = queue.slice(-99)
    }
    queue.push(line)
    if (!timer) timer = setTimeout(flush, 120)
  }

  return {
    push: (line) => {
      if (stopped) return
      const cleaned = cleanLaunchLog(line)
      if (!cleaned) return
      const now = Date.now()
      if (cleaned.stream !== 'launcher' && cleaned.text === lastText && now - lastAt < 3000) {
        repeats++
        return
      }
      if (repeats) {
        enqueue({ stream: 'launcher', time: now, text: `上一条相同日志已折叠 ${repeats} 次` })
        repeats = 0
      }
      lastText = cleaned.text
      lastAt = now
      enqueue(cleaned)
      if (cleaned.stream === 'launcher' && /游戏进程已退出|启动失败/.test(cleaned.text)) flush()
    },
    stop: () => {
      if (stopped) return
      stopped = true
      if (repeats) {
        enqueue({ stream: 'launcher', time: Date.now(), text: `上一条相同日志已折叠 ${repeats} 次` })
        repeats = 0
      }
      flush()
    }
  }
}

let activeLaunchLogSink: ReturnType<typeof createLaunchLogSink> | null = null

let taskSeq = 0

/** 新装版本一律成为完整实例：模组/存档/配置落在 versions/<版本> 这个目录里 */
async function applyIsolationDefault(versionId: string): Promise<void> {
  try {
    await setIsolated(versionId, true)
  } catch (e) {
    log.warn('初始化实例目录失败', e)
  }
}

function makeReporter(taskId: string) {
  return (p: Partial<ProgressEvent> & { progress: number; message: string }): void => {
    send('progress', {
      taskId,
      current: 0,
      total: 0,
      status: 'running',
      ...p
    } as ProgressEvent)
  }
}

function runTask(
  taskId: string,
  fn: (report: ReturnType<typeof makeReporter>) => Promise<unknown>
): void {
  const report = makeReporter(taskId)
  log.info('任务开始', taskId)
  fn(report)
    .then((data) => report({ progress: 1, message: '完成', status: 'done', data }))
    .catch((e) => {
      log.error('任务失败', taskId, String(e))
      report({ progress: 0, message: e?.message ?? String(e), status: 'error', error: String(e?.message ?? e) })
    })
}

/**
 * 和 runTask 一样把进度送进左下角下载面板，但保留 invoke 的返回值语义：
 * 模组安装、更新包下载这类操作界面要拿结果继续渲染，不能改成「返回 taskId 再轮询」。
 * 失败时任务条按「已取消」收掉，错误提示交给调用方原来的 catch，避免弹两次。
 */
async function trackTask<T>(
  taskId: string,
  fn: (report: ReturnType<typeof makeReporter>) => Promise<T>
): Promise<T> {
  const report = makeReporter(taskId)
  log.info('任务开始', taskId)
  try {
    const data = await fn(report)
    report({ progress: 1, message: '完成', status: 'done', data })
    return data
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e)
    log.error('任务失败', taskId, msg)
    report({ progress: 0, message: msg, status: 'cancelled' })
    throw e
  }
}

export function registerIpc(): void {
  /* -------------------------------- settings -------------------------------- */
  ipcMain.handle('settings:get', () => store.settings)
  ipcMain.handle('settings:set', (_e, patch: Partial<Settings>) => store.patchSettings(patch))
  ipcMain.handle('settings:pickDir', async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle('app:openPath', async (_e, p: string) => {
    await shell.openPath(p)
  })
  // 便携化后的关键目录，设置页直接展示，方便判断数据到底落在哪
  ipcMain.handle('app:paths', () => ({
    root: portableRoot(),
    config: launcherDataDirSafe(),
    defaultGameDir: defaultGameDir()
  }))
  ipcMain.handle('app:openExternal', async (_e, url: string) => {
    if (!/^https?:\/\//.test(url)) return
    await shell.openExternal(url)
  })
  /* ------------------------ 缓存统计 / 清理 ------------------------ */
  ipcMain.handle('cache:stats', () => cacheStats())
  ipcMain.handle('cache:clean', (_e, keys: CacheKey[]) => cleanCache(Array.isArray(keys) ? keys : []))
  /* ------------------------ 窗口 / 托盘 / 退出 ------------------------ */
  // 关闭弹窗里的选择：记住时写回设置，下次点 X 直接按它处理
  ipcMain.handle('app:close-choice', (_e, p: { action: 'quit' | 'tray'; remember: boolean }) => {
    if (p.remember) store.patchSettings({ closeAction: p.action, askOnClose: false })
    if (p.action === 'tray') hideToTray()
    else quitApp()
    return true
  })
  ipcMain.handle('app:minimize-to-tray', () => {
    hideToTray()
    return true
  })
  ipcMain.handle('app:quit', () => {
    quitApp()
    return true
  })
  ipcMain.handle('app:show', () => {
    showMain()
    return true
  })

  /* --------------------------- 通用文件下载 --------------------------- */
  ipcMain.handle('download:default-dir', () => store.settings.downloadDir || defaultDownloadDir())
  ipcMain.handle('download:file', (_e, p: { url: string; dir?: string }) => {
    const taskId = `file-${++taskSeq}`
    const dir = p.dir || store.settings.downloadDir || defaultDownloadDir()
    runTask(taskId, async (report) => {
      const saved = await downloadAny(taskId, p.url, dir, (u) =>
        report({
          progress: u.percent,
          message: u.message,
          speed: u.speed,
          active: u.active
        })
      )
      log.info('文件下载完成', saved)
      return { file: saved }
    })
    return { taskId, dir }
  })
  ipcMain.handle('download:cancel', (_e, taskId: string) => cancelFileDownload(taskId))

  /* --------------------------------- 更新 --------------------------------- */
  ipcMain.handle('update:check', (_e, force: boolean) => checkUpdate(Boolean(force)))
  ipcMain.handle('update:version', () => app.getVersion())
  ipcMain.handle('update:apply', async () => {
    // 更新包下载也算「软件内的下载行为」：同时推进左下角下载面板
    const taskId = `update-${++taskSeq}`
    const report = makeReporter(taskId)
    let lastAt = 0
    let lastBytes = 0
    let speed = 0
    try {
      const result = await applyUpdate((p) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.send('update:progress', p)
        if (p.phase === 'replace') {
          report({ progress: 0.99, message: '替换文件并重启' })
          return
        }
        const now = Date.now()
        if (now - lastAt >= 400) {
          speed = lastAt ? Math.max(0, ((p.received - lastBytes) / (now - lastAt)) * 1000) : 0
          lastAt = now
          lastBytes = p.received
        }
        report({
          progress: Math.max(0.01, Math.min(0.98, p.percent / 100)),
          message: `下载更新 ${(p.received / 1048576).toFixed(1)}/${(p.total / 1048576).toFixed(1)} MB`,
          speed
        })
      })
      report({ progress: 1, message: '更新包就绪', status: 'done' })
      // 覆盖助手已经在等主进程退出，这里必须真的退出：
      // 用 app.quit() 会被「关闭启动器时」的确认弹窗/最小化到托盘拦住，
      // 进程一直活着 → 助手覆盖时 EBUSY → 重启回来还是旧版本。所以直接 app.exit。
      if (result.restarted) {
        markQuitting()
        setTimeout(() => app.exit(0), 600)
      }
      return result
    } catch (e) {
      report({ progress: 0, message: (e as Error)?.message ?? String(e), status: 'cancelled' })
      throw e
    }
  })

  /* -------------------------------- versions -------------------------------- */
  ipcMain.handle('versions:list-manifest', async () => {
    const m = await getVersionManifest()
    return { latest: m.latest, versions: m.versions }
  })
  ipcMain.handle('versions:list-installed', (): InstalledVersion[] => {
    return listInstalledVersions(store.settings.gameDir)
  })
  ipcMain.handle('versions:install-vanilla', (_e, versionId: string, name?: string) => {
    const taskId = `install-${++taskSeq}`
    runTask(taskId, async (report) => {
      const r = await installVanilla(store.settings.gameDir, versionId, (p) => report({ ...p }))
      const vid = name && name !== r.versionId ? await renameInstance(r.versionId, name) : r.versionId
      await applyIsolationDefault(vid)
      return { versionId: vid }
    })
    return taskId
  })
  ipcMain.handle(
    'versions:install-loader',
    (_e, p: { mc: string; loader: 'fabric' | 'quilt' | 'forge' | 'neoforge'; loaderVersion: string; name?: string }) => {
      const taskId = `loader-${++taskSeq}`
      runTask(taskId, async (report) => {
        const r = await installLoader(store.settings.gameDir, p.mc, p.loader, p.loaderVersion, (x) =>
          report({ ...x })
        )
        const vid = p.name && p.name !== r.versionId ? await renameInstance(r.versionId, p.name) : r.versionId
        await applyIsolationDefault(vid)
        return { versionId: vid }
      })
      return taskId
    }
  )
  ipcMain.handle(
    'versions:loader-versions',
    async (_e, p: { loader: 'fabric' | 'quilt' | 'forge' | 'neoforge'; mc: string }) => {
      if (p.loader === 'fabric' || p.loader === 'quilt') return listLoaderVersions(p.loader, p.mc)
      if (p.loader === 'neoforge') {
        return (await listNeoForgeVersions(p.mc)).map((version, i) => ({ version, stable: i === 0 }))
      }
      return (await listForgeVersions(p.mc)).map((version, i) => ({ version, stable: i === 0 }))
    }
  )
  ipcMain.handle('versions:delete', async (_e, versionId: string) => {
    await deleteVersion(store.settings.gameDir, versionId)
    return true
  })
  ipcMain.handle('versions:open-folder', async (_e, versionId: string) => {
    const dir = path.join(gamePaths(store.settings.gameDir).versions, versionId)
    await shell.openPath(dir)
  })
  ipcMain.handle('versions:content-dir', (_e, versionId: string) => contentDirFor(versionId))
  ipcMain.handle('versions:isolation-info', (_e, versionId: string) => isolationInfo(versionId))
  ipcMain.handle('versions:set-isolated', async (_e, versionId: string, on: boolean) => {
    await setIsolated(versionId, on !== false)
    return isolationInfo(versionId)
  })
  ipcMain.handle('versions:optifine-versions', async (_e, mc: string) => listOptifineVersions(mc))
  // 新建 Forge 实例：可选顺带把 OptiFine 当模组放进同一个实例
  ipcMain.handle(
    'versions:install-forge',
    (
      _e,
      p: {
        mc: string
        loaderVersion: string
        optifine: { type: string; patch: string; filename: string } | null
        name?: string
      }
    ) => {
      const taskId = `forge-${++taskSeq}`
      runTask(taskId, async (report) => {
        const r = await installForgeWithOptifine(
          store.settings.gameDir,
          p.mc,
          p.loaderVersion,
          p.optifine,
          (x) => report({ ...x }),
          applyIsolationDefault
        )
        const vid = p.name && p.name !== r.versionId ? await renameInstance(r.versionId, p.name) : r.versionId
        await applyIsolationDefault(vid)
        return { versionId: vid, optifine: Boolean(r.optifineFile) }
      })
      return taskId
    }
  )
  // 把 OptiFine 当模组装进已存在的加载器实例（Forge 1.8.9~1.16.5）
  ipcMain.handle(
    'versions:install-optifine-mod',
    (
      _e,
      p: { mc: string; targetVersionId: string; type: string; patch: string; filename: string }
    ) => {
      const taskId = `ofmod-${++taskSeq}`
      runTask(taskId, async (report) => {
        await setIsolated(p.targetVersionId, true)
        const r = await installOptifineIntoInstance(
          store.settings.gameDir,
          p.mc,
          p,
          p.targetVersionId,
          (x) => report({ ...x })
        )
        return { file: r.file, modsDir: r.modsDir }
      })
      return taskId
    }
  )
  ipcMain.handle('versions:install-optifine', (_e, p: { mc: string; type: string; patch: string; filename: string; name?: string }) => {
    const taskId = `optifine-${++taskSeq}`
    runTask(taskId, async (report) => {
      const r = await installOptifineVersion(store.settings.gameDir, p.mc, p, (x) => report({ ...x }))
      const vid = p.name && p.name !== r.versionId ? await renameInstance(r.versionId, p.name) : r.versionId
      await applyIsolationDefault(vid)
      return { versionId: vid }
    })
    return taskId
  })

  /* ------------------- 加载器 / 额外组件：支持哪些版本 ------------------- */
  ipcMain.handle('versions:addon-support', async (_e, p: { mc: string }) => addonSupport(p.mc))
  ipcMain.handle('versions:companion-versions', async (_e, p: { kind: CompanionKind; mc: string }) => {
    const list = await listCompanionVersions(p.kind, p.mc)
    return list.slice(0, 30).map((v) => ({ id: v.id, versionNumber: v.versionNumber, fileSize: v.fileSize }))
  })
  ipcMain.handle(
    'versions:install-loader-with-companion',
    (
      _e,
      p: {
        mc: string
        loader: 'fabric' | 'quilt'
        loaderVersion: string
        companion: CompanionKind | null
        companionVersionId: string | null
        name?: string
      }
    ) => {
      const taskId = `loader-${++taskSeq}`
      runTask(taskId, async (report) => {
        const r = await installLoaderWithCompanion(
          store.settings.gameDir,
          p.mc,
          p.loader,
          p.loaderVersion,
          p.companion,
          p.companionVersionId,
          (x) => report({ ...x }),
          applyIsolationDefault
        )
        const vid = p.name && p.name !== r.versionId ? await renameInstance(r.versionId, p.name) : r.versionId
        await applyIsolationDefault(vid)
        return { versionId: vid, companion: r.companionVersion }
      })
      return taskId
    }
  )
  ipcMain.handle('versions:labymod-download', async () => {
    await shell.openExternal(LABY_DOWNLOAD_URL)
    return true
  })
  ipcMain.handle('versions:labymod-versions', async (_e, p: { mc: string }) => listLabyModBuilds(p.mc))
  ipcMain.handle(
    'versions:install-labymod',
    (_e, p: { mc: string; channel: 'production' | 'snapshot'; name?: string }) => {
      const taskId = `labymod-${++taskSeq}`
      runTask(taskId, async (report) => {
        const r = await installLabyMod(store.settings.gameDir, p.mc, p.channel, (x) => report({ ...x }))
        const vid = p.name && p.name !== r.versionId ? await renameInstance(r.versionId, p.name) : r.versionId
        await applyIsolationDefault(vid)
        return { ...r, versionId: vid }
      })
      return taskId
    }
  )

  /* ------------------- Fabric：加载器 + Fabric API 一起装 ------------------- */
  ipcMain.handle('versions:fabric-api-versions', async (_e, p: { mc: string }) => {
    const list = await listProjectVersions(FABRIC_API_PROJECT, p.mc, 'fabric')
    return list.slice(0, 30).map((v) => ({
      id: v.id,
      versionNumber: v.versionNumber,
      fileSize: v.fileSize
    }))
  })
  ipcMain.handle(
    'versions:install-fabric-with-api',
    (_e, p: { mc: string; loaderVersion: string; apiVersionId: string | null }) => {
      const taskId = `fabric-${++taskSeq}`
      runTask(taskId, async (report) => {
        const r = await installFabricWithApi(
          store.settings.gameDir,
          p.mc,
          p.loaderVersion,
          p.apiVersionId,
          (x) => report({ ...x }),
          applyIsolationDefault
        )
        await applyIsolationDefault(r.versionId)
        return { versionId: r.versionId, api: r.api }
      })
      return taskId
    }
  )

  /* -------------------------------- accounts -------------------------------- */
  ipcMain.handle('accounts:list', () => ({
    accounts: store.accounts,
    activeId: store.activeAccountId
  }))
  ipcMain.handle('accounts:add-offline', (_e, name: string) => {
    const acc = createOfflineAccount(name)
    store.upsertAccount(acc)
    if (!store.activeAccountId) store.activeAccountId = acc.id
    return acc
  })
  ipcMain.handle('accounts:remove', (_e, id: string) => {
    store.removeAccount(id)
    return true
  })
  ipcMain.handle('accounts:set-active', (_e, id: string) => {
    store.activeAccountId = id
    return true
  })
  ipcMain.handle('accounts:ms-start', async () => {
    const info = await startDeviceCode(store.settings.msClientId)
    return info
  })
  ipcMain.handle('accounts:ms-poll', async (_e, deviceCode: string) => {
    const r = await pollDeviceCode(deviceCode, store.settings.msClientId)
    if (r.account) {
      store.upsertAccount(r.account)
      store.activeAccountId = r.account.id
    }
    return r
  })
  ipcMain.handle('accounts:ms-refresh', async (_e, id: string) => {
    const acc = store.accounts.find((a) => a.id === id)
    if (!acc) throw new Error('账号不存在')
    const updated = await refreshMicrosoft(acc, store.settings.msClientId)
    store.upsertAccount(updated)
    return updated
  })
  // 内置应用经典授权（一个窗口搞定，开箱可用）
  ipcMain.handle('accounts:ms-live-login', async (e) => {
    const parent = BrowserWindow.fromWebContents(e.sender)
    const acc = await liveInteractiveLogin(parent)
    store.upsertAccount(acc)
    store.activeAccountId = acc.id
    return acc
  })
  ipcMain.handle('accounts:yggdrasil-login', async (_e, p: { server: string; username: string; password: string }) => {
    const acc = await yggdrasilLogin(p.server, p.username, p.password)
    store.upsertAccount(acc)
    store.activeAccountId = acc.id
    return acc
  })
  ipcMain.handle('accounts:probe-server', async (_e, server: string) => probeServer(server))

  /* ---------------------------------- java ---------------------------------- */
  ipcMain.handle('java:list', async (): Promise<JavaInfo[]> => detectJavas())
  ipcMain.handle('java:list-runtimes', async (): Promise<JavaRuntimeManifest[]> => listRuntimes())
  ipcMain.handle('java:install', (_e, major: number) => {
    const taskId = `java-${++taskSeq}`
    runTask(taskId, async (report) => {
      const info = await installRuntime(major, (p, msg) => report({ progress: p, message: msg }))
      return info
    })
    return taskId
  })
  ipcMain.handle('java:probe', async (_e, p: string) => probeJava(p))
  ipcMain.handle('java:managed-dir', () => managedJavaDir())

  /* --------------------------------- launch --------------------------------- */
  ipcMain.handle('launch:start', async (_e, opts: LaunchOptions) => {
    const account = store.accounts.find((a) => a.id === opts.accountId)
    if (!account) throw new Error('请先选择账号')
    const gameDir = store.settings.gameDir
    const instanceDir = contentDirFor(opts.versionId, opts.instanceDir)
    activeLaunchLogSink?.stop()
    const sink = createLaunchLogSink()
    activeLaunchLogSink = sink
    sink.push({ stream: 'launcher', time: Date.now(), text: '正在准备启动…' })
    try {
      const r = await launch({ versionId: opts.versionId, gameDir, account, options: opts, instanceDir }, sink.push)
      // 按设置处理启动器窗口：保持不变 / 最小化 / 彻底关闭
      applyLaunchWindowAction()
      return { pid: r.pid, instanceDir }
    } catch (e) {
      sink.stop()
      if (activeLaunchLogSink === sink) activeLaunchLogSink = null
      throw e
    }
  })
  ipcMain.handle('launch:kill', async () => {
    await killGame()
    activeLaunchLogSink?.stop()
    activeLaunchLogSink = null
    return true
  })
  ipcMain.handle('launch:preview', async (_e, opts: LaunchOptions) => {
    const account = store.accounts.find((a) => a.id === opts.accountId) ?? {
      id: 'preview',
      type: 'offline',
      name: 'Player',
      uuid: '00000000000000000000000000000000',
      accessToken: '0'
    }
    const cmd = await buildLaunchCommand({
      versionId: opts.versionId,
      gameDir: store.settings.gameDir,
      account: account as Account,
      options: opts,
      instanceDir: contentDirFor(opts.versionId, opts.instanceDir)
    })
    return cmd
  })

  /* ---------------------------------- mods ---------------------------------- */
  ipcMain.handle('mods:list', async (e, versionId: string): Promise<ModFile[]> => {
    const dir = modsDirFor(contentDirFor(versionId))
    ensureDir(dir)
    const started = Date.now()
    const list = await listMods(dir, {
      onProgress: (done, total) => {
        if (!e.sender.isDestroyed()) e.sender.send('mods:progress', { versionId, done, total })
      }
    })
    log.info(`读取实例 ${versionId} 的模组：${list.length} 个，用时 ${Date.now() - started}ms`)
    return list
  })
  ipcMain.handle('mods:toggle', async (_e, versionId: string, fileName: string) => {
    return toggleMod(modsDirFor(contentDirFor(versionId)), fileName)
  })
  ipcMain.handle('mods:delete', async (_e, versionId: string, fileName: string) => {
    await deleteMod(modsDirFor(contentDirFor(versionId)), fileName)
    return true
  })
  // 中文核对：去 mcmod 查译名，已核对过的条目会跳过
  ipcMain.handle('mods:check-chinese', async (e, versionId: string) => {
    const dir = modsDirFor(contentDirFor(versionId))
    ensureDir(dir)
    const list = await listMods(dir)
    return await checkModChineseNames(dir, list, (done, total, name) => {
      if (!e.sender.isDestroyed()) e.sender.send('mods:cn-progress', { versionId, done, total, name })
    })
  })
  ipcMain.handle('mods:open-folder', async (_e, versionId: string) => {
    const dir = modsDirFor(contentDirFor(versionId))
    ensureDir(dir)
    await shell.openPath(dir)
  })
  ipcMain.handle(
    'mods:search',
    async (_e, p: { query: string; gameVersion?: string; loader?: string; offset?: number }): Promise<ModSearchResult[]> => {
      // CurseForge 源不再强制要求 Key：无 Key 时自动走 MCIM / CurseTools 社区镜像
      if (store.settings.modSource === 'curseforge') {
        return searchCfMods(store.settings.curseforgeApiKey, { ...p, kind: 'mods' })
      }
      const r = await searchProjects({ ...p, projectType: 'mod', limit: 20 })
      return r.results
    }
  )
  ipcMain.handle('mods:search-unified', async (_e, p: PackSearchQuery) => searchModsUnified(p))
  ipcMain.handle('mods:filter-meta', () => modFilterMeta())
  ipcMain.handle(
    'mods:files',
    (_e, p: { source: PackSource; projectId: string; gameVersion?: string; loader?: string }) =>
      listModFiles(p.source, p.projectId, p.gameVersion, p.loader)
  )
  ipcMain.handle(
    'mods:install-cf-file',
    (
      _e,
      p: { versionId: string; fileId: number; fileName: string; fileSize?: number; title?: string }
    ) =>
      trackTask(`mod-${++taskSeq}`, async (report) => {
        const dir = modsDirFor(contentDirFor(p.versionId))
        ensureDir(dir)
        const name = path.basename(p.fileName)
        const dest = path.join(dir, name)
        const tmp = `${dest}.rglinstall`
        if (!(fs.existsSync(dest) && p.fileSize && fs.statSync(dest).size === p.fileSize)) {
          report({ progress: 0.05, message: `下载 ${p.title ?? name}` })
          const dl = new Downloader({
            concurrency: downloadConcurrency(),
            retryFailed: true,
            onProgress: (x) => {
              report({
                progress: 0.05 + (x.done / Math.max(x.total, 1)) * 0.9,
                message: `下载 ${x.current || name}`,
                speed: x.speed,
                active: x.active
              })
            }
          })
          // forgecdn 的两个域名轮着试：单个域名偶发 5xx 时不用整批重来
          let lastErr: unknown
          for (const url of cfFileUrls(p.fileId, name)) {
            try {
              await dl.run([{ url, dest: tmp, size: p.fileSize || undefined, label: name }])
              lastErr = undefined
              break
            } catch (e) {
              lastErr = e
            }
          }
          if (lastErr) throw lastErr
        }
        // 读 modId 后替换同身份旧文件（换版本时不留两份）
        const commit = fs.existsSync(tmp)
          ? await commitModFile(dir, tmp, name)
          : { fileName: name, removed: [] as string[] }
        return {
          file: path.join(dir, commit.fileName ?? name),
          title: p.title ?? name,
          fileName: commit.fileName ?? name,
          installed: [commit.fileName ?? name],
          replaced: commit.removed,
          missing: []
        }
      })
  )
  ipcMain.handle(
    'mods:versions',
    async (_e, p: { projectId: string; gameVersion?: string; loader?: string }): Promise<ModVersionInfo[]> =>
      listProjectVersions(p.projectId, p.gameVersion, p.loader)
  )
  ipcMain.handle(
    'mods:install',
    async (
      _e,
      p: { versionId: string; version: ModVersionInfo; gameVersion?: string; loader?: string; projectId?: string }
    ) =>
      trackTask(`mod-${++taskSeq}`, async (report) => {
        const dir = modsDirFor(contentDirFor(p.versionId))
        report({ progress: 0.02, message: `安装 ${p.version.fileName || p.version.name}` })
        const r = await installWithDependencies({
          version: p.version,
          destDir: dir,
          gameVersion: p.gameVersion,
          loader: p.loader,
          rootProjectId: p.projectId,
          onProgress: (message) => report({ progress: 0.05, message }),
          onDownload: (d) =>
            report({
              progress: d.total ? 0.05 + (d.done / d.total) * 0.92 : 0.3,
              message: `下载模组 ${d.done}/${d.total}${d.current ? ' · ' + d.current : ''}`,
              current: d.done,
              total: d.total,
              speed: d.speed,
              active: d.active
            })
        })
        return {
          file: path.join(dir, r.installed[0] ?? ''),
          installed: r.installed,
          missing: r.missing,
          skippedInstalled: r.skippedInstalled,
          replaced: r.replaced
        }
      })
  )

  /* ------------------------- CurseForge（无 Key 安装） ------------------------ */
  ipcMain.handle('curse:preview', async (_e, p: { input: string; kind?: string }) => {
    const ref = parseCurseRef(p.input)
    if (!ref) throw new Error('无法识别，请输入 CurseForge 项目链接或数字 ID')
    if (p.kind) ref.kind = p.kind as never
    const project = await getCfProject(ref)
    return {
      id: project.id,
      slug: project.slug,
      kind: project.kind,
      title: project.title,
      summary: project.summary,
      thumbnail: project.thumbnail,
      downloads: project.downloads,
      pageUrl: project.pageUrl,
      files: project.files.slice(0, 60)
    }
  })

  ipcMain.handle(
    'mods:install-curse',
    (_e, p: { versionId: string; input: string; gameVersion?: string; loader?: string }) =>
      trackTask(`mod-${++taskSeq}`, async (report) => {
        report({ progress: 0.02, message: '查询 CurseForge 项目' })
        const ref = parseCurseRef(p.input)
        if (!ref) throw new Error('无法识别的 CurseForge 链接或 ID')
        const project = await getCfProject({ ...ref, kind: ref.kind === 'mc-modpacks' ? 'mc-mods' : ref.kind })
        const file = pickCfFile(project, {
          gameVersion: p.gameVersion,
          loader: p.loader,
          fileId: ref.fileId
        })
        if (!file) throw new Error(`没有匹配 ${p.gameVersion ?? ''} ${p.loader ?? ''} 的文件`)
        const dir = modsDirFor(contentDirFor(p.versionId))
        ensureDir(dir)
        const name = path.basename(file.name)
        const dest = path.join(dir, name)
        const tmp = `${dest}.rglinstall`
        let lastErr: unknown
        for (const url of cfFileUrls(file.id, name)) {
          try {
            report({ progress: 0.06, message: `下载 ${project.title}` })
            const dl = new Downloader({
              concurrency: downloadConcurrency(),
              retryFailed: true,
              onProgress: (x) =>
                report({
                  progress: 0.06 + (x.done / Math.max(x.total, 1)) * 0.9,
                  message: `下载 ${x.current || name}`,
                  speed: x.speed,
                  active: x.active
                })
            })
            await dl.run([{ url, dest: tmp, size: file.size || undefined, label: name }])
            lastErr = undefined
            break
          } catch (e) {
            lastErr = e
          }
        }
        if (lastErr) throw lastErr
        const commit = await commitModFile(dir, tmp, name)
        const finalName = commit.fileName ?? name
        return {
          file: path.join(dir, finalName),
          title: project.title,
          fileName: finalName,
          replaced: commit.removed
        }
      })
  )

  ipcMain.handle('modpacks:install-curse', (_e, p: { input: string; gameVersion?: string }) => {
    const ref = parseCurseRef(p.input)
    if (!ref) throw new Error('无法识别的 CurseForge 链接或 ID')
    const taskId = `pack-${++taskSeq}`
    runTask(taskId, async (report) => {
      report({ progress: 0.01, message: '查询整合包信息' })
      const project = await getCfProject({ ...ref, kind: 'mc-modpacks' })
      // 与 PCL2-CE 一致：只安装用户选定的文件。后续阶段失败就原样报错，
      // 不再自动换旧版本从头安装（那会让进度反复归零，并可能装出一堆重复实例）。
      const file = pickCfFile(project, { gameVersion: p.gameVersion, fileId: ref.fileId, preferRelease: true })
      if (!file) throw new Error('该整合包没有匹配的文件')
      const tmp = path.join(launcherDataDirSafe(), 'tmp', `cf-pack-${file.id}.zip`)
      report({ progress: 0.03, message: `下载 ${project.title} · ${file.display}` })
      try {
        await downloadFile(
          cfFileUrls(file.id, file.name),
          tmp,
          (r, t) =>
            report({
              progress: t ? 0.03 + Math.min(1, r / t) * 0.07 : 0.06,
              message: t ? `下载整合包 ${(r / 1048576).toFixed(1)}/${(t / 1048576).toFixed(1)} MB` : '下载整合包'
            }),
          file.size || undefined,
          true
        )
      } catch (e) {
        throw new Error(`整合包 ${file.display} 下载或校验失败，请稍后重试：${String(e)}`)
      }
      const result = await importPack(
        store.settings.gameDir,
        tmp,
        { curseApiKey: store.settings.curseforgeApiKey },
        (x) => report({ progress: 0.1 + x.progress * 0.9, message: x.message, speed: x.speed, active: x.active })
      )
      return { ...result, title: project.title }
    })
    return taskId
  })

  /* -------------------------------- modpacks -------------------------------- */
  ipcMain.handle('modpacks:search', async (_e, p: PackSearchQuery) => searchPacks(p))
  ipcMain.handle('modpacks:filter-meta', () => packFilterMeta())
  ipcMain.handle('modpacks:files', (_e, p: { source: PackSource; projectId: string; gameVersion?: string }) =>
    listPackFiles(p.source, p.projectId, p.gameVersion)
  )
  ipcMain.handle(
    'modpacks:install-cf-file',
    (_e, p: { projectId: string; fileId: number; fileName: string; fileSize?: number; title?: string }) => {
      const taskId = `pack-${++taskSeq}`
      runTask(taskId, async (report) => {
        const tmp = path.join(launcherDataDirSafe(), 'tmp', `cf-pack-${p.fileId}.zip`)
        report({ progress: 0.02, message: `下载 ${p.title ?? p.fileName}` })
        try {
          await downloadFile(
            cfFileUrls(p.fileId, p.fileName),
            tmp,
            (r, t) =>
              report({
                progress: 0.02 + (t ? (r / t) * 0.08 : 0.04),
                message: t ? `下载整合包 ${(r / 1048576).toFixed(1)}/${(t / 1048576).toFixed(1)} MB` : '下载整合包'
              }),
            p.fileSize || undefined,
            true
          )
        } catch (e) {
          throw new Error(`整合包 ${p.fileName} 下载或校验失败，请稍后重试：${String(e)}`)
        }
        return importPack(
          store.settings.gameDir,
          tmp,
          { curseApiKey: store.settings.curseforgeApiKey },
          (x) => report({ progress: 0.1 + x.progress * 0.9, message: x.message, speed: x.speed, active: x.active })
        )
      })
      return taskId
    }
  )
  ipcMain.handle('modpacks:versions', async (_e, p: { projectId: string; gameVersion?: string }) =>
    listProjectVersions(p.projectId, p.gameVersion)
  )
  ipcMain.handle('modpacks:install', (_e, p: { version: ModVersionInfo }) => {
    const taskId = `pack-${++taskSeq}`
    runTask(taskId, async (report) => {
      const tmp = path.join(launcherDataDirSafe(), 'tmp', p.version.fileName)
      report({ progress: 0.01, message: '下载整合包' })
      await downloadFile(p.version.downloadUrl, tmp, (r, t) =>
        report({ progress: t ? (r / t) * 0.09 : 0.05, message: '下载整合包' }),
        p.version.fileSize || undefined
      )
      const result = await importPack(
        store.settings.gameDir,
        tmp,
        { curseApiKey: store.settings.curseforgeApiKey },
        (x) => report({ progress: 0.1 + x.progress * 0.9, message: x.message, speed: x.speed, active: x.active })
      )
      return result
    })
    return taskId
  })
  ipcMain.handle('modpacks:probe-file', async () => {
    const r = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: '整合包', extensions: ['mrpack', 'zip'] }]
    })
    if (r.canceled || !r.filePaths[0]) return null
    const probe = await probePack(r.filePaths[0])
    return probe
  })
  /** 拖入文件导入：直接按磁盘路径识别（文件对话框之外的入口） */
  ipcMain.handle('modpacks:probe-archive', async (_e, archive: string) => {
    if (typeof archive !== 'string' || !archive) throw new Error('没有读取到文件路径，请重新拖入')
    const ext = path.extname(archive).toLowerCase()
    if (ext !== '.zip' && ext !== '.mrpack') {
      throw new Error(
        ext
          ? `不支持的文件类型：${ext}。可拖入 .mrpack / .zip 格式的整合包`
          : '无法识别的文件，请拖入 .mrpack / .zip 格式的整合包'
      )
    }
    let st: fs.Stats
    try {
      st = fs.statSync(archive)
    } catch {
      throw new Error(`文件不存在或无法读取：${path.basename(archive)}`)
    }
    if (st.isDirectory()) throw new Error('这是文件夹，请拖入整合包压缩文件（.mrpack / .zip）')
    return probePack(archive)
  })
  ipcMain.handle(
    'modpacks:import',
    (
      _e,
      p: { archive: string; mc?: string; loader?: '' | 'forge' | 'neoforge' | 'fabric' | 'quilt'; loaderVersion?: string; name?: string }
    ) => {
      const taskId = `pack-${++taskSeq}`
      runTask(taskId, async (report) => {
        const result = await importPack(
          store.settings.gameDir,
          p.archive,
          {
            curseApiKey: store.settings.curseforgeApiKey,
            mc: p.mc,
            loader: p.loader,
            loaderVersion: p.loaderVersion,
            name: p.name
          },
          (x) => report({ progress: x.progress, message: x.message, speed: x.speed, active: x.active })
        )
        return result
      })
      return taskId
    }
  )
  ipcMain.handle(
    'modpacks:export',
    async (_e, p: { versionId: string; format: ExportFormat; includeSaves?: boolean; version?: string }) => {
      const suggested = defaultExportName(store.settings.gameDir, p.versionId, p.format)
      const r = await dialog.showSaveDialog({
        title: '导出整合包',
        defaultPath: path.join(store.settings.gameDir, suggested),
        filters: [
          p.format === 'mrpack'
            ? { name: 'Modrinth 整合包', extensions: ['mrpack'] }
            : { name: '整合包压缩包', extensions: ['zip'] }
        ]
      })
      if (r.canceled || !r.filePath) return null
      const dest = r.filePath
      const taskId = `export-${++taskSeq}`
      runTask(taskId, async (report) => {
        return exportInstance(
          store.settings.gameDir,
          p.versionId,
          p.format,
          dest,
          { includeSaves: p.includeSaves, curseApiKey: store.settings.curseforgeApiKey, version: p.version },
          (x) => report({ progress: x.progress, message: x.message, speed: x.speed, active: x.active })
        )
      })
      return taskId
    }
  )
  ipcMain.handle('modpacks:install-file', async () => {
    const r = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: '整合包', extensions: ['mrpack', 'zip'] }]
    })
    if (r.canceled || !r.filePaths[0]) return null
    const probe = await probePack(r.filePaths[0])
    if (probe.needsVersion) {
      throw new Error('这个整合包没有声明 Minecraft 版本，请到「版本管理 → 导入整合包」选择版本与加载器后导入')
    }
    const taskId = `pack-${++taskSeq}`
    runTask(taskId, async (report) => {
      const result = await importPack(
        store.settings.gameDir,
        r.filePaths[0],
        { curseApiKey: store.settings.curseforgeApiKey },
        (x) => report({ progress: x.progress, message: x.message, speed: x.speed, active: x.active })
      )
      return result
    })
    return taskId
  })
  ipcMain.handle('versions:repair', (_e, versionId: string) => {
    const taskId = `repair-${++taskSeq}`
    runTask(taskId, async (report) => {
      const progress: RepairProgress = (message, ratio, extra) =>
        report({
          progress: Math.min(0.99, ratio ?? 0.3),
          message,
          current: extra?.done,
          total: extra?.total,
          speed: extra?.speed,
          active: extra?.active
        })
      const actions = await ensureInstanceEnvironment(store.settings.gameDir, versionId, progress)
      return { actions }
    })
    return taskId
  })

  /* --------------------------------- saves ---------------------------------- */
  ipcMain.handle('saves:list', async (_e, versionId: string): Promise<SaveInfo[]> =>
    listSaves(contentDirFor(versionId))
  )
  ipcMain.handle('saves:backup', async (_e, versionId: string, folder: string) =>
    backupSave(contentDirFor(versionId), folder)
  )
  ipcMain.handle('saves:delete', async (_e, versionId: string, folder: string) => {
    await deleteSave(contentDirFor(versionId), folder)
    return true
  })
  ipcMain.handle('saves:open-folder', async (_e, versionId: string, folder?: string) => {
    const dir = folder ? path.join(savesDir(contentDirFor(versionId)), folder) : savesDir(contentDirFor(versionId))
    ensureDir(dir)
    await shell.openPath(dir)
  })

  /* -------------------------------- gamepad --------------------------------- */
  ipcMain.handle('gamepad:hid-devices', () => listHidDevices())
  ipcMain.handle('gamepad:hid-available', () => hidAvailable())
  ipcMain.handle('gamepad:open-hid', (_e, p: string) => openHid(p))
  ipcMain.handle('gamepad:close-hid', (_e, p: string) => {
    closeHid(p)
    return true
  })
  ipcMain.handle('gamepad:read-hid', (_e, p: string) => readHid(p))
}


