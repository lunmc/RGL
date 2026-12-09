import React from 'react'
import { Icon } from './Icon'
import { PadHints } from './PadHints'
import { focusables, rememberFocus, restoreFocus, topOverlay } from '../gamepad/navigation'

interface BtnProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg'
  icon?: Parameters<typeof Icon>[0]['name']
}

export function Btn({ variant = 'default', size = 'md', icon, children, className = '', ...rest }: BtnProps) {
  const cls = [
    'btn',
    variant === 'primary' ? 'btn-primary' : '',
    variant === 'ghost' ? 'btn-ghost' : '',
    variant === 'danger' ? 'btn-danger' : '',
    size === 'sm' ? 'btn-sm' : size === 'lg' ? 'btn-lg' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <button data-focusable="true" className={cls} {...rest}>
      {icon && <Icon name={icon} size={size === 'sm' ? 14 : 17} />}
      {children}
    </button>
  )
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="field">
      <label>{label}</label>
      {children}
    </div>
  )
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <div className="row">
      <div
        role="switch"
        aria-checked={on}
        tabIndex={0}
        data-focusable="true"
        className={`switch ${on ? 'on' : ''}`}
        onClick={() => onChange(!on)}
        onKeyDown={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault()
            onChange(!on)
          }
        }}
      />
      {label && <span>{label}</span>}
    </div>
  )
}

export function Modal({
  title,
  onClose,
  children,
  footer
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
  footer?: React.ReactNode
}) {
  const overlayRef = React.useRef<HTMLDivElement>(null)
  const bodyRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    rememberFocus()
    // 打开后把焦点交给弹窗内容，手柄立刻能操作二级菜单
    const timer = setTimeout(() => {
      const inner = bodyRef.current?.querySelectorAll<HTMLElement>('[data-focusable="true"]')
      // 优先落在按钮上，手柄按 A 就能直接执行；否则退回第一个可操作项
      const firstBtn = bodyRef.current?.querySelector<HTMLElement>('button[data-focusable="true"]')
      const target = firstBtn ?? (inner && inner.length ? inner[0] : focusables()[0])
      if (target) {
        if (!target.hasAttribute('tabindex')) target.tabIndex = -1
        target.focus()
      }
    }, 40)

    // 只有最上层弹窗响应 Esc（键盘与手柄 B 键都走这里）
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (topOverlay() !== overlayRef.current) return
      e.stopPropagation()
      e.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('keydown', onKey, true)
      restoreFocus()
    }
  }, [])

  // 弹窗内的鼠标点击不应把焦点交给背景
  return (
    <div
      ref={overlayRef}
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal">
        <div className="row between" style={{ marginBottom: 14 }}>
          <h3 style={{ margin: 0 }}>{title}</h3>
          <div className="row" style={{ gap: 10 }}>
            <PadHints items={['confirm', 'back']} />
            <Btn size="sm" variant="ghost" onClick={onClose}>
              关闭
            </Btn>
          </div>
        </div>
        <div ref={bodyRef}>{children}</div>
        {footer && <div className="row" style={{ marginTop: 18, justifyContent: 'flex-end' }}>{footer}</div>}
        <div style={{ marginTop: 12 }}>
          <PadHints items={['dir', 'confirm', 'back']} />
        </div>
      </div>
    </div>
  )
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="empty">{children}</div>
}

export function ProgressBar({ value }: { value: number }) {
  return (
    <div className="progress">
      <div style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
    </div>
  )
}

export function formatBytes(n: number): string {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`
}

export function formatDate(ts: number): string {
  if (!ts) return '—'
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}
