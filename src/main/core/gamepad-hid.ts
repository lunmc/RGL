import { createRequire } from 'node:module'
import type { HidDevice } from '../../shared/types'
import { log } from '../log'

/**
 * 原生 HID 层（可选依赖 node-hid）
 * 作用：
 *  1. 枚举系统 HID 设备，识别 XInput / GIP / Switch / DualShock / DualSense / Steam Deck
 *  2. 对浏览器 Gamepad API 不暴露的设备做原始报文读取（诊断 + 自定义映射）
 * 未安装 node-hid 时整体降级为「仅 Gamepad API」，不影响启动器运行。
 */

const require = createRequire(import.meta.url)

type HidModule = {
  devices(): { vendorId: number; productId: number; path: string; product?: string; manufacturer?: string; interface?: number; usagePage?: number; usage?: number; release?: number; serialNumber?: string }[]
  HID: new (path: string) => {
    on(event: 'data', cb: (data: Buffer) => void): void
    on(event: 'error', cb: (err: Error) => void): void
    read(timeout?: number): number[]
    write(data: number[]): number
    close(): void
    getFeatureReport(id: number, length: number): number[]
  }
}

let hidModule: HidModule | null | undefined

function getHid(): HidModule | null {
  if (hidModule !== undefined) return hidModule
  try {
    hidModule = require('node-hid') as HidModule
    log.info('node-hid 已加载，原生 HID 层可用')
  } catch (e) {
    hidModule = null
    log.warn('node-hid 不可用，降级为 Web Gamepad API', String(e))
  }
  return hidModule
}

export function hidAvailable(): boolean {
  return !!getHid()
}

export function classify(vendorId: number, productId: number): HidDevice['family'] {
  switch (vendorId) {
    case 0x045e: // Microsoft
      if (productId === 0x028e || productId === 0x028f || productId === 0x0719) return 'xinput'
      return 'gip'
    case 0x054c: // Sony
      return productId === 0x0ce6 || productId === 0x0df2 ? 'dualsense' : 'dualshock'
    case 0x057e: // Nintendo
      return 'switch'
    case 0x28de: // Valve
      return 'steamdeck'
    default:
      return 'generic'
  }
}

const GAMEPAD_HINT = /gamepad|joystick|controller|xbox|dualshock|dualsense|wireless controller|switch|joy-con|pro controller/i

export function listHidDevices(): HidDevice[] {
  const hid = getHid()
  if (!hid) return []
  try {
    return hid
      .devices()
      .filter((d) => {
        const name = `${d.product ?? ''} ${d.manufacturer ?? ''}`
        if (GAMEPAD_HINT.test(name)) return true
        // 已知厂商直接纳入
        return [0x045e, 0x054c, 0x057e, 0x28de, 0x2dc8].includes(d.vendorId)
      })
      .map((d) => ({
        path: d.path,
        vendorId: d.vendorId,
        productId: d.productId,
        product: d.product,
        manufacturer: d.manufacturer,
        usagePage: d.usagePage,
        usage: d.usage,
        interface: d.interface,
        family: classify(d.vendorId, d.productId)
      }))
  } catch (e) {
    log.warn('枚举 HID 设备失败', String(e))
    return []
  }
}

/* ------------------------- 原始报文读取（诊断用） ------------------------- */

const openDevices = new Map<string, InstanceType<HidModule['HID']>>()

export function openHid(path: string): { ok: boolean; message: string } {
  const hid = getHid()
  if (!hid) return { ok: false, message: 'node-hid 未安装' }
  if (openDevices.has(path)) return { ok: true, message: '已打开' }
  try {
    const dev = new hid.HID(path)
    dev.on('error', (e) => log.warn('HID 错误', path, e.message))
    openDevices.set(path, dev)
    return { ok: true, message: '已打开' }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
}

export function closeHid(path: string): void {
  const dev = openDevices.get(path)
  if (!dev) return
  try {
    dev.close()
  } catch {
    /* ignore */
  }
  openDevices.delete(path)
}

/** 读取一次原始报文（十六进制） */
export function readHid(path: string, timeout = 60): { data: string } | null {
  const dev = openDevices.get(path)
  if (!dev) return null
  try {
    const bytes = dev.read(timeout)
    if (!bytes?.length) return null
    return { data: Buffer.from(bytes).toString('hex') }
  } catch {
    return null
  }
}

/**
 * GIP（Xbox One/Series 私有协议）报文解析辅助
 * 真实报文形如: 0x20 <len> 0x00 0x01 <cmd...>
 * 这里仅做指令名映射，便于调试与后续自定义驱动扩展
 */
export const GIP_COMMANDS: Record<number, string> = {
  0x00: 'ACK',
  0x01: 'ANNOUNCE',
  0x02: 'STATUS',
  0x03: 'IDENTIFY',
  0x04: 'POWER_MODE',
  0x05: 'AUTHENTICATE',
  0x06: 'GUIDE_BUTTON',
  0x07: 'RUMBLE',
  0x09: 'INPUT',
  0x0a: 'LED',
  0x0b: 'SERIAL',
  0x0c: 'INPUT_BATTERY',
  0x0d: 'AUDIO'
}

export function decodeGip(hex: string): { command: string; payload: string } | null {
  try {
    const buf = Buffer.from(hex, 'hex')
    if (buf.length < 5) return null
    const cmd = buf[4]
    return {
      command: GIP_COMMANDS[cmd] ?? `0x${cmd.toString(16)}`,
      payload: buf.subarray(5).toString('hex')
    }
  } catch {
    return null
  }
}
