import { Suspense, lazy, useEffect, useState } from 'react'
import { Sidebar } from './components/Sidebar'
import { Toasts, TaskPanel } from './components/Overlays'
import { SelectMenu } from './components/SelectMenu'
import { PadLegend } from './components/PadHints'
import { PackDrop } from './components/PackDrop'
import { UpdatePrompt } from './components/UpdatePrompt'
import { ClosePrompt } from './components/ClosePrompt'
import { useApp } from './state/store'
import { gamepad } from './gamepad/GamepadService'
import { activateFocused, cancelAdjust, endAdjust, focusFirst, moveFocus, overlayOpen } from './gamepad/navigation'
import { closeSelectMenu } from './gamepad/selectMenu'
import { HomePage } from './pages/Home'

// 首屏之外的页面按需加载：把 8 个页面的解析/执行成本从启动路径上挪走，
// 首页先出来，点到别的页再拉代码（本地文件，切换几乎无感）
const VersionsPage = lazy(() => import('./pages/Versions').then((m) => ({ default: m.VersionsPage })))
const ModsPage = lazy(() => import('./pages/Mods').then((m) => ({ default: m.ModsPage })))
const ModpacksPage = lazy(() => import('./pages/Modpacks').then((m) => ({ default: m.ModpacksPage })))
const SavesPage = lazy(() => import('./pages/Saves').then((m) => ({ default: m.SavesPage })))
const AccountsPage = lazy(() => import('./pages/Accounts').then((m) => ({ default: m.AccountsPage })))
const JavaPage = lazy(() => import('./pages/Java').then((m) => ({ default: m.JavaPage })))
const GamepadPage = lazy(() => import('./pages/Gamepad').then((m) => ({ default: m.GamepadPage })))
const SettingsPage = lazy(() => import('./pages/Settings').then((m) => ({ default: m.SettingsPage })))

const PAGE_ORDER = ['home', 'versions', 'mods', 'modpacks', 'saves', 'accounts', 'java', 'gamepad', 'settings'] as const

export default function App() {
  const page = useApp((s) => s.page)
  const ready = useApp((s) => s.ready)
  const init = useApp((s) => s.init)
  const setPage = useApp((s) => s.setPage)
  const onProgress = useApp((s) => s.onProgress)
  const pushLog = useApp((s) => s.pushLog)
  const settings = useApp((s) => s.settings)
  const setPad = useApp((s) => s.setPad)
  const [adjustOn, setAdjustOn] = useState(false)

  useEffect(() => {
    init()
    const offProgress = window.rgl.onProgress(onProgress)
    const offLog = window.rgl.onLog(pushLog)
    return () => {
      offProgress()
      offLog()
    }
  }, [])

  // 记录手柄连接状态（用于按键图标提示），轮询快照以覆盖热插拔
  useEffect(() => {
    const sync = (): void => {
      const pad = gamepad.snapshot()[0]
      setPad({ connected: Boolean(pad), name: pad?.id ?? null, family: pad?.layout.family ?? null })
    }
    sync()
    const timer = setInterval(sync, 800)
    window.addEventListener('gamepadconnected', sync)
    window.addEventListener('gamepaddisconnected', sync)
    return () => {
      clearInterval(timer)
      window.removeEventListener('gamepadconnected', sync)
      window.removeEventListener('gamepaddisconnected', sync)
    }
  }, [])

  // 调节态提示（滑杆 / 下拉 / 数字框）
  useEffect(() => {
    const handler = (e: Event): void => setAdjustOn(Boolean((e as CustomEvent<{ active: boolean }>).detail?.active))
    window.addEventListener('pad-adjust', handler)
    return () => window.removeEventListener('pad-adjust', handler)
  }, [])

  // 鼠标操作或切页时结束“调节态”，避免滑杆卡在调节状态
  useEffect(() => {
    endAdjust()
  }, [page])

  useEffect(() => {
    const onPointer = (): void => endAdjust()
    document.addEventListener('pointerdown', onPointer)
    return () => document.removeEventListener('pointerdown', onPointer)
  }, [])

  // 手柄服务
  useEffect(() => {
    if (!settings) return
    if (!settings.gamepadEnabled) return
    gamepad.setOptions({ deadzone: settings.gamepadDeadzone, repeatDelay: settings.gamepadRepeatDelay })
    gamepad.start()
    const off = gamepad.subscribe((action) => {
      // 手柄测试模式：所有输入只做展示，不操作界面（退出由手柄页自己监听 B）
      if (useApp.getState().padCapture) return
      switch (action) {
        case 'up':
        case 'down':
        case 'left':
        case 'right':
          moveFocus(action)
          break
        case 'confirm':
          activateFocused()
          break
        case 'back': {
          // 手柄打开的下拉菜单：B 先关菜单（焦点还给控件）
          if (closeSelectMenu()) break
          // 正在调值（滑杆/下拉）时，B 先退出调节态
          if (cancelAdjust()) break
          // 有弹窗时交给弹窗的 Esc 处理（关闭并归还焦点），否则回到侧边栏
          if (overlayOpen()) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          } else {
            const first = document.querySelector<HTMLElement>('.sidebar [data-focusable="true"]')
            first?.focus()
          }
          break
        }
        case 'menu': {
          // Start：随时把焦点移回侧边栏导航（弹窗打开时不允许跳到背景）
          if (overlayOpen()) break
          endAdjust()
          const first = document.querySelector<HTMLElement>('.sidebar .nav-item[data-focusable="true"]')
          first?.focus()
          break
        }
        case 'tabLeft': {
          if (overlayOpen()) break
          endAdjust()
          const i = PAGE_ORDER.indexOf(page as (typeof PAGE_ORDER)[number])
          setPage(PAGE_ORDER[(i - 1 + PAGE_ORDER.length) % PAGE_ORDER.length])
          break
        }
        case 'tabRight': {
          if (overlayOpen()) break
          endAdjust()
          const i = PAGE_ORDER.indexOf(page as (typeof PAGE_ORDER)[number])
          setPage(PAGE_ORDER[(i + 1) % PAGE_ORDER.length])
          break
        }
        default:
          break
      }
    })
    const onConnect = (): void => {
      setTimeout(focusFirst, 200)
    }
    window.addEventListener('gamepadconnected', onConnect)
    return () => {
      off()
      window.removeEventListener('gamepadconnected', onConnect)
      gamepad.stop()
    }
  }, [settings?.gamepadEnabled, settings?.gamepadDeadzone, settings?.gamepadRepeatDelay, page])

  if (!ready) {
    return (
      <div style={{ height: '100vh', display: 'grid', placeItems: 'center', color: 'var(--muted)' }}>
        正在加载 Rastar Group Launcher…
      </div>
    )
  }

  return (
    <div className="app">
      <Sidebar />
      <main className="main">
        <Suspense fallback={<div style={{ padding: 24, color: 'var(--muted)' }}>加载中…</div>}>
          {page === 'home' && <HomePage />}
          {page === 'versions' && <VersionsPage />}
          {page === 'mods' && <ModsPage />}
          {page === 'modpacks' && <ModpacksPage />}
          {page === 'saves' && <SavesPage />}
          {page === 'accounts' && <AccountsPage />}
          {page === 'java' && <JavaPage />}
          {page === 'gamepad' && <GamepadPage />}
          {page === 'settings' && <SettingsPage />}
        </Suspense>
      </main>
      <TaskPanel />
      <PackDrop />
      <UpdatePrompt />
      <ClosePrompt />
      <Toasts />
      <SelectMenu />
      <PadLegend />
      {adjustOn && (
        <div className="pad-adjust-tip">
          <span className="pad-key lb">←</span>
          <span className="pad-key rb">→</span> 改值
          <span className="pad-key a">A</span> 完成
          <span className="pad-key b">B</span> 取消
        </div>
      )}
    </div>
  )
}
