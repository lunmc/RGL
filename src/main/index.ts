import { app, BrowserWindow, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import dns from 'node:dns'
import { registerIpc } from './ipc'
import { applyUpdateFile, cleanupOldLaunchers, cleanupUpdateLeftovers } from './core/update'
import { hasUpdateLeftovers, sweepLaunchCaches, sweepUpdateLeftovers } from './core/cache'
import { installLoader, installVanilla } from './core/install'
import { log } from './log'
import { store } from './store'
import { ensureDir } from './paths'
import { ensureAllInstances, isolationInfo, setIsolated } from './core/instance'
import { flattenAll, flattenVersion } from './core/flatten'
import { migrateGameDirIfNeeded, migrateLegacyLauncherData, setupPortableUserData } from './portable'
import { getMainWindow, hideToTray, isQuitting, setMainWindow } from './window'

const isDev = !app.isPackaged

// 本机 IPv6 偶发半通（TLS 握手后对端直接关连接），会导致下载卡死/接口 fetch failed
// 统一优先 IPv4，避免 Modrinth CDN、quilt meta 这类站点随机失败
dns.setDefaultResultOrder('ipv4first')

// 便携化：配置/缓存都落在启动器同级 rgl-launcher，必须在 ready 之前定好
setupPortableUserData()
migrateLegacyLauncherData()

let mainWindow: BrowserWindow | null = null

/** 启动耗时打点：日志里能直接看到每一段花了多久（排查「启动慢」用） */
const BOOT_T0 = Date.now()
function mark(label: string): void {
  log.info(`启动耗时 ${label}：${Date.now() - BOOT_T0}ms`)
}

function createWindow(): void {
  const settings = store.settings
  mainWindow = new BrowserWindow({
    width: settings.windowWidth + 260,
    height: settings.windowHeight + 200,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: '#0b0d12',
    autoHideMenuBar: true,
    title: 'Rastar Group Launcher',
    icon: path.join(__dirname, '../../resources/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webgl: true
    }
  })

  setMainWindow(mainWindow)
  mainWindow.on('closed', () => setMainWindow(null))

  // 关闭按钮：先询问（默认），或按设置直接彻底关闭 / 最小化到托盘
  mainWindow.on('close', (e) => {
    if (isQuitting()) return
    const s = store.settings
    if (s.askOnClose) {
      e.preventDefault()
      mainWindow?.webContents.send('app:close-request', s.closeAction)
      return
    }
    if (s.closeAction === 'tray') {
      e.preventDefault()
      hideToTray()
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
    mark('窗口显示')
    // 渲染进程自己的首屏耗时（导航开始 → 首帧/内容绘制）
    mainWindow?.webContents
      .executeJavaScript(
        `(() => { const p = performance.getEntriesByType('paint').map(e => e.name + '=' + Math.round(e.startTime)); return p.join(',') || 'none' })()`
      )
      .then((v) => log.info(`启动耗时 首屏绘制：${v}`))
      .catch(() => undefined)
    // 截图模式：RGL_SHOT_TRAY=1 用来验证托盘图标（隐藏窗口后截图桌面）
    if (process.env.RGL_SHOT_TRAY) {
      setTimeout(() => {
        log.info('SHOT_TRAY：最小化到托盘')
        hideToTray()
      }, 3500)
    }
    // 截图模式：RGL_SHOT_CLOSE=1 用来验证「关闭启动器」选择框
    if (process.env.RGL_SHOT_CLOSE) {
      setTimeout(() => {
        mainWindow?.webContents.send('app:close-request', store.settings.closeAction)
      }, 4200)
    }
    // 无头截图（UI 回归检查用）：RGL_SCREENSHOT=<png 路径> electron .
    const shot = process.env.RGL_SCREENSHOT
    if (shot) {
      setTimeout(async () => {
        try {
          // 可选：注入虚拟手柄，验证按键提示/手柄 UI（仅截图模式）
          if (process.env.RGL_FAKE_PAD) {
            await mainWindow!.webContents.executeJavaScript(`(() => {
              const pad = {
                index: 0,
                id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
                connected: true, mapping: 'standard', timestamp: Date.now(),
                buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
                axes: [0, 0, 0, 0]
              };
              navigator.getGamepads = () => [pad, null, null, null];
              window.__pad = pad;
              window.__padPress = (name) => {
                const map = { a: 0, b: 1, x: 2, y: 3, lb: 4, rb: 5, start: 9, up: 12, down: 13, left: 14, right: 15 };
                const i = map[name];
                if (i === undefined) return false;
                pad.buttons[i].pressed = true; pad.buttons[i].value = 1;
                setTimeout(() => { pad.buttons[i].pressed = false; pad.buttons[i].value = 0 }, 140);
                return true
              };
              try { window.dispatchEvent(new GamepadEvent('gamepadconnected', { gamepad: pad })) } catch {}
              return true
            })()`)
            await new Promise((r) => setTimeout(r, 1200))
          }
          const nav = process.env.RGL_SHOT_NAV
          if (nav) {
            await mainWindow!.webContents.executeJavaScript(
              `(() => { const el = [...document.querySelectorAll('.nav-item')].find(i => i.textContent.includes(${JSON.stringify(
                nav
              )})); if (el) el.click(); return !!el })()`
            )
            await new Promise((r) => setTimeout(r, 1200))
          }
          // 追加点击步骤（用于验证二级页面）：RGL_SHOT_STEPS="安装游戏|1.20.1|Forge"
          const steps = process.env.RGL_SHOT_STEPS
          if (steps) {
            for (const step of steps.split('|').filter(Boolean)) {
              if (step.startsWith('wait:')) {
                await new Promise((r) => setTimeout(r, Number(step.slice(5)) || 1000))
                continue
              }
              if (step.startsWith('#')) {
                // "#文本"：写入页面第一个输入框（模拟打字，用于搜索类交互）
                await mainWindow!.webContents.executeJavaScript(`(() => {
                  const el = document.querySelector('.page .input');
                  if (!el) return false;
                  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                  setter.call(el, ${JSON.stringify(step.slice(1))});
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  return true
                })()`)
                await new Promise((r) => setTimeout(r, 400))
                continue
              }
              if (step.startsWith('focus:')) {
                // "focus:文本"：把焦点交给该可聚焦元素（模拟手柄移焦）
                await mainWindow!.webContents.executeJavaScript(`(() => {
                  const text = ${JSON.stringify(step.slice(6))};
                  const list = [...document.querySelectorAll('[data-focusable="true"]')];
                  const el = list.find((e) => e.textContent.trim() === text) || list.find((e) => e.textContent.includes(text));
                  if (!el) return false;
                  if (!el.hasAttribute('tabindex')) el.tabIndex = -1;
                  el.focus(); return true
                })()`)
                await new Promise((r) => setTimeout(r, 300))
                continue
              }
              if (step.startsWith('focuscss:')) {
                await mainWindow!.webContents.executeJavaScript(`(() => {
                  const el = document.querySelector(${JSON.stringify(step.slice(9))});
                  if (!el) return false;
                  if (!el.hasAttribute('tabindex')) el.tabIndex = -1;
                  el.focus(); return true
                })()`)
                await new Promise((r) => setTimeout(r, 300))
                continue
              }
              if (step.startsWith('fillcss:')) {
                const body = step.slice(8)
                // 选择器里本身可能带 =（如 [data-testid="x"]），优先按 "]=" 切分
                let selector = body
                let value = ''
                const bracket = body.indexOf(']=')
                if (bracket >= 0) {
                  selector = body.slice(0, bracket + 1)
                  value = body.slice(bracket + 2)
                } else {
                  const eq = body.indexOf('=')
                  if (eq >= 0) {
                    selector = body.slice(0, eq)
                    value = body.slice(eq + 1)
                  }
                }
                await mainWindow!.webContents.executeJavaScript(`(() => {
                  const el = document.querySelector(${JSON.stringify(selector)});
                  if (!el) return false;
                  // 下拉框要用 HTMLSelectElement 的 setter，否则改不动
                  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
                  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
                  setter.call(el, ${JSON.stringify(value)});
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  el.dispatchEvent(new Event('change', { bubbles: true }));
                  return true
                })()`)
                await new Promise((r) => setTimeout(r, 400))
                continue
              }
              await mainWindow!.webContents.executeJavaScript(`(() => {
                const step = ${JSON.stringify(step)};
                const focusables = [...document.querySelectorAll('[data-focusable="true"]')];
                const others = [...document.querySelectorAll('button, .tab, .addon-row, .card')];
                const list = [...focusables, ...others];
                const el = list.find((e) => e.textContent.trim() === step) || focusables.find((e) => e.textContent.includes(step)) || others.find((e) => e.textContent.includes(step));
                if (el) { el.click(); return true } return false
              })()`)
              await new Promise((r) => setTimeout(r, 2200))
            }
          }
          // 手柄按键序列：RGL_SHOT_PAD="confirm,down,down"
          const padSeq = process.env.RGL_SHOT_PAD
          if (padSeq) {
            const map: Record<string, string> = {
              confirm: 'a',
              back: 'b',
              up: 'up',
              down: 'down',
              left: 'left',
              right: 'right',
              menu: 'start',
              tabLeft: 'lb',
              tabRight: 'rb'
            }
            for (const act of padSeq.split(',').filter(Boolean)) {
              await mainWindow!.webContents.executeJavaScript(
                `window.__padPress && window.__padPress(${JSON.stringify(map[act] ?? act)})`
              )
              await new Promise((r) => setTimeout(r, 450))
            }
          }
          // 任意 JS 求值（验证 IPC / 模拟拖拽等），结果写日志：RGL_SHOT_EVAL="..."
          if (process.env.RGL_SHOT_EVAL) {
            try {
              const out = await mainWindow!.webContents.executeJavaScript(process.env.RGL_SHOT_EVAL)
              log.info('SHOT_EVAL', typeof out === 'string' ? out : JSON.stringify(out))
            } catch (e) {
              log.warn('SHOT_EVAL 失败', String(e))
            }
            await new Promise((r) => setTimeout(r, 1200))
          }
          // 长任务测试（安装/下载）：只跑 eval，不截图也不退出，外部轮询结果
          if (process.env.RGL_SHOT_KEEP) {
            log.info('SHOT_KEEP 模式：保持运行')
            return
          }
          const image = await mainWindow!.webContents.capturePage()
          fs.writeFileSync(shot, image.toPNG())
          log.info('已输出截图', shot)
        } catch (e) {
          log.error('截图失败', String(e))
        }
        app.quit()
      }, 5500)
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    log.info(`[renderer:${level}] ${message} (${sourceId}:${line})`)
  })

  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // 手柄 / 游戏时的全屏快捷键
  mainWindow.webContents.on('before-input-event', (_e, input) => {    if (input.key === 'F11' && input.type === 'keyDown') {
      mainWindow?.setFullScreen(!mainWindow.isFullScreen())
    }
    if (input.key === 'F12' && input.type === 'keyDown') {
      mainWindow?.webContents.toggleDevTools()
    }
  })
}

/**
 * 无界面命令行模式（供脚本/CI 使用）
 *   rgl --install <版本> [--dir <游戏目录>]
 *   rgl --install-loader <MC版本> <fabric|quilt|forge|neoforge> <加载器版本> [--dir <游戏目录>]
 */
async function runCli(argv: string[]): Promise<void> {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const dirArg = arg('--dir')
  const gameDir = dirArg ? path.resolve(dirArg) : store.settings.gameDir
  // --dir 只在本次进程里生效（不落盘），这样 contentDirFor/内容目录判断也跟着走同一个目录
  if (dirArg) store.settings.gameDir = gameDir
  const report = (p: { progress: number; message: string }): void => {
    process.stdout.write(`\r[${(p.progress * 100).toFixed(1).padStart(5)}%] ${p.message.slice(0, 70).padEnd(70)}`)
  }
  try {
    if (argv.includes('--apply-update')) {
      // 更新助手：新版本 exe 自己等旧进程退出、覆盖目标、再拉起
      const i = argv.indexOf('--apply-update')
      const target = argv[i + 1]
      const src = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
      log.info('更新助手启动', target, src)
      await applyUpdateFile(target, src)
      app.exit(0)
      return
    }
    if (argv.includes('--set-isolated')) {
      const i = argv.indexOf('--set-isolated')
      const [id, on] = argv.slice(i + 1, i + 3)
      await setIsolated(id, on !== '0')
      process.stdout.write(`\n${JSON.stringify(isolationInfo(id))}\n`)
    } else if (argv.includes('--isolation-info')) {
      const i = argv.indexOf('--isolation-info')
      process.stdout.write(`\n${JSON.stringify(isolationInfo(argv[i + 1]))}\n`)
    } else if (argv.includes('--install')) {      const version = arg('--install')!
      log.info('CLI 安装原版', version, gameDir)
      await installVanilla(gameDir, version, report)
      process.stdout.write('\n安装完成\n')
    } else if (argv.includes('--prefetch-forge')) {
      const i = argv.indexOf('--prefetch-forge')
      const [mc, ver, kind] = argv.slice(i + 1, i + 4)
      const { forgeInstallerUrl, neoforgeInstallerUrl, prefetchInstallerLibraries } = await import(
        './core/install/loaders'
      )
      const { downloadFile } = await import('./core/downloader')
      const cacheDir = path.join(app.getPath('userData'), 'rgl', 'installers')
      fs.mkdirSync(cacheDir, { recursive: true })
      const url =
        kind === 'neoforge' ? neoforgeInstallerUrl(ver) : forgeInstallerUrl(mc, ver)
      const jar = path.join(cacheDir, `test-${kind ?? 'forge'}-${ver}.jar`)
      const t0 = Date.now()
      if (!fs.existsSync(jar)) await downloadFile(url, jar)
      process.stdout.write(`\n安装器就绪 ${(fs.statSync(jar).size / 1048576).toFixed(1)}MB\n`)
      const t1 = Date.now()
      const r = await prefetchInstallerLibraries(jar, gameDir, (done, total, cur, extra) =>
        report({ progress: done / Math.max(total, 1), message: `预取 ${done}/${total} ${cur}` })
      )
      process.stdout.write(
        `\n预取完成：${r.total} 个库，用时 ${((Date.now() - t1) / 1000).toFixed(1)}s（安装器下载 ${(
          (t1 - t0) / 1000
        ).toFixed(1)}s）\n`
      )
    } else if (argv.includes('--install-curse')) {
      const i = argv.indexOf('--install-curse')
      const [input, mc] = argv.slice(i + 1, i + 3)
      const { parseCurseRef, getCfProject, pickCfFile, cfFileUrls } = await import('./core/curseforge')
      const { downloadFile } = await import('./core/downloader')
      const { installModpack } = await import('./core/modpack')
      const ref = parseCurseRef(input)
      if (!ref) throw new Error('无法识别链接')
      const project = await getCfProject({ ...ref, kind: 'mc-modpacks' })
      process.stdout.write(`\n项目：${project.title} (${project.id}) · 文件 ${project.files.length} 个\n`)
      const file = pickCfFile(project, { gameVersion: mc || undefined, fileId: ref.fileId })
      if (!file) throw new Error('没有可用文件')
      process.stdout.write(`\n下载：${file.name} · ${(file.size / 1048576).toFixed(1)}MB · MC ${file.version}\n`)
      const tmp = path.join(app.getPath('userData'), 'rgl', 'tmp', `cf-pack-${file.id}.zip`)
      fs.mkdirSync(path.dirname(tmp), { recursive: true })
      await downloadFile(
        cfFileUrls(file.id, file.name),
        tmp,
        (received, total) =>
          report({
            progress: total ? 0.03 + Math.min(1, received / total) * 0.07 : 0.06,
            message: `下载整合包 ${(received / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)} MB`
          }),
        file.size || undefined,
        true
      )
      const r = await installModpack(gameDir, tmp, '', (p) => report(p))
      process.stdout.write(
        `\n整合包安装完成：${r.name} -> ${r.versionId}\nskipped=${r.skipped.length}\n${r.skipped.slice(0, 10).join('\n')}\n`
      )
    } else if (argv.includes('--install-mod')) {
      const i = argv.indexOf('--install-mod')
      const [projectId, mc = '', loader = ''] = argv.slice(i + 1, i + 4)
      const { listProjectVersions, installWithDependencies } = await import('./core/modrinth')
      const list = await listProjectVersions(projectId, mc || undefined, loader || undefined)
      if (!list.length) throw new Error('没有匹配版本')
      const dest = path.join(gameDir, 'mods')
      const r = await installWithDependencies({
        version: list[0],
        destDir: dest,
        gameVersion: mc || undefined,
        loader: loader || undefined,
        rootProjectId: projectId,
        onProgress: (m) => report({ progress: 0.5, message: m })
      })
      process.stdout.write(
        `\n安装 ${list[0].fileName}\n已安装（${r.installed.length}）：${r.installed.join(', ')}\n缺前置（${r.missing.length}）：${r.missing
          .map((m) => m.projectId)
          .join(', ')}\n`
      )
    } else if (argv.includes('--install-mrpack')) {
      // 便于命令行自测 Modrinth 整合包安装：传项目 id（或 slug）与可选 MC 版本
      const i = argv.indexOf('--install-mrpack')
      const [projectId, mc] = argv.slice(i + 1, i + 3)
      const { listProjectVersions } = await import('./core/modrinth')
      const { downloadFile } = await import('./core/downloader')
      const { installModpack } = await import('./core/modpack')
      const list = await listProjectVersions(projectId, mc || undefined)
      const pick = list.find((v) => v.fileName.endsWith('.mrpack')) ?? list[0]
      if (!pick) throw new Error('没有匹配版本')
      process.stdout.write(`\n整合包：${pick.name} · ${pick.fileName}\n`)
      const tmp = path.join(app.getPath('userData'), 'rgl', 'tmp', pick.fileName)
      fs.mkdirSync(path.dirname(tmp), { recursive: true })
      await downloadFile(pick.downloadUrl, tmp, undefined, pick.fileSize || undefined)
      const r = await installModpack(gameDir, tmp, '', (p) => report(p))
      process.stdout.write(`\n整合包安装完成：${r.name} -> ${r.versionId}\nskipped=${r.skipped.length}\n`)
    } else if (argv.includes('--install-cf-file')) {
      // 按精确 fileID 安装 CurseForge 整合包（与界面里“选版本安装”走同一条链路）
      const i = argv.indexOf('--install-cf-file')
      const [fileId, fileName, fileSize] = argv.slice(i + 1, i + 4)
      if (!fileId || !fileName) throw new Error('用法：--install-cf-file <fileId> <fileName> [fileSize]')
      const { downloadFile } = await import('./core/downloader')
      const { installModpack } = await import('./core/modpack')
      const { cfFileUrls } = await import('./core/curseforge')
      const tmp = path.join(app.getPath('userData'), 'rgl', 'tmp', `cf-pack-${fileId}.zip`)
      fs.mkdirSync(path.dirname(tmp), { recursive: true })
      process.stdout.write(`\n下载整合包文件 ${fileName}\n`)
      await downloadFile(
        cfFileUrls(Number(fileId), fileName),
        tmp,
        undefined,
        fileSize ? Number(fileSize) : undefined,
        true
      )
      const r = await installModpack(gameDir, tmp, store.settings.curseforgeApiKey, (p) => report(p))
      process.stdout.write(`\n整合包安装完成：${r.name} -> ${r.versionId}\nskipped=${r.skipped.length}\n`)
    } else if (argv.includes('--test-ms-window')) {
      // 验证内嵌登录窗口能正常渲染微软授权页（有些站点会拒绝 Electron 内置浏览器）
      const { BrowserWindow } = await import('electron')
      const { liveAuthUrl } = await import('./core/auth/microsoft')
      const w = new BrowserWindow({ width: 520, height: 720, show: true, autoHideMenuBar: true })
      await w.loadURL(liveAuthUrl())
      await new Promise((r) => setTimeout(r, 6000))
      const png = path.join(process.cwd(), 'docs', 'ms-login-window.png')
      fs.mkdirSync(path.dirname(png), { recursive: true })
      fs.writeFileSync(png, (await w.webContents.capturePage()).toPNG())
      process.stdout.write(`\n登录窗口截图：${png}\n标题：${w.getTitle()}\n`)
      w.close()
    } else if (argv.includes('--install-optifine')) {
      const i = argv.indexOf('--install-optifine')
      const [mc, type, patch] = argv.slice(i + 1, i + 4)
      const { listOptifineVersions } = await import('./core/install/optifine')
      const { installOptifineVersion } = await import('./core/install')
      const builds = await listOptifineVersions(mc)
      const build = builds.find((b) => b.type === type && b.patch === patch)
      if (!build) throw new Error(`未找到 OptiFine ${mc} ${type} ${patch}`)
      const r = await installOptifineVersion(gameDir, mc, build, (p) => report(p))
      process.stdout.write(`\nOptiFine 安装完成：${r.versionId}\n`)
    } else if (argv.includes('--install-optifine-mod')) {
      const i = argv.indexOf('--install-optifine-mod')
      const [mc, type, patch, vid] = argv.slice(i + 1, i + 5)
      const { listOptifineVersions } = await import('./core/install/optifine')
      const { installOptifineIntoInstance } = await import('./core/install')
      const { contentDirFor } = await import('./core/instance')
      const builds = await listOptifineVersions(mc)
      const build = builds.find((b) => b.type === type && b.patch === patch)
      if (!build) throw new Error(`未找到 OptiFine ${mc} ${type} ${patch}`)
      await setIsolated(vid, true)
      const r = await installOptifineIntoInstance(gameDir, mc, build, vid, report, contentDirFor(vid))
      process.stdout.write(`\nOptiFine 已作为模组放入：${r.file}\n`)
    } else if (argv.includes('--dry-launch')) {
      const vid = arg('--dry-launch')!
      const { createOfflineAccount } = await import('./core/auth/offline')
      const { buildLaunchCommand } = await import('./core/launch')
      const account = createOfflineAccount('Tester')
      const { contentDirFor } = await import('./core/instance')
      const cmd = await buildLaunchCommand({
        versionId: vid,
        gameDir,
        account,
        options: { versionId: vid, accountId: account.id },
        instanceDir: contentDirFor(vid)
      })
      process.stdout.write(`\nJava: ${cmd.javaPath}\nCWD: ${cmd.cwd}\n`)
      process.stdout.write(`Classpath: ${cmd.classpath.length} 项\n`)
      process.stdout.write(`Args:\n${cmd.args.join('\n')}\n`)
    } else if (argv.includes('--install-forge')) {
      const i = argv.indexOf('--install-forge')
      const [mc, ver, ofType, ofPatch] = argv.slice(i + 1, i + 5)
      const { installForgeWithOptifine } = await import('./core/install')
      const { listOptifineVersions } = await import('./core/install/optifine')
      let of: { type: string; patch: string; filename: string } | null = null
      if (ofType && ofPatch) {
        const builds = await listOptifineVersions(mc)
        const hit = builds.find((b) => b.type === ofType && b.patch === ofPatch)
        if (!hit) throw new Error(`未找到 OptiFine ${mc} ${ofType} ${ofPatch}`)
        of = { type: hit.type, patch: hit.patch, filename: hit.filename }
      }
      const r = await installForgeWithOptifine(gameDir, mc, ver, of, report, async (vid) => {
        await setIsolated(vid, true)
      })
      process.stdout.write(`\nForge 安装完成：${r.versionId}${r.optifineFile ? `\nOptiFine：${r.optifineFile}` : ''}\n`)
    } else if (argv.includes('--install-loader')) {
      const i = argv.indexOf('--install-loader')
      const [mc, loader, loaderVersion] = argv.slice(i + 1, i + 4)
      log.info('CLI 安装加载器', mc, loader, loaderVersion, gameDir)
      await installLoader(gameDir, mc, loader as never, loaderVersion, report)
      process.stdout.write('\n安装完成\n')
    } else if (argv.includes('--fabric-api-versions')) {
      const mc = arg('--fabric-api-versions')!
      const { listProjectVersions } = await import('./core/modrinth')
      const { FABRIC_API_PROJECT } = await import('./core/install')
      const list = await listProjectVersions(FABRIC_API_PROJECT, mc, 'fabric')
      process.stdout.write(`\n${list.slice(0, 12).map((v) => v.versionNumber).join('\n')}\n`)
    } else if (argv.includes('--install-fabric')) {
      const i = argv.indexOf('--install-fabric')
      const [mc, loaderVersion, apiId] = argv.slice(i + 1, i + 4)
      const { installFabricWithApi } = await import('./core/install')
      const r = await installFabricWithApi(gameDir, mc, loaderVersion, apiId || null, report, async (vid) => {
        if (argv.includes('--isolate')) await setIsolated(vid, true)
      })
      process.stdout.write(`\n完成: ${JSON.stringify(r)}\n`)
    } else if (argv.includes('--addon-support')) {
      const mc = arg('--addon-support')!
      const { addonSupport } = await import('./core/install/addons')
      const info = await addonSupport(mc)
      process.stdout.write(`\n${mc}: ${JSON.stringify(info)}\n`)
    } else if (argv.includes('--companion-versions')) {
      const i = argv.indexOf('--companion-versions')
      const [kind, mc] = argv.slice(i + 1, i + 3)
      const { listCompanionVersions } = await import('./core/install')
      const list = await listCompanionVersions(kind as never, mc)
      process.stdout.write(`\n${kind} @ ${mc}（${list.length} 个）:\n${list.slice(0, 12).map((v) => v.versionNumber).join('\n')}\n`)
    } else if (argv.includes('--labymod-versions')) {
      const i = argv.indexOf('--labymod-versions')
      const mc = argv[i + 1]
      const { listLabyModBuilds } = await import('./core/install/labymod')
      const list = await listLabyModBuilds(mc)
      process.stdout.write(`\n${mc} 可用：${JSON.stringify(list, null, 2)}\n`)
    } else if (argv.includes('--install-labymod')) {
      const i = argv.indexOf('--install-labymod')
      const [mc, channel = 'production'] = argv.slice(i + 1, i + 3)
      const { installLabyMod } = await import('./core/install/labymod')
      const r = await installLabyMod(gameDir, mc, channel as 'production' | 'snapshot', (p) =>
        report(p)
      )
      if (argv.includes('--isolate')) await setIsolated(r.versionId, true)
      process.stdout.write(`\n完成: ${JSON.stringify(r)}\n`)
    } else if (argv.includes('--install-with-companion')) {
      const i = argv.indexOf('--install-with-companion')
      const [mc, loader, loaderVersion, companion, companionVersion] = argv.slice(i + 1, i + 6)
      const { installLoaderWithCompanion } = await import('./core/install')
      const r = await installLoaderWithCompanion(
        gameDir,
        mc,
        loader as 'fabric' | 'quilt',
        loaderVersion,
        companion === 'none' ? null : (companion as never),
        companionVersion && companionVersion !== 'none' ? companionVersion : null,
        report,
        async (vid) => {
          if (argv.includes('--isolate')) await setIsolated(vid, true)
        }
      )
      process.stdout.write(`\n完成: ${JSON.stringify(r)}\n`)
    } else if (argv.includes('--install-companion')) {
      const i = argv.indexOf('--install-companion')
      const [versionId, kind, versionArg] = argv.slice(i + 1, i + 4)
      const { listCompanionVersions } = await import('./core/install')
      const { installWithDependencies } = await import('./core/modrinth')
      const { COMPANIONS } = await import('./core/install/addons')
      const { contentDirFor } = await import('./core/instance')
      const { modsDirFor } = await import('./core/mods')
      const def = COMPANIONS[kind as keyof typeof COMPANIONS]
      const mc = /(\d+\.\d+(?:\.\d+)?)$/.exec(versionId)?.[1] ?? ''
      const list = await listCompanionVersions(kind as never, mc)
      const ver = !versionArg || versionArg === 'latest' ? list[0] : (list.find((v) => v.id === versionArg) ?? list[0])
      if (!ver) throw new Error(`${kind} 没有支持 ${mc} 的版本`)
      const r = await installWithDependencies({
        version: ver,
        destDir: modsDirFor(contentDirFor(versionId)),
        gameVersion: mc,
        loader: def.listingLoader,
        rootProjectId: def.projectId,
        onProgress: (m) => process.stdout.write(`  ${m}\n`)
      })
      process.stdout.write(`\n${kind} ${ver.versionNumber} -> ${JSON.stringify(r)}\n`)
    } else if (argv.includes('--launch-test')) {
      const i = argv.indexOf('--launch-test')
      const [vid, secsArg] = argv.slice(i + 1, i + 3)
      const secs = Number(secsArg) || 45
      const { createOfflineAccount } = await import('./core/auth/offline')
      const { launch, killGame } = await import('./core/launch')
      const { contentDirFor } = await import('./core/instance')
      const account = createOfflineAccount('Tester')
      const r = await launch(
        {
          versionId: vid,
          gameDir,
          account,
          options: { versionId: vid, accountId: account.id },
          instanceDir: contentDirFor(vid)
        },
        (l) => process.stdout.write(`[game] ${l.text}\n`)
      )
      process.stdout.write(`\n已启动 pid=${r.pid}，观察 ${secs}s\n`)
      await new Promise((res) => setTimeout(res, secs * 1000))
      const alive = (await import('./core/launch')).isRunning().running
      process.stdout.write(`\n${secs}s 后${alive ? '仍在运行（启动成功）' : '已退出（可能崩溃，见上方日志）'}\n`)
      await killGame()
      await new Promise((res) => setTimeout(res, 1500))
    } else if (argv.includes('--flatten')) {
      const vid = arg('--flatten')!
      const r = await flattenVersion(gameDir, vid)
      process.stdout.write(`\n摊平 ${vid}: ${JSON.stringify(r)}\n`)
    } else if (argv.includes('--flatten-all')) {
      const removed = await flattenAll(gameDir)
      process.stdout.write(`\n摊平完成，删除 ${removed.length} 个目录: ${removed.join(', ')}\n`)
    }
    app.exit(0)
  } catch (e) {
    process.stdout.write(`\n失败: ${String(e)}\n`)
    log.error('CLI 失败', String(e))
    app.exit(1)
  }
}

const cliMode =
  process.argv.includes('--install') ||  process.argv.includes('--install-loader') ||
  process.argv.includes('--install-forge') ||
  process.argv.includes('--prefetch-forge') ||
  process.argv.includes('--install-curse') ||
  process.argv.includes('--install-mrpack') ||
  process.argv.includes('--install-cf-file') ||
  process.argv.includes('--install-mod') ||
  process.argv.includes('--test-ms-window') ||
  process.argv.includes('--install-optifine') ||
  process.argv.includes('--install-optifine-mod') ||
  process.argv.includes('--set-isolated') ||
  process.argv.includes('--isolation-info') ||
  process.argv.includes('--flatten') ||
  process.argv.includes('--flatten-all') ||
  process.argv.includes('--install-fabric') ||
  process.argv.includes('--fabric-api-versions') ||
  process.argv.includes('--addon-support') ||
  process.argv.includes('--companion-versions') ||
  process.argv.includes('--install-with-companion') ||
  process.argv.includes('--install-labymod') ||
  process.argv.includes('--labymod-versions') ||
  process.argv.includes('--install-companion') ||
  process.argv.includes('--dry-launch') ||
  process.argv.includes('--launch-test') ||
  process.argv.includes('--apply-update')

// 单实例：同一份配置只允许一个启动器在跑。多开不仅会抢配置，还会把正在更新的 exe 锁住，
// 更新助手覆盖文件时一直 EBUSY，表现就是「更新完成还是原版本」。
// 命令行模式和更新助手不参与（它们本来就该独立运行）。
if (!cliMode) {
  if (!app.requestSingleInstanceLock()) {
    app.exit(0)
  } else {
    app.on('second-instance', () => {
      const w = getMainWindow()
      if (!w) return
      if (w.isMinimized()) w.restore()
      w.show()
      w.focus()
    })
  }
}

app.whenReady().then(async () => {
  mark('electron 就绪')
  registerIpc()
  if (cliMode) {
    await runCli(process.argv.slice(1))
    return
  }
  // 先把窗口建出来，用户先看到界面；清理/迁移/实例归一这些体力活全部挪到窗口之后，
  // 它们在慢盘上要几秒，挡在 createWindow 前面就是纯等待
  createWindow()
  mark('窗口已创建')
  log.info('启动器已启动', process.platform, process.arch)

  void (async () => {
    try {
      // 更新上来以后，把同目录里带版本号的旧启动器清掉
      cleanupOldLaunchers()
      // 上一轮更新留下的下载包 / 助手临时目录也一并清掉
      cleanupUpdateLeftovers()
      // 自动清理：整合包解压目录、natives、更新残留
      await sweepLaunchCaches()
      // 默认游戏目录改成启动器同级 .minecraft；旧默认路径的配置顺手搬一次
      const migrated = migrateGameDirIfNeeded(store.settings.gameDir)
      if (migrated.changed) {
        store.patchSettings({ gameDir: migrated.gameDir })
        log.info('默认游戏目录已切换为', migrated.gameDir)
      }
      // 指向已不存在的实例目录（历史测试残留）清掉，避免整合包页出现幽灵实例
      const stale = Object.entries(store.settings.instanceDirs ?? {}).filter(([, dir]) => {
        try {
          return !fs.existsSync(dir)
        } catch {
          return true
        }
      })
      if (stale.length) {
        const dirs = { ...(store.settings.instanceDirs ?? {}) }
        for (const [k] of stale) delete dirs[k]
        store.patchSettings({ instanceDirs: dirs })
        log.info('清理失效实例目录', stale.map(([k]) => k).join(', '))
      }
      ensureDir(store.settings.gameDir)
      // 所有版本统一升级为完整实例：versions/<版本> 自带 mods/saves/config
      await ensureAllInstances().catch((e) => log.warn('初始化实例目录失败', String(e)))
      // 把历史带 inheritsFrom 的版本摊平成单文件夹实例（PCL2-CE 那种结构）
      await flattenAll(store.settings.gameDir).catch((e) => log.warn('摊平版本失败', String(e)))
      mark('后台维护完成')
    } catch (e) {
      log.warn('启动后台维护失败', String(e))
    }
    // 更新助手退出时还会占用 update 里的文件，隔几秒补几刀，直到删干净为止
    const retryDelays = [6000, 20000, 45000, 120000]
    const retryUpdate = (i: number): void => {
      if (i >= retryDelays.length) {
        if (hasUpdateLeftovers()) log.warn('更新残留仍有文件被占用，下次启动再清')
        return
      }
      setTimeout(() => {
        void sweepUpdateLeftovers()
          .then((n) => {
            if (n > 0) log.info(`补清更新残留：${(n / 1048576).toFixed(1)}MB`)
            if (hasUpdateLeftovers()) retryUpdate(i + 1)
          })
          .catch(() => retryUpdate(i + 1))
      }, retryDelays[i]).unref()
    }
    retryUpdate(0)
  })()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

process.on('uncaughtException', (e) => log.error('未捕获异常', String(e?.stack ?? e)))
process.on('unhandledRejection', (e) => log.error('未处理的 Promise 拒绝', String(e)))

