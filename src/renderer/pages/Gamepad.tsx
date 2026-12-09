import { useEffect, useState } from 'react'
import type { HidDevice } from '@shared/types'
import { Btn, Empty, Switch } from '../components/ui'
import { Icon } from '../components/Icon'
import { useApp } from '../state/store'
import { FAMILY_LABEL, gamepad, PadSnapshot } from '../gamepad/GamepadService'

const BUTTON_LABELS: [string, string][] = [
  ['a', 'A'],
  ['b', 'B'],
  ['x', 'X'],
  ['y', 'Y'],
  ['lb', 'LB'],
  ['rb', 'RB'],
  ['lt', 'LT'],
  ['rt', 'RT'],
  ['back', 'Select'],
  ['start', 'Start'],
  ['ls', 'L3'],
  ['rs', 'R3'],
  ['dpadUp', '↑'],
  ['dpadDown', '↓'],
  ['dpadLeft', '←'],
  ['dpadRight', '→'],
  ['guide', 'Guide']
]

export function GamepadPage() {
  const settings = useApp((s) => s.settings)
  const patch = useApp((s) => s.patchSettings)
  const toast = useApp((s) => s.toast)
  const capture = useApp((s) => s.padCapture)
  const setCapture = useApp((s) => s.setPadCapture)
  const [pads, setPads] = useState<PadSnapshot[]>([])
  const [hids, setHids] = useState<HidDevice[]>([])
  const [hidReady, setHidReady] = useState(false)
  const [raw, setRaw] = useState<{ path: string; data: string } | null>(null)

  useEffect(() => {
    if (!settings?.gamepadEnabled) return
    gamepad.start()
    const id = window.setInterval(() => setPads(gamepad.refresh()), 80)
    return () => clearInterval(id)
  }, [settings?.gamepadEnabled])

  // 测试模式下界面导航被屏蔽，只有这里的 B 键能退出，避免“误操作跳走”
  useEffect(() => {
    if (!capture) return
    const off = gamepad.subscribe((action) => {
      if (action === 'back') setCapture(false)
    })
    return off
  }, [capture])

  const refreshHid = async (): Promise<void> => {
    try {
      setHids(await window.rgl.gamepad.hidDevices())
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  useEffect(() => {
    refreshHid()
    window.rgl.gamepad.hidAvailable().then(setHidReady).catch(() => setHidReady(false))
  }, [])

  const startRead = async (path: string): Promise<void> => {
    const r = await window.rgl.gamepad.openHid(path)
    if (!r.ok) {
      toast(`打开失败：${r.message}`, 'error')
      return
    }
    toast('已打开设备，持续读取原始报文', 'success')
    const timer = window.setInterval(async () => {
      const data = await window.rgl.gamepad.readHid(path)
      if (data) setRaw({ path, data: data.data })
    }, 40)
    setTimeout(() => {
      clearInterval(timer)
      window.rgl.gamepad.closeHid(path)
    }, 8000)
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2 className="page-title">手柄</h2>
          <p className="page-desc">原生支持 XInput / HID / GIP / Switch / PlayStation / Steam Deck，可用手柄完整操作启动器</p>
        </div>
        <div className="row" style={{ gap: 16 }}>
          <Switch
            on={capture}
            onChange={setCapture}
            label="测试模式（不操作界面）"
          />
          <Switch
            on={!!settings?.gamepadEnabled}
            onChange={(v) => patch({ gamepadEnabled: v })}
            label="启用手柄导航"
          />
        </div>
      </div>

      {capture && (
        <div className="card" style={{ borderColor: 'rgba(74,222,128,.45)', marginBottom: 14 }}>
          <div className="row between">
            <div>
              <div style={{ fontWeight: 650 }}>手柄测试模式已开启</div>
              <div className="hint-text">
                现在手柄只会更新上面的按键/摇杆显示，不会移动焦点、不会切页，也不会误触其它选项。按 <b>B</b> 退出测试。
              </div>
            </div>
            <Btn size="sm" variant="ghost" onClick={() => setCapture(false)}>
              退出测试
            </Btn>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-title">
          已连接手柄 <span className="hint">{pads.length} 个</span>
        </div>
        {pads.length === 0 ? (
          <Empty>
            未检测到手柄。请通过 USB 或蓝牙连接，然后按下任意按键唤醒（浏览器 Gamepad API 需要一次按键输入）。
          </Empty>
        ) : (
          <div className="grid cols-2">
            {pads.map((p) => (
              <div key={p.index} className="pad-card">
                <div className="row between" style={{ marginBottom: 10 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 650, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      #{p.index} {p.id}
                    </div>
                    <div className="sub">
                      {p.layout.label}
                      {p.layout.note ? ` · ${p.layout.note}` : ''}
                    </div>
                  </div>
                  <span className="badge accent">{FAMILY_LABEL[p.layout.family] ?? p.layout.family}</span>
                </div>

                <div className="row" style={{ justifyContent: 'space-around', margin: '10px 0 14px' }}>
                  <Stick label="左摇杆" x={p.axes.lx} y={p.axes.ly} />
                  <Stick label="右摇杆" x={p.axes.rx} y={p.axes.ry} />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: 120 }}>
                    <div>
                      <div className="sub">LT</div>
                      <div className="progress">
                        <div style={{ width: `${(p.values.lt ?? 0) * 100}%` }} />
                      </div>
                    </div>
                    <div>
                      <div className="sub">RT</div>
                      <div className="progress">
                        <div style={{ width: `${(p.values.rt ?? 0) * 100}%` }} />
                      </div>
                    </div>
                  </div>
                </div>

                <div className="button-grid">
                  {BUTTON_LABELS.map(([key, label]) => (
                    <div key={key} className={`key ${p.buttons[key as never] ? 'on' : ''}`}>
                      {label}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <Icon name="gamepad" size={16} /> 原生 HID 设备
          <span className="hint">用于 Gamepad API 未覆盖的设备（GIP / Switch 特殊模式等）</span>
        </div>
        {hids.length === 0 ? (
          <div className="hint-text">
            {hidReady
              ? '原生 HID 层已启用，但当前没有检测到手柄设备。插上 USB 或通过蓝牙配对后点击「重新枚举」；大多数手柄同时也可通过上面的 Gamepad API 直接使用。'
              : '未启用原生 HID 层（node-hid 不可用），仍可通过上面的 Gamepad API 使用绝大多数手柄。需要 GIP / Switch 特殊模式等底层支持时，请执行 npm i node-hid 后重启启动器。'}
            <div style={{ marginTop: 10 }}>
              <Btn size="sm" icon="refresh" onClick={refreshHid}>
                重新枚举
              </Btn>
            </div>
          </div>
        ) : (
          <div className="list">
            {hids.map((d) => (
              <div key={d.path} className="list-item" data-focusable="true">
                <div className="thumb" style={{ display: 'grid', placeItems: 'center' }}>
                  <Icon name="gamepad" />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="title">{d.product ?? '未知设备'}</div>
                  <div className="sub mono">
                    VID {d.vendorId.toString(16).padStart(4, '0')}:PID {d.productId.toString(16).padStart(4, '0')} ·{' '}
                    {FAMILY_LABEL[d.family] ?? d.family}
                  </div>
                </div>
                <Btn size="sm" onClick={() => startRead(d.path)}>
                  读取报文
                </Btn>
              </div>
            ))}
          </div>
        )}
        {raw && (
          <div className="log" style={{ height: 90, marginTop: 10 }}>
            {raw.path}
            {'\n'}
            {raw.data}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">映射与灵敏度</div>
        <div className="grid cols-2">
          <div>
            <div className="row between" style={{ marginBottom: 8 }}>
              <span>摇杆死区</span>
              <span className="badge">{settings?.gamepadDeadzone.toFixed(2)}</span>
            </div>
            <input
              data-focusable="true"
              type="range"
              min={0.05}
              max={0.4}
              step={0.01}
              value={settings?.gamepadDeadzone ?? 0.18}
              onChange={(e) => patch({ gamepadDeadzone: Number(e.target.value) })}
              style={{ width: '100%', accentColor: '#4ade80' }}
            />
          </div>
          <div>
            <div className="row between" style={{ marginBottom: 8 }}>
              <span>方向键重复延迟</span>
              <span className="badge">{settings?.gamepadRepeatDelay} ms</span>
            </div>
            <input
              data-focusable="true"
              type="range"
              min={150}
              max={800}
              step={10}
              value={settings?.gamepadRepeatDelay ?? 380}
              onChange={(e) => patch({ gamepadRepeatDelay: Number(e.target.value) })}
              style={{ width: '100%', accentColor: '#4ade80' }}
            />
          </div>
        </div>
        <div className="hint-text" style={{ marginTop: 12 }}>
          操作方式：十字键 / 左摇杆移动焦点 · A 确认 · B 返回 · LB / RB 切换页面 · Start 打开菜单（预留）。
          <br />
          协议说明：Xbox 手柄在 Windows 上以 XInput 呈现（GIP 为其底层私有协议，由系统驱动转换）；Switch Pro
          通过蓝牙以标准映射呈现，A/B 已按物理位置校正；Steam Deck 在 Steam Input 关闭时呈现为 XInput 设备。
        </div>
      </div>
    </div>
  )
}

function Stick({ label, x, y }: { label: string; x: number; y: number }) {
  const cx = 50 + Math.max(-1, Math.min(1, x)) * 32
  const cy = 50 + Math.max(-1, Math.min(1, y)) * 32
  return (
    <div style={{ textAlign: 'center' }}>
      <div className="stick">
        <div className="dot" style={{ left: `${cx}%`, top: `${cy}%` }} />
      </div>
      <div className="sub" style={{ marginTop: 6, fontSize: 11 }}>
        {label}
      </div>
    </div>
  )
}
