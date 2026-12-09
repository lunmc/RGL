import { useState } from 'react'
import { Btn, Empty, ProgressBar } from '../components/ui'
import { Icon } from '../components/Icon'
import { useApp } from '../state/store'
import { loaderLabel, splitBaseVersions } from '../lib/labels'

export function HomePage() {
  const settings = useApp((s) => s.settings)
  const accounts = useApp((s) => s.accounts)
  const activeId = useApp((s) => s.activeAccountId)
  const versions = useApp((s) => s.versions)
  const selected = useApp((s) => s.selectedVersion)
  const setSelected = useApp((s) => s.setSelectedVersion)
  const setPage = useApp((s) => s.setPage)
  const logs = useApp((s) => s.logs)
  const running = useApp((s) => s.running)
  const setRunning = useApp((s) => s.setRunning)
  const clearLogs = useApp((s) => s.clearLogs)
  const toast = useApp((s) => s.toast)
  const patchSettings = useApp((s) => s.patchSettings)
  const tasks = useApp((s) => s.tasks)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)

  const account = accounts.find((a) => a.id === activeId) ?? null
  const version = versions.find((v) => v.id === selected) ?? null
  const activeTask = Object.values(tasks).find((t) => t.status === 'running')

  const doLaunch = async (): Promise<void> => {
    if (!account) {
      toast('请先添加并选择一个账号', 'error')
      setPage('accounts')
      return
    }
    if (!version) {
      toast('请先安装一个游戏版本', 'error')
      setPage('versions')
      return
    }
    setBusy(true)
    try {
      await window.rgl.launch.start({ versionId: version.id, accountId: account.id })
      setRunning(true)
      toast('游戏启动中，日志见下方', 'success')
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    setStopping(true)
    try {
      await window.rgl.launch.kill()
      setRunning(false)
    } finally {
      setStopping(false)
    }
  }

  return (
    <div className="page">
      <div className="hero">
        <div className="row between" style={{ position: 'relative', zIndex: 1 }}>
          <div>
            <h1>{version ? `准备启动 ${version.id}` : '欢迎使用 Rastar Group Launcher'}</h1>
            <p>
              {version
                ? `${version.loader === 'vanilla' ? '原版' : loaderLabel(version.loader)} · ${
                    version.javaMajor ? `Java ${version.javaMajor}` : '自动选择 Java'
                  } · ${settings?.maxMemory} MB 内存`
                : '先安装一个 Minecraft 版本，然后就可以一键启动'}
            </p>
          </div>
          <button
            data-focusable="true"
            className="btn btn-primary btn-lg"
            onClick={running ? stop : doLaunch}
            disabled={busy || stopping || !!activeTask}
          >
            <Icon name={running ? 'power' : 'play'} size={20} />
            {stopping ? '正在结束…' : running ? '结束游戏' : busy ? '启动中…' : '启动游戏'}
          </button>
        </div>

        <div className="hero-tools">
          <div className="hero-chip">
            {account?.avatar ? (
              <img src={account.avatar} className="thumb" alt="" />
            ) : (
              <Icon name="user" size={26} />
            )}
            <div>
              <div className="hero-chip-name">{account?.name ?? '未登录'}</div>
              <div className="hero-chip-sub">
                {account
                  ? account.type === 'microsoft'
                    ? '微软账号'
                    : account.type === 'yggdrasil'
                      ? '外置登录'
                      : '离线账号'
                  : '点击右侧添加账号'}
              </div>
            </div>
            <Btn size="sm" variant="ghost" onClick={() => setPage('accounts')}>
              切换
            </Btn>
          </div>

          <select
            data-focusable="true"
            className="select hero-select"
            value={selected ?? ''}
            onChange={(e) => setSelected(e.target.value || null)}
          >
            <option value="">选择版本…</option>
            {splitBaseVersions(versions).playable.map((v) => (
              <option key={v.id} value={v.id}>
                {v.id}
              </option>
            ))}
          </select>

          <div className="hero-chip" style={{ gap: 10 }}>
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>内存</span>
            <input
              data-focusable="true"
              type="range"
              min={1024}
              max={16384}
              step={512}
              value={settings?.maxMemory ?? 4096}
              onChange={(e) => patchSettings({ maxMemory: Number(e.target.value) })}
              style={{ width: 140, accentColor: '#4ade80' }}
            />
            <span style={{ fontSize: 12, width: 60, textAlign: 'right' }}>{settings?.maxMemory} MB</span>
          </div>
        </div>
      </div>

      {activeTask && (
        <div className="card" style={{ marginTop: 14 }}>
          <div className="row between" style={{ marginBottom: 8 }}>
            <span>{activeTask.message}</span>
            <span style={{ color: 'var(--muted)' }}>{Math.round(activeTask.progress * 100)}%</span>
          </div>
          <ProgressBar value={activeTask.progress} />
        </div>
      )}

      <div className="grid cols-3" style={{ marginTop: 14 }}>
        <div className="card stat-card">
          <div className="card-title">
            <Icon name="cube" /> 游戏版本
          </div>
          <div className="stat-value">{versions.length}</div>
          <div className="hint-text">已安装版本（含加载器与整合包实例）</div>
          <Btn size="sm" onClick={() => setPage('versions')}>
            管理版本
          </Btn>
        </div>
        <div className="card stat-card">
          <div className="card-title">
            <Icon name="puzzle" /> 模组
          </div>
          <div className="stat-value">Modrinth</div>
          <div className="hint-text">内置模组 / 整合包搜索与一键下载</div>
          <Btn size="sm" onClick={() => setPage('mods')}>
            打开模组管理
          </Btn>
        </div>
        <div className="card stat-card">
          <div className="card-title">
            <Icon name="gamepad" /> 手柄
          </div>
          <div className="stat-value">{settings?.gamepadEnabled ? '已启用' : '已关闭'}</div>
          <div className="hint-text">XInput / HID / GIP / Switch / PS / Steam Deck</div>
          <Btn size="sm" onClick={() => setPage('gamepad')}>
            手柄设置
          </Btn>
        </div>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-title">
          启动日志 <span className="hint">最近 {logs.length} 行</span>
          {logs.length > 0 && (
            <Btn size="sm" variant="ghost" style={{ marginLeft: 'auto' }} onClick={clearLogs}>
              清空
            </Btn>
          )}
        </div>
        {logs.length === 0 ? (
          <Empty>启动游戏后这里会显示实时日志</Empty>
        ) : (
          <div className="log">
            {logs.slice(-200).map((l, i) => (
              <div key={i} className={l.stream}>
                [{new Date(l.time).toLocaleTimeString('zh-CN', { hour12: false })}] {l.text}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
