/**
 * 快捷键：动作定义、默认键位与「按键 → 组合键字符串」的统一规范化。
 *
 * 存储格式固定为 `Ctrl+Alt+Shift+Key` 顺序，主键用 Key 的语义名
 * （字母大写、Esc、Space、F1-F12、Up/Down 等）。用户配置只存与默认值不同的项，
 * 空字符串表示主动禁用该动作。
 *
 * 主进程校验与渲染进程匹配共用这一份定义，避免两边规则漂移。
 */

export type ShortcutAction =
  | 'search'
  | 'new_item'
  | 'batch_select'
  | 'save_form'
  | 'ai_new'
  | 'refresh'
  | 'go_overview'
  | 'go_components'
  | 'go_bom'
  | 'go_assistant'
  | 'go_settings'

export type ShortcutGroup = '全局' | '物料' | 'AI 助手' | '页面跳转'

export interface ShortcutDef {
  action: ShortcutAction
  label: string
  group: ShortcutGroup
  hint: string
  /** 默认组合键，空字符串表示默认不绑定 */
  default: string
  /** 输入框聚焦时是否仍然生效 */
  allowInInput?: boolean
}

export const SHORTCUT_DEFS: ShortcutDef[] = [
  {
    action: 'search',
    label: '聚焦搜索',
    group: '全局',
    hint: '在物料页选中搜索框；其它页面会先跳到电子元器件',
    default: 'Ctrl+F',
    allowInInput: true
  },
  {
    action: 'refresh',
    label: '刷新数据',
    group: '全局',
    hint: '重新拉取当前页面的列表与统计',
    default: 'F5',
    allowInInput: true
  },
  {
    action: 'go_overview',
    label: '跳到概览',
    group: '页面跳转',
    hint: '任何页面都能按，输入框里也生效',
    default: 'Ctrl+1',
    allowInInput: true
  },
  {
    action: 'go_components',
    label: '跳到电子元器件',
    group: '页面跳转',
    hint: '任何页面都能按，输入框里也生效',
    default: 'Ctrl+2',
    allowInInput: true
  },
  {
    action: 'go_bom',
    label: '跳到 BOM 核验',
    group: '页面跳转',
    hint: '任何页面都能按，输入框里也生效',
    default: 'Ctrl+3',
    allowInInput: true
  },
  {
    action: 'go_assistant',
    label: '跳到 AI 助手',
    group: '页面跳转',
    hint: '任何页面都能按，输入框里也生效',
    default: 'Ctrl+4',
    allowInInput: true
  },
  {
    action: 'go_settings',
    label: '跳到设置',
    group: '页面跳转',
    hint: '任何页面都能按，输入框里也生效',
    default: 'Ctrl+,',
    allowInInput: true
  },
  {
    action: 'new_item',
    label: '新建物料',
    group: '物料',
    hint: '不在物料页会先跳过去再打开表单',
    default: 'Ctrl+N',
    allowInInput: true
  },
  {
    action: 'batch_select',
    label: '切换多选',
    group: '物料',
    hint: '不在物料页会先跳过去再进入多选',
    default: 'Ctrl+Shift+M',
    allowInInput: true
  },
  {
    action: 'save_form',
    label: '保存表单',
    group: '物料',
    hint: '新建/编辑物料弹窗打开时生效',
    default: 'Ctrl+S',
    allowInInput: true
  },
  {
    action: 'ai_new',
    label: '新建对话',
    group: 'AI 助手',
    hint: '不在 AI 助手页会先跳过去再开新会话',
    default: 'Ctrl+Shift+N',
    allowInInput: true
  }
]

export type ShortcutMap = Partial<Record<ShortcutAction, string>>

const KNOWN_ACTIONS = new Set<string>(SHORTCUT_DEFS.map((item) => item.action))

export function isShortcutAction(value: string): value is ShortcutAction {
  return KNOWN_ACTIONS.has(value)
}

export function defaultShortcuts(): Record<ShortcutAction, string> {
  const map = {} as Record<ShortcutAction, string>
  for (const def of SHORTCUT_DEFS) map[def.action] = def.default
  return map
}

/** 键名规范化：字母统一大写，去掉修饰键本身的歧义写法 */
function normalizeKey(key: string): string {
  const raw = key.trim()
  if (!raw) return ''
  const lower = raw.toLowerCase()
  const aliases: Record<string, string> = {
    esc: 'Esc',
    escape: 'Esc',
    space: 'Space',
    ' ': 'Space',
    up: 'Up',
    down: 'Down',
    left: 'Left',
    right: 'Right',
    enter: 'Enter',
    tab: 'Tab',
    backspace: 'Backspace',
    delete: 'Delete',
    home: 'Home',
    end: 'End',
    pageup: 'PageUp',
    pagedown: 'PageDown'
  }
  if (aliases[lower]) return aliases[lower]
  if (/^f\d{1,2}$/.test(lower)) return lower.toUpperCase()
  if (raw.length === 1) return raw.toUpperCase()
  return raw
}

/** 把任意写法的组合键收敛成 `Ctrl+Alt+Shift+Key` */
export function canonicalCombo(combo: string): string {
  const tokens = combo
    .split('+')
    .map((token) => token.trim())
    .filter(Boolean)
  if (!tokens.length) return ''
  let ctrl = false
  let alt = false
  let shift = false
  let key = ''
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'meta' || lower === 'command') {
      ctrl = true
      continue
    }
    if (lower === 'alt' || lower === 'option') {
      alt = true
      continue
    }
    if (lower === 'shift') {
      shift = true
      continue
    }
    key = normalizeKey(token)
  }
  if (!key) return ''
  const parts: string[] = []
  if (ctrl) parts.push('Ctrl')
  if (alt) parts.push('Alt')
  if (shift) parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

/** 从键盘事件取组合键；只按下修饰键时返回 null */
export function comboFromEvent(event: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}): string | null {
  const key = normalizeKey(event.key)
  if (!key) return null
  if (['Control', 'Meta', 'Alt', 'Shift'].includes(key)) return null
  const parts: string[] = []
  if (event.ctrlKey || event.metaKey) parts.push('Ctrl')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

/** 用户配置里没有该项时回落到默认；返回 null 表示被禁用 */
export function resolveShortcut(map: ShortcutMap | undefined, action: ShortcutAction): string | null {
  const custom = map?.[action]
  if (custom !== undefined) {
    const canonical = canonicalCombo(custom)
    return canonical || null
  }
  const def = SHORTCUT_DEFS.find((item) => item.action === action)
  return def ? def.default || null : null
}

export function matchesCombo(
  event: {
    key: string
    ctrlKey: boolean
    metaKey: boolean
    altKey: boolean
    shiftKey: boolean
  },
  combo: string
): boolean {
  const fromEvent = comboFromEvent(event)
  return Boolean(fromEvent) && fromEvent === canonicalCombo(combo)
}

/** 界面上展示：Windows 用 Ctrl，macOS 用 ⌘ */
export function displayCombo(combo: string, isMac = false): string {
  if (!combo) return '未绑定'
  if (!isMac) return combo.replace(/\+/g, ' ')
  return combo
    .replace(/^Ctrl/, '⌘')
    .replace(/\+Alt/g, ' ⌥')
    .replace(/\+Shift/g, ' ⇧')
    .replace(/\+/g, ' ')
}

/** 是否正在输入框里打字，用于决定要不要拦下快捷键 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable
}
