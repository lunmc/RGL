import { useEffect, useState } from 'react'
import type { SaveInfo } from '@shared/types'
import { Btn, Empty, formatBytes, formatDate } from '../components/ui'
import { Icon } from '../components/Icon'
import { useApp } from '../state/store'

export function SavesPage() {
  const versions = useApp((s) => s.versions)
  const selected = useApp((s) => s.selectedVersion)
  const setSelected = useApp((s) => s.setSelectedVersion)
  const toast = useApp((s) => s.toast)
  const [saves, setSaves] = useState<SaveInfo[]>([])
  const [loading, setLoading] = useState(false)

  const load = async (): Promise<void> => {
    if (!selected) {
      setSaves([])
      return
    }
    setLoading(true)
    try {
      setSaves(await window.rgl.saves.list(selected))
    } catch (e) {
      toast(String(e), 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [selected])

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2 className="page-title">存档管理</h2>
          <p className="page-desc">备份、删除、打开存档目录；整合包实例的存档互相隔离</p>
        </div>
        <div className="row">
          <select
            data-focusable="true"
            className="select"
            style={{ width: 240 }}
            value={selected ?? ''}
            onChange={(e) => setSelected(e.target.value)}
          >
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.id}
              </option>
            ))}
          </select>
          <Btn icon="folder" onClick={() => selected && window.rgl.saves.openFolder(selected)}>
            存档目录
          </Btn>
        </div>
      </div>

      {saves.length === 0 ? (
        <Empty>{loading ? '正在读取存档…' : '该版本还没有存档'}</Empty>
      ) : (
        <div className="grid auto">
          {saves.map((s) => (
            <div key={s.folder} className="card" style={{ padding: 14 }}>
              <div className="row" style={{ marginBottom: 10 }}>
                {s.icon ? (
                  <img src={s.icon} style={{ width: 56, height: 56, borderRadius: 8, objectFit: 'cover' }} alt="" />
                ) : (
                  <div className="thumb" style={{ width: 56, height: 56, display: 'grid', placeItems: 'center' }}>
                    <Icon name="save" />
                  </div>
                )}
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.levelName}
                  </div>
                  <div className="sub">
                    {s.version} {s.gameMode ? `· ${s.gameMode}` : ''} {s.cheats ? '· 作弊' : ''}
                  </div>
                </div>
              </div>
              <div className="hint-text" style={{ marginBottom: 10 }}>
                最后游玩：{formatDate(s.lastPlayed)}
                <br />
                大小：{formatBytes(s.size)}
              </div>
              <div className="row">
                <Btn
                  size="sm"
                  onClick={async () => {
                    const p = await window.rgl.saves.backup(selected!, s.folder)
                    toast(`已备份到 ${p}`, 'success')
                  }}
                >
                  备份
                </Btn>
                <Btn size="sm" variant="ghost" onClick={() => window.rgl.saves.openFolder(selected!, s.folder)}>
                  <Icon name="folder" size={14} />
                </Btn>
                <Btn
                  size="sm"
                  variant="danger"
                  onClick={async () => {
                    if (!confirm(`删除存档「${s.levelName}」？此操作不可恢复`)) return
                    await window.rgl.saves.remove(selected!, s.folder)
                    load()
                  }}
                >
                  删除
                </Btn>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
