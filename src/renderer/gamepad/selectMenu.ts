/**
 * 手柄用的下拉框菜单。
 *
 * 原生 <select> 的弹出层是浏览器内部窗口，手柄（合成的按键/焦点）进不去，
 * 所以 A 键落在 select 上时改为在控件下方弹一个应用内的选项列表：
 * 方向键换项、A 确认、B 关闭，和鼠标点开原生下拉的体验一致。
 * 鼠标点原生下拉仍然走浏览器自己的实现，互不影响。
 */

export interface SelectMenuState {
  el: HTMLSelectElement
  left: number
  top: number
  width: number
  maxHeight: number
}

let current: SelectMenuState | null = null
const listeners = new Set<() => void>()

function notify(): void {
  for (const fn of listeners) fn()
}

export function subscribeSelectMenu(fn: () => void): () => void {
  listeners.add(fn)
  return (): void => {
    listeners.delete(fn)
  }
}

export function selectMenuState(): SelectMenuState | null {
  return current
}

export function openSelectMenu(el: HTMLSelectElement): void {
  if (el.disabled || el.options.length === 0) return
  const r = el.getBoundingClientRect()
  const spaceBelow = window.innerHeight - r.bottom - 16
  const spaceAbove = r.top - 16
  // 下方放不下就翻到上方（跟原生下拉一致）
  const flip = spaceBelow < 180 && spaceAbove > spaceBelow
  const maxHeight = Math.min(360, Math.max(120, flip ? spaceAbove : spaceBelow))
  current = {
    el,
    left: Math.max(8, Math.min(r.left, window.innerWidth - r.width - 8)),
    top: flip ? Math.max(8, r.top - maxHeight - 4) : r.bottom + 4,
    width: r.width,
    maxHeight
  }
  notify()
}

/** 关闭菜单并把手柄/键盘焦点还给原来的下拉框 */
export function closeSelectMenu(): boolean {
  if (!current) return false
  const el = current.el
  current = null
  notify()
  if (document.contains(el)) {
    el.focus()
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  return true
}

/** 选中某个值：写回原生 select 并触发 change（React 受控组件靠它更新） */
export function chooseSelectValue(value: string): void {
  if (!current) return
  const el = current.el
  if (el.value !== value) {
    el.value = value
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
  closeSelectMenu()
}
