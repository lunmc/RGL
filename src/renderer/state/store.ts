import { create } from 'zustand'
import type { Account, InstalledVersion, JavaInfo, LogLine, ProgressEvent, Settings } from '@shared/types'

export type PageKey =
  | 'home'
  | 'versions'
  | 'mods'
  | 'modpacks'
  | 'saves'
  | 'accounts'
  | 'java'
  | 'gamepad'
  | 'settings'

export interface Toast {
  id: number
  msg: string
  type: 'info' | 'success' | 'error'
}

export interface ManifestVersion {
  id: string
  type: string
  releaseTime: string
}

interface AppState {
  page: PageKey
  settings: Settings | null
  accounts: Account[]
  activeAccountId: string | null
  versions: InstalledVersion[]
  manifest: ManifestVersion[]
  javas: JavaInfo[]
  selectedVersion: string | null
  tasks: Record<string, ProgressEvent>
  toasts: Toast[]
  logs: LogLine[]
  running: boolean
  ready: boolean
  padConnected: boolean
  padName: string | null
  padFamily: string | null
  /** 手柄测试模式：屏蔽界面导航，只做按键显示 */
  padCapture: boolean

  setPage: (p: PageKey) => void
  setSelectedVersion: (id: string | null) => void
  setPad: (p: { connected: boolean; name?: string | null; family?: string | null }) => void
  setPadCapture: (v: boolean) => void
  init: () => Promise<void>
  refreshVersions: () => Promise<void>
  refreshAccounts: () => Promise<void>
  refreshJavas: () => Promise<void>
  patchSettings: (patch: Partial<Settings>) => Promise<void>
  toast: (msg: string, type?: Toast['type']) => void
  dismissToast: (id: number) => void
  onProgress: (e: ProgressEvent) => void
  pushLog: (l: LogLine | LogLine[]) => void
  clearLogs: () => void
  setRunning: (r: boolean) => void
}

let toastSeq = 0

export const useApp = create<AppState>((set, get) => ({
  page: 'home',
  settings: null,
  accounts: [],
  activeAccountId: null,
  versions: [],
  manifest: [],
  javas: [],
  selectedVersion: null,
  tasks: {},
  toasts: [],
  logs: [],
  running: false,
  ready: false,
  padConnected: false,
  padName: null,
  padFamily: null,
  padCapture: false,

  setPage: (p) => {
    // 离开手柄页时自动解除测试捕获，避免界面被“锁死”
    set(p === 'gamepad' ? { page: p } : { page: p, padCapture: false })
  },
  setSelectedVersion: (id) => set({ selectedVersion: id }),
  setPadCapture: (v) => set({ padCapture: v }),
  setPad: ({ connected, name, family }) =>
    set((s) =>
      s.padConnected === connected && s.padName === (name ?? null) && s.padFamily === (family ?? null)
        ? s
        : { padConnected: connected, padName: name ?? null, padFamily: family ?? null }
    ),

  init: async () => {
    const [settings, accounts, versions, javas] = await Promise.all([
      window.rgl.settings.get(),
      window.rgl.accounts.list(),
      window.rgl.versions.installed(),
      window.rgl.java.list()
    ])
    const selected = settings.instanceDirs ? versions[0]?.id ?? null : versions[0]?.id ?? null
    set({
      settings,
      accounts: accounts.accounts,
      activeAccountId: accounts.activeId,
      versions,
      javas,
      selectedVersion: get().selectedVersion ?? selected,
      ready: true
    })
    window.rgl.versions.manifest().then((m) => set({ manifest: m.versions })).catch(() => {})
  },

  refreshVersions: async () => {
    const versions = await window.rgl.versions.installed()
    const cur = get().selectedVersion
    set({
      versions,
      selectedVersion: cur && versions.some((v) => v.id === cur) ? cur : versions[0]?.id ?? null
    })
  },

  refreshAccounts: async () => {
    const r = await window.rgl.accounts.list()
    set({ accounts: r.accounts, activeAccountId: r.activeId })
  },

  refreshJavas: async () => {
    set({ javas: await window.rgl.java.list() })
  },

  patchSettings: async (patch) => {
    const settings = await window.rgl.settings.set(patch)
    set({ settings })
  },

  toast: (msg, type = 'info') => {
    const id = ++toastSeq
    set({ toasts: [...get().toasts, { id, msg, type }] })
    setTimeout(() => get().dismissToast(id), 4200)
  },

  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

  onProgress: (e) => {
    const tasks = { ...get().tasks }
    const previous = tasks[e.taskId]
    // 下载器换节点或续传时，后端可能重新汇报当前阶段进度；
    // 任务条只展示本任务到达过的最高进度，避免视觉上反复归零。
    tasks[e.taskId] =
      e.status === 'running' && previous?.status === 'running'
        ? { ...e, progress: Math.max(previous.progress, e.progress) }
        : e
    set({ tasks })
    if (e.status === 'done') {
      setTimeout(() => {
        const t = { ...get().tasks }
        if (t[e.taskId]?.status === 'done') {
          delete t[e.taskId]
          set({ tasks: t })
        }
      }, 2500)
      get().refreshVersions()
      get().refreshJavas()
    }
    if (e.status === 'error') {
      // 安装中途失败时，版本目录里可能已经落了 json/jar，刷新一下别让用户重启才看见
      get().refreshVersions()
      get().toast(e.error ?? e.message, 'error')
    }
    if (e.status === 'done') get().toast(e.message === '完成' ? '任务完成' : e.message, 'success')
  },

  pushLog: (input) => {
    const incoming = Array.isArray(input) ? input : [input]
    if (!incoming.length) return
    const logs = [...get().logs, ...incoming]
    const patch: Partial<AppState> = { logs: logs.length > 800 ? logs.slice(-800) : logs }
    if (incoming.some((l) => l.text.includes('游戏进程已退出') || l.text.includes('启动失败'))) patch.running = false
    set(patch)
  },
  clearLogs: () => set({ logs: [] }),
  setRunning: (running) => set({ running })
}))
