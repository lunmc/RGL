import { app, BrowserWindow, Menu, Tray, nativeImage } from 'electron'
import path from 'node:path'
import { store } from './store'
import { log } from './log'
import { TRAY_ICON_DATA_URL } from './trayIcon'

/**
 * 主窗口 / 托盘 / 退出流程的公共入口。
 * index.ts 负责创建窗口并挂 close 拦截，ipc.ts 负责响应界面上的选择，
 * 两边都通过这里拿窗口引用，避免互相 import 造成循环依赖。
 */

let win: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false

export function setMainWindow(w: BrowserWindow | null): void {
  win = w
}

export function getMainWindow(): BrowserWindow | null {
  return win && !win.isDestroyed() ? win : null
}

export function isQuitting(): boolean {
  return quitting
}

/** 更新流程等需要真正退出时先标记，避免被「最小化到托盘」拦住 */
export function markQuitting(): void {
  quitting = true
}

/** 托盘图标：优先用内嵌 base64，兼容打包后 asar 里没有 resources 目录的情况 */
function buildTrayImage(): Electron.NativeImage {
  let img = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL)
  if (img.isEmpty()) img = nativeImage.createFromPath(path.join(__dirname, '../../resources/icon.png'))
  if (img.isEmpty()) img = nativeImage.createFromPath(path.join(process.resourcesPath ?? '', 'icon.png'))
  if (img.isEmpty()) return nativeImage.createEmpty()
  return img.resize({ width: 16, height: 16 })
}

export function ensureTray(): Tray | null {
  if (tray) return tray
  try {
    const img = buildTrayImage()
    if (img.isEmpty()) log.warn('托盘图标为空，检查内嵌图标数据')
    else log.info(`托盘图标就绪 ${img.getSize().width}x${img.getSize().height}`)
    tray = new Tray(img)
    tray.setToolTip('Rastar Group Launcher')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主界面', click: () => showMain() },
        { type: 'separator' },
        { label: '彻底退出', click: () => quitApp() }
      ])
    )
    tray.on('click', () => showMain())
    tray.on('double-click', () => showMain())
    log.info('托盘图标已创建')
  } catch (e) {
    log.warn('创建托盘失败', String(e))
    tray = null
  }
  return tray
}

export function hideToTray(): void {
  ensureTray()
  const w = getMainWindow()
  if (w) w.hide()
}

export function showMain(): void {
  const w = getMainWindow()
  if (!w) return
  if (w.isMinimized()) w.restore()
  w.show()
  w.focus()
}

export function quitApp(): void {
  markQuitting()
  if (tray) {
    tray.destroy()
    tray = null
  }
  app.quit()
}

/** 启动游戏后按设置处理启动器窗口 */
export function applyLaunchWindowAction(): void {
  const action = store.settings.launchWindowAction
  if (action === 'minimize') getMainWindow()?.minimize()
  else if (action === 'quit') quitApp()
}
