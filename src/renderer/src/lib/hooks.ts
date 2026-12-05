import { useCallback, useEffect, useRef, useState } from 'react'
import { useShortcut } from './shortcuts'

export function useDebounced<T>(value: T, delay = 200): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(timer)
  }, [value, delay])
  return debounced
}

/**
 * 跨页面请求聚焦：概览等没有搜索框的页面触发「聚焦搜索」时，
 * 先切到物料页，再由目标页 mount 后自行消费这个标记。
 */
let pendingSearchFocus = false

export function requestSearchFocus(): void {
  pendingSearchFocus = true
}

function consumeSearchFocus(): boolean {
  if (!pendingSearchFocus) return false
  pendingSearchFocus = false
  return true
}

/**
 * 跨页面的动作意图：快捷键在「没有对应界面」的页面上触发时，
 * 由 App 先切页并留一条意图，目标页挂载后消费掉（例如在概览页按 Ctrl+N）。
 */
export type PageIntent = 'new_item' | 'batch_select' | 'ai_new'

let pendingIntent: PageIntent | null = null

export function requestPageIntent(intent: PageIntent): void {
  pendingIntent = intent
}

export function consumePageIntent(intent: PageIntent): boolean {
  if (pendingIntent !== intent) return false
  pendingIntent = null
  return true
}

export function clearPageIntent(): void {
  pendingIntent = null
}

/**
 * 搜索框落焦。键位来自用户配置（默认 Ctrl+F），
 * 这里只订阅动作，不再硬编码按键。
 */
export function useSearchFocus(): React.RefObject<HTMLInputElement | null> {
  const ref = useRef<HTMLInputElement>(null)

  const focus = useCallback((): void => {
    const input = ref.current
    if (!input) return
    input.focus()
    input.select()
  }, [])

  useEffect(() => {
    // 从别的页面跳过来的情况，挂载后直接落焦
    if (consumeSearchFocus()) focus()
  }, [focus])

  useShortcut('search', focus)

  return ref
}
