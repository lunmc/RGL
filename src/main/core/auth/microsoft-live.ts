import { BrowserWindow } from 'electron'
import type { Account } from '../../../shared/types'
import { exchangeLiveCode, liveAuthUrl, LIVE_REDIRECT } from './microsoft'
import { log } from '../../log'

/**
 * 经典 Live 授权：内嵌窗口打开微软官方登录页，
 * 拦截跳转到 oauth20_desktop.srf?code=xxx 的那一刻，取出 code 后关闭窗口。
 *
 * 为什么不用设备码：设备码走 login.microsoftonline.com/consumers，
 * 旧公共 client id 会被拒绝（AADSTS700016）。而 Live 授权页对它是放行的。
 */
export async function liveInteractiveLogin(parent?: BrowserWindow | null): Promise<Account> {
  const win = new BrowserWindow({
    width: 520,
    height: 720,
    parent: parent ?? undefined,
    modal: Boolean(parent),
    show: true,
    title: '登录 Microsoft 账号',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      partition: 'persist:ms-login'
    }
  })

  const result = await new Promise<string>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }
    const grab = (url: string): boolean => {
      if (!url.startsWith(LIVE_REDIRECT)) return false
      try {
        const u = new URL(url)
        const code = u.searchParams.get('code')
        const err = u.searchParams.get('error_description') ?? u.searchParams.get('error')
        if (code) finish(() => resolve(code))
        else finish(() => reject(new Error(`微软登录失败：${err ?? '未拿到授权码'}`)))
      } catch (e) {
        finish(() => reject(e as Error))
      }
      return true
    }

    win.webContents.on('will-redirect', (e, url) => {
      if (grab(url)) e.preventDefault()
    })
    win.webContents.on('will-navigate', (e, url) => {
      if (grab(url)) e.preventDefault()
    })
    // 有些跳转直接在页面内完成，靠 did-navigate 兜底
    win.webContents.on('did-navigate', (_e, url) => {
      if (!settled) grab(url)
    })
    win.webContents.on('did-fail-load', (_e, code, desc) => {
      if (code === -3) return // 用户中断的加载
      finish(() => reject(new Error(`登录页加载失败：${desc} (${code})`)))
    })
    win.on('closed', () => finish(() => reject(new Error('已取消登录'))))

    win.loadURL(liveAuthUrl()).catch((e) => finish(() => reject(e as Error)))
  })

  if (!win.isDestroyed()) win.close()
  log.info('已取得微软授权码，开始换取账号')
  return exchangeLiveCode(result)
}
