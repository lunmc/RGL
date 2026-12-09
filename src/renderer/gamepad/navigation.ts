/**
 * 手柄空间导航：基于元素几何位置的四向焦点移动
 * 所有可聚焦元素需带 data-focusable 属性
 *
 * 两点约定（手柄可用性的关键）：
 * 1) 非表单元素（div/卡片）浏览器默认不可聚焦，这里在聚焦前补 tabIndex=-1，
 *    否则 focus() 是空操作、A 键也就无从“点进去”。
 * 2) 滑杆 / 数字框 / 文本框这类“可调节控件”，A 键进入调节态，
 *    此时方向键改值而不是移焦点，再按 A 或 B 退出；
 *    下拉框（select）则是 A 键弹出应用内的选项菜单（原生弹层手柄进不去），
 *    方向键选项、A 确认、B 关闭，和鼠标点开原生下拉一致。
 * 3) 判断“可见”时不要求元素在视口内：长页面里视口外的元素也是导航目标，
 *    焦点到位后用 scrollIntoView 滚过去，这样手柄才能一页页往下翻。
 */

import { openSelectMenu } from './selectMenu'

const SELECTOR = '[data-focusable="true"]'
const OVERLAY_SELECTOR = '.overlay'
const ADJUSTABLE = 'input[type="range"], input[type="number"], select, input[type="text"], textarea'

let restoreTarget: HTMLElement | null = null
let adjustEl: HTMLElement | null = null

function visible(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return false
  const style = window.getComputedStyle(el)
  if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false
  // 注意：这里不能要求元素落在视口内。长页面里视口外的元素也是导航目标，
  // 否则手柄只能在「当前已显示的那一屏」里打转，翻不下去（焦点到位后由 scrollIntoView 滚过去）。
  return true
}

/** div / 卡片默认没有 tabindex，补一个 -1 让它能被程序化聚焦（不进入 Tab 顺序） */
function ensureFocusable(el: HTMLElement): void {
  if (!el.hasAttribute('tabindex')) el.tabIndex = -1
}

/** 当前最上层弹窗（无弹窗返回 null） */
export function topOverlay(): HTMLElement | null {
  const all = Array.from(document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR))
  return all.length ? all[all.length - 1] : null
}

export function overlayOpen(): boolean {
  return topOverlay() !== null
}

export function focusables(): HTMLElement[] {
  const root = topOverlay() ?? document.body
  return Array.from(root.querySelectorAll<HTMLElement>(SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled')) return false
    return visible(el)
  })
}

export function focusFirst(): void {
  const target = firstFocusable()
  if (!target) return
  ensureFocusable(target)
  target.focus()
}

/**
 * 初始焦点：优先落在当前页面的第一个可操作项，而不是侧边栏（视图切换后焦点丢失时更符合直觉）。
 * 页面可以用 data-focus-first="true" 指定"默认项"（如安装流程里的原版），
 * 用 data-focus-skip="true" 把"返回"这类按钮排除在初始焦点之外（仍可用方向键走到）。
 */
function firstFocusable(): HTMLElement | undefined {
  const page = document.querySelector<HTMLElement>('.page')
  if (page) {
    const inPage = Array.from(page.querySelectorAll<HTMLElement>(SELECTOR)).filter(visible)
    const preferred = inPage.filter((el) => el.dataset.focusFirst === 'true')
    if (preferred.length) return preferred[0]
    const usable = inPage.filter((el) => el.dataset.focusSkip !== 'true')
    if (usable.length) return usable[0]
    if (inPage.length) return inPage[0]
  }
  return focusables()[0]
}

export function focusedElement(): HTMLElement | null {
  const active = document.activeElement as HTMLElement | null
  if (active && active.matches(SELECTOR)) return active
  return null
}

/* --------------------------- 可调节控件（滑杆/下拉） --------------------------- */

export function adjusting(): HTMLElement | null {
  if (adjustEl && !document.contains(adjustEl)) adjustEl = null
  return adjustEl
}

export function startAdjust(el: HTMLElement): void {
  adjustEl = el
  el.classList.add('pad-adjust')
  window.dispatchEvent(new CustomEvent('pad-adjust', { detail: { active: true } }))
}

export function endAdjust(): void {
  const had = Boolean(adjustEl)
  adjustEl?.classList.remove('pad-adjust')
  adjustEl = null
  if (had) window.dispatchEvent(new CustomEvent('pad-adjust', { detail: { active: false } }))
}

/** B 键：正在调值时先退出调节态（返回 true 表示已消费这次返回） */
export function cancelAdjust(): boolean {
  if (!adjustEl) return false
  endAdjust()
  return true
}

function emit(el: HTMLElement, value: string): void {
  if (el instanceof HTMLSelectElement) {
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return
  }
  const input = el as HTMLInputElement
  // 用原生 setter 写值，保证 React 的受控组件能收到变化
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (setter) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function adjustBy(dir: 'up' | 'down' | 'left' | 'right'): void {
  const el = adjusting()
  if (!el) return

  if (el instanceof HTMLSelectElement) {
    const delta = dir === 'up' || dir === 'left' ? -1 : 1
    const next = Math.min(el.options.length - 1, Math.max(0, el.selectedIndex + delta))
    if (next !== el.selectedIndex) {
      el.selectedIndex = next
      emit(el, el.value)
    }
    return
  }

  const input = el as HTMLInputElement
  if (input.type === 'text' || input.tagName === 'TEXTAREA') {
    // 文本框：左右移动光标，方便用键盘补字
    const start = input.selectionStart ?? 0
    const pos = dir === 'left' ? Math.max(0, start - 1) : Math.min(input.value.length, start + 1)
    input.setSelectionRange(pos, pos)
    return
  }

  const step = Number(input.step) || 1
  const min = input.min === '' ? -Infinity : Number(input.min)
  const max = input.max === '' ? Infinity : Number(input.max)
  const current = Number(input.value) || 0
  const delta = dir === 'left' || dir === 'down' ? -step : step
  const next = Math.min(max, Math.max(min, current + delta))
  if (next !== current) emit(input, String(next))
}

/* -------------------------------- 焦点移动 -------------------------------- */

export function moveFocus(dir: 'up' | 'down' | 'left' | 'right'): void {
  // 调节态下方向键只改值，不移动焦点
  if (adjusting()) {
    adjustBy(dir)
    return
  }
  const items = focusables()
  if (!items.length) return
  const current = focusedElement()
  if (!current) {
    const first = firstFocusable()
    if (first) {
      ensureFocusable(first)
      first.focus()
    }
    return
  }
  const cur = current.getBoundingClientRect()
  const cx = cur.left + cur.width / 2
  const cy = cur.top + cur.height / 2

  let best: HTMLElement | null = null
  let bestScore = Infinity

  for (const item of items) {
    if (item === current) continue
    const r = item.getBoundingClientRect()
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    const dx = x - cx
    const dy = y - cy

    let primary = 0
    let secondary = 0
    switch (dir) {
      case 'up':
        if (dy > -4) continue
        primary = -dy
        secondary = Math.abs(dx)
        break
      case 'down':
        if (dy < 4) continue
        primary = dy
        secondary = Math.abs(dx)
        break
      case 'left':
        if (dx > -4) continue
        primary = -dx
        secondary = Math.abs(dy)
        break
      case 'right':
        if (dx < 4) continue
        primary = dx
        secondary = Math.abs(dy)
        break
    }
    // 垂直移动时优先同列元素；水平移动时优先同行
    const aligned = dir === 'up' || dir === 'down' ? Math.abs(dx) < cur.width * 0.6 : Math.abs(dy) < cur.height * 0.6
    const score = primary + secondary * (aligned ? 0.25 : 2.2)
    if (score < bestScore) {
      bestScore = score
      best = item
    }
  }

  if (best) {
    ensureFocusable(best)
    best.focus()
    best.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  } else if (overlayOpen()) {
    // 弹窗内已到头：环回到首个/末个元素，避免焦点丢失
    const fallback = dir === 'up' || dir === 'left' ? items[items.length - 1] : items[0]
    ensureFocusable(fallback)
    fallback.focus()
  }
}

export function activateFocused(): void {
  // A 键在调节态下表示“改完确认”
  if (adjusting()) {
    endAdjust()
    return
  }
  const el = focusedElement()
  if (!el) {
    focusFirst()
    return
  }
  ensureFocusable(el)
  el.focus()

  // 下拉框：像鼠标点开一样弹出选项菜单（原生 select 的弹出层手柄进不去）
  if (el instanceof HTMLSelectElement) {
    openSelectMenu(el)
    return
  }

  if (el.matches(ADJUSTABLE)) {
    // 滑杆 / 下拉 / 数字框：进入调节态，方向键改值
    startAdjust(el)
    if (el instanceof HTMLInputElement && el.type === 'text') el.select()
    return
  }
  el.click()
}

/** 弹窗打开时记录来源焦点，关闭时归还，避免手柄焦点丢失 */
export function rememberFocus(): void {
  restoreTarget = focusedElement()
}

export function restoreFocus(): void {
  if (restoreTarget && document.contains(restoreTarget)) {
    ensureFocusable(restoreTarget)
    restoreTarget.focus()
  } else {
    focusFirst()
  }
  restoreTarget = null
  endAdjust()
}
