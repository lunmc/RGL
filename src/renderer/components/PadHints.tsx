import { useApp } from '../state/store'

export type HintAction = 'confirm' | 'back' | 'menu' | 'tabLeft' | 'tabRight' | 'dir'

interface KeyFace {
  text: string
  cls: string
}

/** 按手柄协议族返回对应按键符号：Xbox 用 A/B，PlayStation 用 ✕/○，Switch 用 A/B/+ 与 L/R */
function keyFace(action: HintAction, family: string | null): KeyFace {
  const ps = family === 'dualshock' || family === 'dualsense'
  const nintendo = family === 'switch'
  switch (action) {
    case 'confirm':
      return ps ? { text: '✕', cls: 'ps' } : { text: 'A', cls: 'a' }
    case 'back':
      return ps ? { text: '○', cls: 'ps' } : { text: 'B', cls: 'b' }
    case 'tabLeft':
      return ps ? { text: 'L1', cls: 'lb' } : { text: nintendo ? 'L' : 'LB', cls: 'lb' }
    case 'tabRight':
      return ps ? { text: 'R1', cls: 'rb' } : { text: nintendo ? 'R' : 'RB', cls: 'rb' }
    case 'menu':
      return ps ? { text: 'OPT', cls: 'start' } : { text: nintendo ? '+' : '☰', cls: 'start' }
    case 'dir':
    default:
      return { text: ps ? '✥' : '✥', cls: 'x' }
  }
}

const LABELS: Record<HintAction, string> = {
  confirm: '确认',
  back: '返回',
  menu: '侧栏',
  tabLeft: '上一页',
  tabRight: '下一页',
  dir: '移动'
}

/**
 * 手柄按键提示条：只在检测到手柄且手柄功能开启时出现。
 * 放在侧边栏底部、弹窗标题栏或工具栏上，用图标告诉用户当前可用的按键。
 */
export function PadHints({ items, compact }: { items: HintAction[]; compact?: boolean }) {
  const connected = useApp((s) => s.padConnected)
  const family = useApp((s) => s.padFamily)
  const enabled = useApp((s) => s.settings?.gamepadEnabled ?? true)
  if (!connected || !enabled) return null

  return (
    <div className="pad-hints">
      {items.map((a) => {
        const face = keyFace(a, family)
        return (
          <span className="pad-hint" key={a}>
            <span className={`pad-key ${face.cls}`}>{face.text}</span>
            {!compact && LABELS[a]}
          </span>
        )
      })}
    </div>
  )
}

/** 右下角常驻图例：显示已连接手柄名 + 全局按键 */
export function PadLegend() {
  const connected = useApp((s) => s.padConnected)
  const family = useApp((s) => s.padFamily)
  const name = useApp((s) => s.padName)
  const enabled = useApp((s) => s.settings?.gamepadEnabled ?? true)
  if (!connected || !enabled) return null
  const short = name ? name.replace(/\(.*?\)/g, '').trim().slice(0, 28) : '手柄'
  return (
    <div className="pad-legend">
      <span className="pad-device">🎮 {short}</span>
      <PadHints items={['dir', 'confirm', 'back', 'tabLeft', 'tabRight', 'menu']} />
      <span className="pad-hint" style={{ opacity: 0.65 }}>
        {family ?? 'generic'}
      </span>
    </div>
  )
}
