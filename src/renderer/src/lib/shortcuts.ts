import { useEffect, useRef } from 'react'
import { SHORTCUT_DEFS, isTypingTarget, matchesCombo, resolveShortcut } from '@shared/shortcuts'
import type { ShortcutAction, ShortcutMap } from '@shared/shortcuts'

/**
 * 快捷键分发：App 负责监听键盘，按用户配置匹配到动作后广播；
 * 具体页面各自订阅关心的动作，不必知道键位是什么。
 */
type Handler = () => void

const handlers = new Map<ShortcutAction, Set<Handler>>()

export function onShortcut(action: ShortcutAction, handler: Handler): () => void {
  const bucket = handlers.get(action) ?? new Set<Handler>()
  bucket.add(handler)
  handlers.set(action, bucket)
  return () => {
    bucket.delete(handler)
    if (!bucket.size) handlers.delete(action)
  }
}

export function emitShortcut(action: ShortcutAction): void {
  for (const handler of [...(handlers.get(action) ?? [])]) handler()
}

/** 组件内订阅某个动作；回调变化时自动换绑 */
export function useShortcut(action: ShortcutAction, handler: Handler, enabled = true): void {
  const ref = useRef(handler)
  ref.current = handler

  useEffect(() => {
    if (!enabled) return undefined
    return onShortcut(action, () => ref.current())
  }, [action, enabled])
}

/**
 * 全局键盘监听：按下与配置匹配的组合键就广播。
 * 输入态下只放行标记了 allowInInput 的动作（例如保存、搜索），
 * 否则打字时 Ctrl+N 会突然弹出新建窗口。
 */
export function installShortcutListener(
  getMap: () => ShortcutMap | undefined
): () => void {
  const onKey = (event: KeyboardEvent): void => {
    const map = getMap()
    const typing = isTypingTarget(event.target)
    for (const def of SHORTCUT_DEFS) {
      if (typing && !def.allowInInput) continue
      const combo = resolveShortcut(map, def.action)
      if (!combo || !matchesCombo(event, combo)) continue
      event.preventDefault()
      emitShortcut(def.action)
      return
    }
  }
  window.addEventListener('keydown', onKey)
  return () => window.removeEventListener('keydown', onKey)
}

/** 界面上显示给用户看的当前键位 */
export function shortcutLabel(map: ShortcutMap | undefined, action: ShortcutAction): string {
  const def = SHORTCUT_DEFS.find((item) => item.action === action)
  const combo = resolveShortcut(map, action)
  if (!combo) return '未绑定'
  const isMac = /Mac/i.test(navigator.platform)
  if (!isMac) return combo.replace(/\+/g, ' ')
  return combo
    .replace(/^Ctrl/, '⌘')
    .replace(/\+Alt/g, ' ⌥')
    .replace(/\+Shift/g, ' ⇧')
    .replace(/\+/g, ' ')
}

export { SHORTCUT_DEFS }
