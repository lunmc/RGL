import fs from 'node:fs'
import path from 'node:path'
import type { Account, Settings } from '../shared/types'
import { defaultGameDir, launcherDataDir } from './paths'
import { log } from './log'

interface StoreShape {
  settings: Settings
  accounts: Account[]
  activeAccountId: string | null
}

const DEFAULT_SETTINGS: Settings = {
  gameDir: '',
  javaPath: null,
  maxMemory: 4096,
  minMemory: 512,
  jvmArgs: '',
  windowWidth: 1280,
  windowHeight: 720,
  fullscreen: false,
  launchWindowAction: 'keep',
  closeAction: 'quit',
  askOnClose: true,
  downloadSource: 'bmclapi',
  concurrency: 80,
  downloadDir: '',
  language: 'zh-CN',
  gamepadEnabled: true,
  gamepadDeadzone: 0.18,
  gamepadRepeatDelay: 380,
  modSource: 'modrinth',
  curseforgeApiKey: '',
  msClientId: '',
  isolatedInstances: {},
  instanceDirs: {},
  autoIsolateNew: false
}

let cache: StoreShape | null = null

function storeFile(): string {
  return path.join(launcherDataDir(), 'launcher.json')
}

function load(): StoreShape {
  if (cache) return cache
  const file = storeFile()
  let raw: Partial<StoreShape> = {}
  try {
    if (fs.existsSync(file)) raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    log.warn('读取配置失败，使用默认值', e)
  }
  cache = {
    settings: { ...DEFAULT_SETTINGS, ...(raw.settings ?? {}) },
    accounts: raw.accounts ?? [],
    activeAccountId: raw.activeAccountId ?? null
  }
  if (!cache.settings.gameDir) cache.settings.gameDir = defaultGameDir()
  // 旧版本默认值 16 / 32 是「界面里存着、没真正接满下载器」的年代留下的，
  // 沿用下来只会拖慢下载；这里把旧默认值抬到新的 80，用户手动调过的其它值不动
  {
    const c = cache.settings.concurrency
    if (!(c >= 16) || c === 16 || c === 32) cache.settings.concurrency = 80
  }
  if (!cache.activeAccountId && cache.accounts.length) {
    cache.activeAccountId = cache.accounts[0].id
  }
  return cache
}

function persist(): void {
  const data = load()
  const file = storeFile()
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export const store = {
  get settings(): Settings {
    return load().settings
  },
  patchSettings(patch: Partial<Settings>): Settings {
    const data = load()
    data.settings = { ...data.settings, ...patch }
    persist()
    return data.settings
  },
  get accounts(): Account[] {
    return load().accounts
  },
  get activeAccountId(): string | null {
    return load().activeAccountId
  },
  set activeAccountId(id: string | null) {
    load().activeAccountId = id
    persist()
  },
  get activeAccount(): Account | null {
    const data = load()
    return data.accounts.find((a) => a.id === data.activeAccountId) ?? null
  },
  upsertAccount(acc: Account): void {
    const data = load()
    const idx = data.accounts.findIndex(
      (a) => a.id === acc.id || (a.type === acc.type && a.uuid === acc.uuid)
    )
    if (idx >= 0) data.accounts[idx] = { ...data.accounts[idx], ...acc }
    else data.accounts.push(acc)
    if (!data.activeAccountId) data.activeAccountId = acc.id
    persist()
  },
  removeAccount(id: string): void {
    const data = load()
    data.accounts = data.accounts.filter((a) => a.id !== id)
    if (data.activeAccountId === id) data.activeAccountId = data.accounts[0]?.id ?? null
    persist()
  }
}
