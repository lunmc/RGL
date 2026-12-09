import type { Account } from '../../../shared/types'
import { fetchJson } from '../http'
import { log } from '../../log'

/**
 * 微软账号登录（OAuth 2.0 设备码流程 / Device Code Flow）
 * 无需内嵌浏览器、无需回调端口，适配手柄操作（电视/掌机场景）
 *
 * 需要 Azure 应用（公共客户端，允许设备代码流）。
 * 默认使用启动器内置的公共 client id，也可在设置中填入自建应用 id。
 */
const DEFAULT_CLIENT_ID = '00000000402b5328' // 兼容旧 Live 公共客户端；建议替换为自建 Azure 应用
const SCOPE = 'XboxLive.signin offline_access'

const AUTHORITY = 'https://login.microsoftonline.com/consumers/oauth2/v2.0'

export interface DeviceCodeInfo {
  deviceCode: string
  userCode: string
  verificationUri: string
  expiresIn: number
  interval: number
  message: string
}

interface TokenResponse {
  access_token: string
  refresh_token?: string
  expires_in: number
  token_type: string
  error?: string
  error_description?: string
}

function clientId(custom?: string): string {
  return custom?.trim() || DEFAULT_CLIENT_ID
}

export async function startDeviceCode(customClientId?: string): Promise<DeviceCodeInfo> {
  const body = new URLSearchParams({
    client_id: clientId(customClientId),
    scope: SCOPE
  })
  const res = await fetch(`${AUTHORITY}/devicecode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(`设备码申请失败: ${data.error_description ?? data.error ?? res.status}`)
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresIn: data.expires_in,
    interval: data.interval ?? 5,
    message: data.message
  }
}

export async function pollDeviceCode(
  deviceCode: string,
  customClientId?: string
): Promise<{ status: 'pending' | 'slow' | 'ok'; account?: Account; error?: string }> {
  const body = new URLSearchParams({
    client_id: clientId(customClientId),
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: deviceCode
  })
  const res = await fetch(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  })
  const data = (await res.json()) as TokenResponse
  if (!res.ok) {
    if (data.error === 'authorization_pending') return { status: 'pending' }
    if (data.error === 'slow_down') return { status: 'slow' }
    return { status: 'pending', error: data.error_description ?? data.error }
  }
  const account = await exchangeForMinecraft(data, customClientId)
  return { status: 'ok', account }
}

export async function refreshMicrosoft(account: Account, customClientId?: string): Promise<Account> {
  if (account.authFlow === 'live') return refreshLive(account)
  if (!account.refreshToken) throw new Error('缺少 refresh token，请重新登录')
  const body = new URLSearchParams({
    client_id: clientId(customClientId),
    grant_type: 'refresh_token',
    refresh_token: account.refreshToken,
    scope: SCOPE
  })
  const res = await fetch(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  })
  const data = (await res.json()) as TokenResponse
  if (!res.ok) throw new Error(`刷新令牌失败: ${data.error_description ?? data.error}`)
  return exchangeForMinecraft(data, customClientId, account)
}

/** MS OAuth token -> Xbox Live -> XSTS -> Minecraft Services */
export async function exchangeForMinecraft(
  token: TokenResponse,
  customClientId?: string,
  previous?: Account,
  rpsPrefix = 'd=',
  authFlow: 'live' | 'msal' = 'msal'
): Promise<Account> {
  // 1. Xbox Live 用户认证
  const xbl = await fetchJson<{ Token: string; DisplayClaims: { xui: { uhs: string }[] } }>(
    'https://user.auth.xboxlive.com/user/authenticate',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        Properties: {
          AuthMethod: 'RPS',
          SiteName: 'user.auth.xboxlive.com',
          RpsTicket: `${rpsPrefix}${token.access_token}`
        },
        RelyingParty: 'http://auth.xboxlive.com',
        TokenType: 'JWT'
      }),
      retries: 1
    }
  )

  // 2. XSTS 授权
  let xsts: { Token: string; DisplayClaims: { xui: { uhs: string }[] } }
  try {
    xsts = await fetchJson('https://xsts.auth.xboxlive.com/xsts/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.Token] },
        RelyingParty: 'rp://api.minecraftservices.com/',
        TokenType: 'JWT'
      }),
      retries: 1
    })
  } catch (e) {
    throw new Error(
      'XSTS 授权失败：该微软账号可能没有 Xbox 档案或所在地区不可用（请先在 xbox.com 创建档案）'
    )
  }

  const uhs = xsts.DisplayClaims.xui[0]?.uhs ?? xbl.DisplayClaims.xui[0]?.uhs

  // 3. 换取 Minecraft 访问令牌
  const mc = await fetchJson<{ access_token: string; expires_in: number; username?: string }>(
    'https://api.minecraftservices.com/authentication/login_with_xbox',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ identityToken: `XBL3.0 x=${uhs};${xsts.Token}` }),
      retries: 1
    }
  )

  // 4. 拉取档案
  const profile = await fetchJson<{ id: string; name: string; skins?: { url: string }[] }>(
    'https://api.minecraftservices.com/minecraft/profile',
    { headers: { Authorization: `Bearer ${mc.access_token}` }, retries: 1 }
  )
  if (!profile?.id) throw new Error('该账号没有 Minecraft: Java Edition 的拥有记录')

  const account: Account = {
    id: previous?.id ?? `ms-${profile.id}`,
    type: 'microsoft',
    name: profile.name,
    uuid: profile.id,
    accessToken: mc.access_token,
    refreshToken: token.refresh_token ?? previous?.refreshToken,
    expiresAt: Date.now() + (mc.expires_in ?? 86400) * 1000,
    avatar: `https://crafatar.com/avatars/${profile.id}?size=96&overlay`,
    authFlow
  }
  log.info('微软账号登录成功', account.name)
  return account
}

/** 检查账号令牌是否即将过期 */
export function needsRefresh(account: Account): boolean {
  if (account.type !== 'microsoft') return false
  if (!account.expiresAt) return true
  return account.expiresAt - Date.now() < 5 * 60 * 1000
}

/* ------------------- 经典 Live 授权（内置应用，开箱可用） ------------------- */

/**
 * 微软账号登录的两条路径：
 * 1. 经典 Live 授权页（下面这套）：内置公开 client id 00000000402b5328，
 *    一个内嵌窗口 + 拦截 oauth20_desktop.srf?code=，不需要 Azure 应用、不需要设备码，
 *    HMCL / PCL 实际上也是走这条或等价路径。
 * 2. 设备码流程（上面）：需要自建 Azure 应用（v2 端点会拒绝旧公共 client id）。
 */
export const LIVE_CLIENT_ID = '00000000402b5328'
export const LIVE_REDIRECT = 'https://login.live.com/oauth20_desktop.srf'
export const LIVE_SCOPE = 'service::user.auth.xboxlive.com::MBI_SSL'
const LIVE_TOKEN_URL = 'https://login.live.com/oauth20_token.srf'

export function liveAuthUrl(): string {
  const p = new URLSearchParams({
    client_id: LIVE_CLIENT_ID,
    response_type: 'code',
    redirect_uri: LIVE_REDIRECT,
    scope: LIVE_SCOPE,
    display: 'touch',
    locale: 'zh_CN',
    prompt: 'select_account'
  })
  return `https://login.live.com/oauth20_authorize.srf?${p.toString()}`
}

async function liveToken(body: URLSearchParams): Promise<TokenResponse> {
  const res = await fetch(LIVE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  })
  const data = (await res.json()) as TokenResponse
  if (!res.ok || !data.access_token) {
    throw new Error(`微软授权失败: ${data.error_description ?? data.error ?? res.status}`)
  }
  return data
}

/** 用授权码换账号 */
export async function exchangeLiveCode(code: string): Promise<Account> {
  const data = await liveToken(
    new URLSearchParams({
      client_id: LIVE_CLIENT_ID,
      code,
      grant_type: 'authorization_code',
      redirect_uri: LIVE_REDIRECT,
      scope: LIVE_SCOPE
    })
  )
  return exchangeForMinecraft(data, undefined, undefined, '', 'live')
}

/** 刷新 Live 授权拿到的令牌 */
export async function refreshLive(account: Account): Promise<Account> {
  if (!account.refreshToken) throw new Error('缺少 refresh token，请重新登录')
  const data = await liveToken(
    new URLSearchParams({
      client_id: LIVE_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: account.refreshToken,
      redirect_uri: LIVE_REDIRECT,
      scope: LIVE_SCOPE
    })
  )
  return exchangeForMinecraft(data, undefined, account, '', 'live')
}
