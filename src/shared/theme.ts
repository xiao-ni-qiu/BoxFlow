/**
 * 外观设置：明暗模式与主题色。
 *
 * 主题色只改「强调色」这一组变量，背景与文字仍由明暗主题决定，
 * 这样加色板不用为每个颜色维护一整套界面色。
 */

export const THEME_MODES = ['light', 'dark', 'system'] as const
export type ThemeMode = (typeof THEME_MODES)[number]

export const THEME_LABELS: Record<ThemeMode, string> = {
  light: '浅色',
  dark: '深色',
  system: '跟随系统'
}

export const ACCENT_KEYS = ['indigo', 'blue', 'teal', 'emerald', 'amber', 'rose', 'violet'] as const
export type AccentKey = (typeof ACCENT_KEYS)[number]

export interface AccentMeta {
  key: AccentKey
  label: string
  /** 浅色主题下色板圆的颜色，也用作预览 */
  swatch: string
}

export const ACCENTS: AccentMeta[] = [
  { key: 'indigo', label: '靛蓝', swatch: '#4f46e5' },
  { key: 'blue', label: '湖蓝', swatch: '#2563eb' },
  { key: 'teal', label: '青绿', swatch: '#0d9488' },
  { key: 'emerald', label: '翠绿', swatch: '#059669' },
  { key: 'amber', label: '琥珀', swatch: '#d97706' },
  { key: 'rose', label: '玫红', swatch: '#e11d48' },
  { key: 'violet', label: '紫罗兰', swatch: '#7c3aed' }
]

export function normalizeTheme(value: unknown): ThemeMode {
  return (THEME_MODES as readonly string[]).includes(String(value))
    ? (String(value) as ThemeMode)
    : 'light'
}

export function normalizeAccent(value: unknown): AccentKey {
  return (ACCENT_KEYS as readonly string[]).includes(String(value))
    ? (String(value) as AccentKey)
    : 'indigo'
}
