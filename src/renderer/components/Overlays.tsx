import { useState } from 'react'
import { useApp } from '../state/store'
import { ProgressBar, formatBytes } from './ui'

export function Toasts() {
  const toasts = useApp((s) => s.toasts)
  const dismiss = useApp((s) => s.dismissToast)
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.type}`} onClick={() => dismiss(t.id)}>
          {t.msg}
        </div>
      ))}
    </div>
  )
}

function speedText(bps: number): string {
  if (!bps || bps <= 0) return '—'
  if (bps >= 1024 * 1024) return `${(bps / 1048576).toFixed(1)} MB/s`
  return `${Math.max(1, Math.round(bps / 1024))} KB/s`
}

export function TaskPanel() {
  const tasks = useApp((s) => s.tasks)
  const list = Object.values(tasks).filter((t) => t.status === 'running')
  // 每个任务单独记展开状态：点标题栏展开/收起下载明细
  const [open, setOpen] = useState<Record<string, boolean>>({})
  if (!list.length) return null
  const anyOpen = list.some((t) => open[t.taskId])
  return (
    <div style={{ position: 'fixed', left: 252, bottom: 18, width: anyOpen ? 540 : 380, zIndex: 60 }}>
      {list.map((t) => {
        const active = t.active ?? []
        const expanded = Boolean(open[t.taskId])
        const shown = active.slice(0, 12)
        const totalSpeed = active.reduce((s, a) => s + (a.speed || 0), 0)
        // 按源汇总：一眼看出这次安装到底哪个镜像在真干活、哪个在拖后腿
        const byHost = new Map<string, number>()
        for (const a of active) byHost.set(a.host, (byHost.get(a.host) ?? 0) + (a.speed || 0))
        const hostStats = [...byHost.entries()].sort((x, y) => y[1] - x[1])
        return (
          <div key={t.taskId} className="task" style={{ boxShadow: 'var(--shadow)' }}>
            <div
              className="task-head"
              style={{ cursor: 'pointer', userSelect: 'none' }}
              onClick={() => setOpen((o) => ({ ...o, [t.taskId]: !o[t.taskId] }))}
              title={expanded ? '收起下载明细' : '展开：查看每个文件 / 分段走的源和实时速度'}
            >
              <span style={{ color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    transition: 'transform .15s',
                    transform: expanded ? 'rotate(90deg)' : 'none',
                    color: 'var(--muted)',
                    fontSize: 10
                  }}
                >
                  ▶
                </span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {expanded ? t.message : t.message.slice(0, 40)}
                </span>
              </span>
              <span style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                {expanded && active.length > 1 ? (
                  <span style={{ color: 'var(--muted)' }}>{speedText(totalSpeed)}</span>
                ) : null}
                <span>{Math.round(t.progress * 100)}%</span>
              </span>
            </div>
            <ProgressBar value={t.progress} />
            {expanded ? (
              <div className="dl-list">
                {hostStats.length ? (
                  <div className="dl-sum">
                    {hostStats.map(([host, bps]) => (
                      <span className="dl-chip" key={host} title={host}>
                        {host} <b>{speedText(bps)}</b>
                      </span>
                    ))}
                  </div>
                ) : null}
                {shown.length ? (
                  shown.map((a, i) => (
                    <div className="dl-row" key={`${a.name}-${a.host}-${i}`}>
                      <div className="dl-name" title={a.name}>
                        {a.part ? <span className="dl-tag">段</span> : null}
                        {a.name}
                      </div>
                      <div className="dl-host" title={a.host}>
                        {a.host}
                      </div>
                      <div className="dl-speed">{speedText(a.speed)}</div>
                      <div className="dl-bytes">
                        {a.total ? `${formatBytes(a.bytes)} / ${formatBytes(a.total)}` : formatBytes(a.bytes)}
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="dl-empty">准备中…（测速 / 建立连接）</div>
                )}
                {active.length > shown.length ? (
                  <div className="dl-empty">还有 {active.length - shown.length} 条连接…</div>
                ) : null}
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
