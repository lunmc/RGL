import { useEffect, useRef, useState } from 'react'
import { Btn, Empty, Field, Modal } from '../components/ui'
import { Icon } from '../components/Icon'
import { useApp } from '../state/store'

interface DeviceInfo {
  deviceCode: string
  userCode: string
  verificationUri: string
  interval: number
  expiresIn: number
}

export function AccountsPage() {
  const accounts = useApp((s) => s.accounts)
  const activeId = useApp((s) => s.activeAccountId)
  const refresh = useApp((s) => s.refreshAccounts)
  const toast = useApp((s) => s.toast)

  const [offlineName, setOfflineName] = useState('')
  const [device, setDevice] = useState<DeviceInfo | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [remain, setRemain] = useState(0)
  const [ygg, setYgg] = useState({ server: 'https://littleskin.cn/api/yggdrasil', username: '', password: '' })
  const [yggBusy, setYggBusy] = useState(false)
  const [liveBusy, setLiveBusy] = useState(false)
  const timerRef = useRef<number | null>(null)

  const addOffline = async (): Promise<void> => {
    try {
      await window.rgl.accounts.addOffline(offlineName)
      setOfflineName('')
      await refresh()
      toast('离线账号已添加', 'success')
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    }
  }

  const startMs = async (): Promise<void> => {
    try {
      const info = await window.rgl.accounts.msStart()
      setDevice(info)
      setRemain(info.expiresIn)
      setWaiting(true)
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    }
  }

  const loginLive = async (): Promise<void> => {
    setLiveBusy(true)
    try {
      const acc = await window.rgl.accounts.msLiveLogin()
      await refresh()
      toast(`已登录：${acc.name}`, 'success')
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setLiveBusy(false)
    }
  }

  // 设备码轮询
  useEffect(() => {
    if (!device || !waiting) return
    let stopped = false
    let interval = Math.max(device.interval, 3) * 1000
    const tick = async (): Promise<void> => {
      if (stopped) return
      try {
        const r = await window.rgl.accounts.msPoll(device.deviceCode)
        if (r.status === 'ok') {
          stopped = true
          setWaiting(false)
          setDevice(null)
          await refresh()
          toast('微软账号登录成功', 'success')
          return
        }
        if (r.status === 'slow') interval += 3000
        if (r.error) {
          stopped = true
          setWaiting(false)
          toast(r.error, 'error')
          return
        }
      } catch (e) {
        toast(String(e instanceof Error ? e.message : e), 'error')
      }
      if (!stopped) timerRef.current = window.setTimeout(tick, interval)
    }
    timerRef.current = window.setTimeout(tick, interval)
    const countdown = window.setInterval(() => setRemain((r) => Math.max(0, r - 1)), 1000)
    return () => {
      stopped = true
      if (timerRef.current) clearTimeout(timerRef.current)
      clearInterval(countdown)
    }
  }, [device, waiting])

  useEffect(() => {
    if (remain === 0 && device && waiting) {
      setWaiting(false)
      toast('设备码已过期，请重新获取', 'error')
    }
  }, [remain])

  const loginYgg = async (): Promise<void> => {
    setYggBusy(true)
    try {
      await window.rgl.accounts.yggdrasilLogin(ygg)
      await refresh()
      toast('外置登录成功', 'success')
      setYgg({ ...ygg, password: '' })
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setYggBusy(false)
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2 className="page-title">账号</h2>
          <p className="page-desc">支持微软正版、离线账号与外置登录（authlib-injector / Yggdrasil）</p>
        </div>
      </div>

      <div className="card">
        <div className="card-title">已添加账号</div>
        {accounts.length === 0 ? (
          <Empty>还没有账号，请在下方添加</Empty>
        ) : (
          <div className="list">
            {accounts.map((a) => (
              <div
                key={a.id}
                className={`list-item ${a.id === activeId ? 'selected' : ''}`}
                data-focusable="true"
                onClick={() => window.rgl.accounts.setActive(a.id).then(refresh)}
              >
                {a.avatar ? (
                  <img src={a.avatar} className="thumb" alt="" />
                ) : (
                  <div className="thumb" style={{ display: 'grid', placeItems: 'center' }}>
                    <Icon name="user" />
                  </div>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="title">
                    {a.name}
                    {a.id === activeId && <span className="badge accent" style={{ marginLeft: 8 }}>当前</span>}
                  </div>
                  <div className="sub">
                    {a.type === 'microsoft' ? '微软账号' : a.type === 'yggdrasil' ? `外置：${a.authServer}` : '离线账号'}
                  </div>
                </div>
                <Btn
                  size="sm"
                  variant="danger"
                  onClick={async (e) => {
                    e.stopPropagation()
                    await window.rgl.accounts.remove(a.id)
                    refresh()
                  }}
                >
                  删除
                </Btn>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="grid cols-3" style={{ marginTop: 14 }}>
        <div className="card account-card">
          <div className="card-title">
            <Icon name="user" size={16} /> 离线账号
          </div>
          <Field label="玩家名（1-16 位字母/数字/下划线）">
            <input
              data-focusable="true"
              className="input"
              value={offlineName}
              onChange={(e) => setOfflineName(e.target.value)}
              placeholder="Steve"
            />
          </Field>
          <div className="account-foot">
            <Btn variant="primary" icon="plus" onClick={addOffline}>
              添加离线账号
            </Btn>
          </div>
        </div>

        <div className="card account-card">
          <div className="card-title">
            <Icon name="shield" size={16} /> 微软账号
          </div>
          <div className="hint-text" style={{ marginBottom: 12, minHeight: 44 }}>
            推荐：点下面按钮，在弹出的微软官方页面登录即可（内置应用，不用申请 API）。
          </div>
          <Btn variant="primary" icon="user" onClick={loginLive} disabled={liveBusy}>
            {liveBusy ? '等待授权…' : '登录 Microsoft 账号'}
          </Btn>
        </div>

        <div className="card account-card">
          <div className="card-title">
            <Icon name="coffee" size={16} /> 外置登录
          </div>
          <Field label="验证服务器">
            <input
              data-focusable="true"
              className="input"
              value={ygg.server}
              onChange={(e) => setYgg({ ...ygg, server: e.target.value })}
              placeholder="https://littleskin.cn/api/yggdrasil"
            />
          </Field>
          <Field label="邮箱 / 用户名">
            <input
              data-focusable="true"
              className="input"
              value={ygg.username}
              onChange={(e) => setYgg({ ...ygg, username: e.target.value })}
            />
          </Field>
          <Field label="密码">
            <input
              data-focusable="true"
              className="input"
              type="password"
              value={ygg.password}
              onChange={(e) => setYgg({ ...ygg, password: e.target.value })}
            />
          </Field>
          <div className="account-foot row">
            <Btn variant="primary" onClick={loginYgg} disabled={yggBusy}>
              {yggBusy ? '登录中…' : '登录'}
            </Btn>
            <Btn
              variant="ghost"
              size="sm"
              onClick={async () => {
                const r = await window.rgl.accounts.probeServer(ygg.server)
                toast(r.ok ? `服务器可用：${r.name ?? ''}` : `无法连接：${r.message}`, r.ok ? 'success' : 'error')
              }}
            >
              测试服务器
            </Btn>
          </div>
        </div>
      </div>

      {device && (
        <Modal title="微软账号登录" onClose={() => { setDevice(null); setWaiting(false) }}>
          <div className="hint-text" style={{ marginBottom: 14 }}>
            1. 打开 <b>{device.verificationUri}</b>
            <br />
            2. 输入下面的代码并登录微软账号
            <br />
            3. 保持此窗口打开，登录成功后会自动完成
          </div>
          <div
            style={{
              fontSize: 34,
              letterSpacing: 6,
              fontWeight: 700,
              textAlign: 'center',
              padding: '18px 0',
              color: 'var(--accent)'
            }}
          >
            {device.userCode}
          </div>
          <div className="row" style={{ justifyContent: 'center', gap: 10 }}>
            <Btn onClick={() => window.rgl.app.openExternal(device.verificationUri)}>打开登录页面</Btn>
            <Btn
              variant="ghost"
              onClick={() => {
                navigator.clipboard.writeText(device.userCode)
                toast('代码已复制', 'success')
              }}
            >
              复制代码
            </Btn>
          </div>
          <div className="hint-text" style={{ textAlign: 'center', marginTop: 14 }}>
            {waiting ? `等待授权中…（${remain}s）` : '已停止'}
          </div>
        </Modal>
      )}
    </div>
  )
}
