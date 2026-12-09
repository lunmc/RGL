export type PadButton =
  | 'a'
  | 'b'
  | 'x'
  | 'y'
  | 'lb'
  | 'rb'
  | 'lt'
  | 'rt'
  | 'back'
  | 'start'
  | 'ls'
  | 'rs'
  | 'dpadUp'
  | 'dpadDown'
  | 'dpadLeft'
  | 'dpadRight'
  | 'guide'

export type PadFamily = 'xinput' | 'dualshock' | 'dualsense' | 'switch' | 'steamdeck' | 'generic'

export interface PadLayout {
  /** 唯一标识 */
  id: string
  label: string
  family: PadFamily
  /** 按钮语义 -> 原始按钮索引 */
  buttons: Partial<Record<PadButton, number>>
  /** 摇杆轴索引 */
  axes: { lx: number; ly: number; rx: number; ry: number }
  /** 扳机是否为轴（否则视为按钮） */
  triggersAsAxes: boolean
  invertY: boolean
  /** 部分手柄（如 Switch）十字键是按钮而非轴帽 */
  dpadAsButtons: boolean
  /** 说明 */
  note?: string
}

/** 标准映射（W3C Standard Gamepad）：XInput / DualSense / DS4 / Switch Pro / Steam Deck 均适用 */
const STANDARD: PadLayout = {
  id: 'standard',
  label: '标准映射 (XInput / W3C)',
  family: 'xinput',
  buttons: {
    a: 0,
    b: 1,
    x: 2,
    y: 3,
    lb: 4,
    rb: 5,
    lt: 6,
    rt: 7,
    back: 8,
    start: 9,
    ls: 10,
    rs: 11,
    dpadUp: 12,
    dpadDown: 13,
    dpadLeft: 14,
    dpadRight: 15,
    guide: 16
  },
  axes: { lx: 0, ly: 1, rx: 2, ry: 3 },
  triggersAsAxes: false,
  invertY: true,
  dpadAsButtons: true
}

/** 旧版 DirectInput / 通用 HID（无标准映射）经验布局 */
const GENERIC: PadLayout = {
  id: 'generic',
  label: '通用 HID 映射',
  family: 'generic',
  buttons: {
    a: 0,
    b: 1,
    x: 2,
    y: 3,
    lb: 4,
    rb: 5,
    lt: 6,
    rt: 7,
    back: 8,
    start: 9,
    ls: 10,
    rs: 11
  },
  axes: { lx: 0, ly: 1, rx: 2, ry: 3 },
  triggersAsAxes: true,
  invertY: true,
  dpadAsButtons: false,
  note: '十字键通过轴/按钮混合读取，建议在「手柄」页校准'
}

interface Rule {
  test: RegExp
  layout: Partial<PadLayout> & { id: string; label: string; family: PadFamily }
}

const RULES: Rule[] = [
  {
    test: /xbox|xinput|045e|x-?box|xbox one|xbox series/i,
    layout: { ...STANDARD, id: 'xbox', label: 'Xbox 手柄 (XInput/GIP)', family: 'xinput' }
  },
  {
    test: /dualsense|ps5|0ce6/i,
    layout: {
      ...STANDARD,
      id: 'dualsense',
      label: 'DualSense (PS5)',
      family: 'dualsense',
      note: '支持触觉反馈与自适应扳机的设备可震动'
    }
  },
  {
    test: /dualshock|dualshock 4|ps4|054c|wireless controller/i,
    layout: { ...STANDARD, id: 'dualshock', label: 'DualShock 4 (PS4)', family: 'dualshock' }
  },
  {
    test: /pro controller|joy-con|switch|057e|nintendo/i,
    layout: {
      ...STANDARD,
      id: 'switch',
      label: 'Switch Pro / Joy-Con',
      family: 'switch',
      note: '蓝牙连接时按钮 A/B、X/Y 与 Xbox 相反，已在映射中按物理位置校正'
    }
  },
  {
    test: /steam deck|steam virtual|28de|valve/i,
    layout: {
      ...STANDARD,
      id: 'steamdeck',
      label: 'Steam Deck',
      family: 'steamdeck',
      note: 'Steam Input 下可能显示为虚拟 Xbox 手柄'
    }
  },
  {
    test: /8bitdo|2dc8|betop|logitech|046d|gamepad|joystick|controller/i,
    layout: { ...GENERIC, id: 'generic-hid', label: '通用手柄', family: 'generic' }
  }
]

export function resolveLayout(gamepadId: string, mapping: string): PadLayout {
  for (const r of RULES) {
    if (r.test.test(gamepadId)) {
      // Switch 的 A/B 与 Xbox 相反（物理位置一致但索引相反）
      if (r.layout.family === 'switch' && mapping !== 'standard') {
        return { ...(r.layout as PadLayout) }
      }
      return r.layout as PadLayout
    }
  }
  if (mapping === 'standard') return STANDARD
  return GENERIC
}

/** Switch 手柄在标准映射下 A/B 交换（保持「下方键 = 确认」的直觉） */
export function applyFamilyQuirks(layout: PadLayout, raw: Gamepad): PadLayout {
  if (layout.family === 'switch' && raw.mapping === 'standard') {
    return { ...layout, buttons: { ...layout.buttons, a: 1, b: 0, x: 3, y: 2 } }
  }
  return layout
}
