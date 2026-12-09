import { useApp } from '../state/store'
import { ProgressBar } from './ui'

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

export function TaskPanel() {
  const tasks = useApp((s) => s.tasks)
  const list = Object.values(tasks).filter((t) => t.status === 'running')
  if (!list.length) return null
  return (
    <div style={{ position: 'fixed', left: 252, bottom: 18, width: 380, zIndex: 60 }}>
      {list.map((t) => (
        <div key={t.taskId} className="task" style={{ boxShadow: 'var(--shadow)' }}>
          <div className="task-head">
            <span style={{ color: 'var(--text)' }}>{t.message.slice(0, 40)}</span>
            <span>{Math.round(t.progress * 100)}%</span>
          </div>
          <ProgressBar value={t.progress} />
        </div>
      ))}
    </div>
  )
}
