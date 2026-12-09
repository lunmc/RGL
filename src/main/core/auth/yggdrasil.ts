import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Account } from '../../../shared/types'
import { launcherDataDirSafe } from '../../paths'
import { downloadFile, sha1File } from '../downloader'
import { fetchJson } from '../http'
import { log } from '../../log'

/**
 * 外置登录（authlib-injector / Yggdrasil API，兼容 LittleSkin、Blessing Skin 等）
 * 启动时通过 -javaagent:authlib-injector.jar=<apiRoot> 注入
 */

interface YggdrasilAuthResponse {
  accessToken: string
  clientToken: string
  availableProfiles?: { id: string; name: string }[]
  selectedProfile?: { id: string; name: string }
  error?: string
  errorMessage?: string
}

export function normalizeServer(url: string): string {
  let u = url.trim()
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`
  return u.replace(/\/+$/, '')
}

export async function yggdrasilLogin(
  serverRaw: string,
  username: string,
  password: string
): Promise<Account> {
  const server = normalizeServer(serverRaw)
  const clientToken = randomUUID()
  const body = {
    username,
    password,
    clientToken,
    agent: { name: 'Minecraft', version: 1 },
    requestUser: true
  }
  const res = await fetch(`${server}/authserver/authenticate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  })
  const data = (await res.json()) as YggdrasilAuthResponse
  if (!res.ok || !data.accessToken) {
    throw new Error(data.errorMessage || data.error || `外置登录失败 (HTTP ${res.status})`)
  }
  const profile = data.selectedProfile ?? data.availableProfiles?.[0]
  if (!profile) throw new Error('该外置账号没有可用的角色档案')
  return {
    id: `ygg-${profile.id}`,
    type: 'yggdrasil',
    name: profile.name,
    uuid: profile.id,
    accessToken: data.accessToken,
    refreshToken: clientToken,
    authServer: server,
    avatar: `https://crafatar.com/avatars/${profile.id}?size=96&overlay`,
    expiresAt: 0
  }
}

export async function yggdrasilRefresh(account: Account): Promise<Account> {
  if (!account.authServer || !account.refreshToken) throw new Error('缺少外置登录信息')
  const res = await fetch(`${account.authServer}/authserver/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      accessToken: account.accessToken,
      clientToken: account.refreshToken,
      requestUser: true
    })
  })
  const data = (await res.json()) as YggdrasilAuthResponse
  if (!res.ok || !data.accessToken) throw new Error('外置登录令牌刷新失败')
  return { ...account, accessToken: data.accessToken }
}

/** 校验服务器是否支持 authlib-injector */
export async function probeServer(serverRaw: string): Promise<{ ok: boolean; message: string; name?: string }> {
  const server = normalizeServer(serverRaw)
  try {
    const meta = await fetchJson<{ meta?: { serverName?: string; implementationName?: string }; skinDomains?: string[] }>(
      server,
      { retries: 1 }
    )
    return {
      ok: true,
      name: meta.meta?.serverName ?? meta.meta?.implementationName,
      message: `可用（${meta.meta?.implementationName ?? 'authlib-injector'}）`
    }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
}

const INJECTOR_DIR = 'authlib-injector'
const LATEST_JSON = 'https://authlib-injector.yushi.moe/artifact/latest.json'

interface InjectorLatest {
  version: string
  download_url: string
  checksums?: { sha256?: string }
}

let cachedJar: string | null = null

/** 确保本地存在 authlib-injector.jar，返回其绝对路径 */
export async function ensureAuthlibInjector(): Promise<string> {
  if (cachedJar && fs.existsSync(cachedJar)) return cachedJar
  const dir = path.join(launcherDataDirSafe(), INJECTOR_DIR)
  await fsp.mkdir(dir, { recursive: true })
  const latest = await fetchJson<InjectorLatest>(LATEST_JSON, { retries: 2 })
  const jar = path.join(dir, `authlib-injector-${latest.version}.jar`)
  if (!fs.existsSync(jar)) {
    log.info('下载 authlib-injector', latest.version)
    await downloadFile(latest.download_url, jar)
  }
  if (latest.checksums?.sha256) {
    const buf = await fsp.readFile(jar)
    const actual = createHash('sha256').update(buf).digest('hex')
    if (actual !== latest.checksums.sha256) {
      await fsp.rm(jar, { force: true })
      throw new Error('authlib-injector 校验失败')
    }
  }
  cachedJar = jar
  return jar
}

export { sha1File }
