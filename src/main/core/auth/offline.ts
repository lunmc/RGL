import { createHash } from 'node:crypto'
import type { Account } from '../../../shared/types'

/** 与 Java UUID.nameUUIDFromBytes("OfflinePlayer:" + name) 完全一致 */
export function offlineUuid(name: string): string {
  const md5 = createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest()
  md5[6] = (md5[6] & 0x0f) | 0x30 // version 3
  md5[8] = (md5[8] & 0x3f) | 0x80 // variant
  const hex = md5.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function createOfflineAccount(name: string): Account {
  const trimmed = name.trim()
  if (!/^[A-Za-z0-9_]{1,16}$/.test(trimmed)) {
    throw new Error('离线用户名只能包含字母、数字和下划线，长度 1-16')
  }
  const uuid = offlineUuid(trimmed)
  return {
    id: `offline-${uuid}`,
    type: 'offline',
    name: trimmed,
    uuid,
    avatar: `https://crafatar.com/avatars/${uuid}?size=96&overlay`,
    accessToken: '0',
    expiresAt: 0
  }
}
