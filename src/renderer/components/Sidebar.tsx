import { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { PadHints } from './PadHints'
import { PageKey, useApp } from '../state/store'

const NAV: { key: PageKey; label: string; icon: Parameters<typeof Icon>[0]['name'] }[] = [
  { key: 'home', label: '首页', icon: 'home' },
  { key: 'versions', label: '版本管理', icon: 'cube' },
  { key: 'mods', label: '模组', icon: 'puzzle' },
  { key: 'modpacks', label: '整合包', icon: 'package' },
  { key: 'saves', label: '存档', icon: 'save' },
  { key: 'accounts', label: '账号', icon: 'user' },
  { key: 'java', label: '运行环境', icon: 'coffee' },
  { key: 'gamepad', label: '手柄', icon: 'gamepad' },
  { key: 'settings', label: '设置', icon: 'settings' }
]

export function Sidebar() {
  const page = useApp((s) => s.page)
  const setPage = useApp((s) => s.setPage)
  const [version, setVersion] = useState('')
  useEffect(() => {
    window.rgl.update
      .version()
      .then(setVersion)
      .catch(() => undefined)
  }, [])
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark">RGL</div>
        <div style={{ minWidth: 0 }}>
          <div className="brand-name">Rastar Group Launcher</div>
          <div className="brand-sub">Minecraft 启动器 · 手柄优先</div>
        </div>
      </div>
      <nav style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        {NAV.map((n) => (
          <button
            key={n.key}
            data-focusable="true"
            className={`nav-item ${page === n.key ? 'active' : ''}`}
            onClick={() => setPage(n.key)}
          >
            <Icon name={n.icon} size={18} />
            <span>{n.label}</span>
          </button>
        ))}
      </nav>
      <div className="sidebar-footer">
        <div>{version ? `v${version}` : ''}</div>
        <div style={{ marginTop: 6 }}>
          <PadHints items={['confirm', 'back', 'tabLeft', 'tabRight', 'menu']} />
        </div>
      </div>
    </aside>
  )
}