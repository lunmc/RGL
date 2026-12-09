import { useEffect, useRef, useSyncExternalStore } from 'react'
import {
  chooseSelectValue,
  closeSelectMenu,
  selectMenuState,
  subscribeSelectMenu
} from '../gamepad/selectMenu'

/**
 * 手柄下拉菜单的渲染层。
 * 打开时是一个透明遮罩 + 贴着控件下方的选项列表（复用 .overlay 类，
 * 这样手柄导航会自动把焦点范围限定在这个菜单里）。
 */
export function SelectMenu() {
  const state = useSyncExternalStore(subscribeSelectMenu, selectMenuState, selectMenuState)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!state) return
    const active = menuRef.current?.querySelector<HTMLElement>('.dropdown-item.is-current')
    const first = menuRef.current?.querySelector<HTMLElement>('.dropdown-item')
    const target = active ?? first
    if (target) {
      if (!target.hasAttribute('tabindex')) target.tabIndex = -1
      target.focus()
      target.scrollIntoView({ block: 'nearest' })
    }
  }, [state])

  if (!state) return null
  const options = Array.from(state.el.options)

  return (
    <div
      className="overlay dropdown-layer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeSelectMenu()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          e.preventDefault()
          closeSelectMenu()
        }
      }}
    >
      <div
        ref={menuRef}
        className="dropdown-menu"
        style={{ left: state.left, top: state.top, width: state.width, maxHeight: state.maxHeight }}
      >
        {options.map((o, i) => (
          <div
            key={`${o.value}:${i}`}
            data-focusable="true"
            className={`dropdown-item ${o.value === state.el.value ? 'is-current' : ''} ${o.disabled ? 'is-disabled' : ''}`}
            onClick={() => {
              if (!o.disabled) chooseSelectValue(o.value)
            }}
          >
            {o.label || o.value}
          </div>
        ))}
      </div>
    </div>
  )
}
