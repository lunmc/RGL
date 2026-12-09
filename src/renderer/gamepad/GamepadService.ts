import { PadButton, PadLayout, applyFamilyQuirks, resolveLayout } from './mappings'

export type NavAction = 'up' | 'down' | 'left' | 'right' | 'confirm' | 'back' | 'menu' | 'tabLeft' | 'tabRight'

export interface PadSnapshot {
  index: number
  id: string
  connected: boolean
  timestamp: number
  layout: PadLayout
  buttons: Partial<Record<PadButton, boolean>>
  values: Partial<Record<PadButton, number>>
  axes: { lx: number; ly: number; rx: number; ry: number }
  /** 原始数据（诊断用） */
  rawButtons: { pressed: boolean; value: number }[]
  rawAxes: number[]
}

type Listener = (action: NavAction, pad: PadSnapshot) => void

class GamepadService {
  private pads: PadSnapshot[] = []
  private listeners = new Set<Listener>()
  private raf = 0
  private running = false
  private deadzone = 0.18
  private repeatDelay = 380
  private repeatInterval = 130
  private holdState = new Map<string, { since: number; last: number }>()
  private previous = new Map<string, boolean>()

  start(): void {
    if (this.running) return
    this.running = true
    const loop = (): void => {
      this.poll()
      this.raf = requestAnimationFrame(loop)
    }
    this.raf = requestAnimationFrame(loop)
    window.addEventListener('gamepadconnected', () => this.rumbleHint())
  }

  stop(): void {
    this.running = false
    cancelAnimationFrame(this.raf)
  }

  setOptions(opts: { deadzone?: number; repeatDelay?: number }): void {
    if (opts.deadzone !== undefined) this.deadzone = opts.deadzone
    if (opts.repeatDelay !== undefined) this.repeatDelay = opts.repeatDelay
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  snapshot(): PadSnapshot[] {
    return this.pads
  }

  /** 手动触发一次刷新的快照（Diagnostics 页用） */
  refresh(): PadSnapshot[] {
    this.poll(true)
    return this.pads
  }

  rumble(index = 0, strength = 1): void {
    const pads = navigator.getGamepads?.() ?? []
    const pad = pads[index]
    const actuator = (pad as unknown as { vibrationActuator?: { playEffect: (t: string, p: object) => Promise<unknown> } })
      ?.vibrationActuator
    try {
      actuator?.playEffect('dual-rumble', {
        duration: 70,
        startDelay: 0,
        strongMagnitude: 0.25 * strength,
        weakMagnitude: 0.5 * strength
      })
    } catch {
      /* 部分平台不支持 */
    }
  }

  private rumbleHint(): void {
    this.rumble(0, 0.6)
  }

  private poll(silent = false): void {
    if (!navigator.getGamepads) return
    const raw = navigator.getGamepads()
    const next: PadSnapshot[] = []
    for (const pad of raw) {
      if (!pad || !pad.connected) continue
      const layout = applyFamilyQuirks(resolveLayout(pad.id, pad.mapping), pad)
      const buttons: Partial<Record<PadButton, boolean>> = {}
      const values: Partial<Record<PadButton, number>> = {}
      for (const [name, idx] of Object.entries(layout.buttons) as [PadButton, number][]) {
        const b = pad.buttons[idx]
        if (b) {
          buttons[name] = b.pressed || b.value > 0.4
          values[name] = b.value
        }
      }
      // 十字键通过轴帽实现（部分非标准设备）
      if (!layout.dpadAsButtons) {
        const x = pad.axes[layout.axes.lx] ?? 0
        const y = pad.axes[layout.axes.ly] ?? 0
        const threshold = 0.6
        if (y < -threshold) buttons.dpadUp = true
        if (y > threshold) buttons.dpadDown = true
        if (x < -threshold) buttons.dpadLeft = true
        if (x > threshold) buttons.dpadRight = true
      }
      if (!layout.triggersAsAxes) {
        // 标准映射下扳机是 6/7 按钮，同时保留模拟值
        const lt = pad.buttons[6]
        const rt = pad.buttons[7]
        if (lt) values.lt = Math.max(values.lt ?? 0, lt.value)
        if (rt) values.rt = Math.max(values.rt ?? 0, rt.value)
      }
      next.push({
        index: pad.index,
        id: pad.id,
        connected: pad.connected,
        timestamp: pad.timestamp,
        layout,
        buttons,
        values,
        axes: {
          lx: pad.axes[layout.axes.lx] ?? 0,
          ly: pad.axes[layout.axes.ly] ?? 0,
          rx: pad.axes[layout.axes.rx] ?? 0,
          ry: pad.axes[layout.axes.ry] ?? 0
        },
        rawButtons: pad.buttons.map((b) => ({ pressed: b.pressed, value: b.value })),
        rawAxes: Array.from(pad.axes)
      })
    }
    this.pads = next
    if (silent) return
    for (const pad of next) this.handleNav(pad)
  }

  private handleNav(pad: PadSnapshot): void {
    const now = performance.now()
    const dirs: { name: NavAction; active: boolean }[] = [
      { name: 'up', active: !!pad.buttons.dpadUp || (pad.layout.invertY ? pad.axes.ly < -this.deadzone : pad.axes.ly > this.deadzone) },
      { name: 'down', active: !!pad.buttons.dpadDown || (pad.layout.invertY ? pad.axes.ly > this.deadzone : pad.axes.ly < -this.deadzone) },
      { name: 'left', active: !!pad.buttons.dpadLeft || pad.axes.lx < -this.deadzone },
      { name: 'right', active: !!pad.buttons.dpadRight || pad.axes.lx > this.deadzone }
    ]
    for (const d of dirs) {
      const key = `${pad.index}:${d.name}`
      if (d.active) {
        const state = this.holdState.get(key)
        if (!state) {
          this.holdState.set(key, { since: now, last: now })
          this.emit(d.name, pad)
        } else if (now - state.since > this.repeatDelay && now - state.last > this.repeatInterval) {
          state.last = now
          this.emit(d.name, pad)
        }
      } else {
        this.holdState.delete(key)
      }
    }

    const edges: [NavAction, boolean][] = [
      ['confirm', !!pad.buttons.a],
      ['back', !!pad.buttons.b],
      ['menu', !!pad.buttons.start],
      ['tabLeft', !!pad.buttons.lb],
      ['tabRight', !!pad.buttons.rb]
    ]
    for (const [name, active] of edges) {
      const key = `${pad.index}:${name}`
      const was = this.previous.get(key) ?? false
      if (active && !was) {
        this.emit(name, pad)
        this.rumble(pad.index, name === 'confirm' ? 0.5 : 0.25)
      }
      this.previous.set(key, active)
    }
  }

  private emit(action: NavAction, pad: PadSnapshot): void {
    for (const fn of this.listeners) fn(action, pad)
  }
}

export const gamepad = new GamepadService()

/** 供 UI 展示的协议族中文名 */
export const FAMILY_LABEL: Record<string, string> = {
  xinput: 'XInput / Xbox',
  gip: 'GIP (Xbox 私有协议)',
  switch: 'Nintendo Switch',
  dualshock: 'PlayStation DualShock',
  dualsense: 'PlayStation DualSense',
  steamdeck: 'Steam Deck',
  generic: '通用 HID'
}
