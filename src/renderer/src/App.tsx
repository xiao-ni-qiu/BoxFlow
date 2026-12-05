import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ItemKind } from '@shared/constants'
import { normalizeAccent, normalizeTheme, type ThemeMode } from '@shared/theme'
import { requestPageIntent, requestSearchFocus } from '@renderer/lib/hooks'
import { installShortcutListener, useShortcut } from '@renderer/lib/shortcuts'
import { api } from '@renderer/lib/api'
import { useToast } from '@renderer/components/ui'
import { Sidebar, type ViewKey } from './components/Sidebar'
import { TitleBar } from './components/TitleBar'
import { OverviewPage } from './features/overview/OverviewPage'
import { ComponentsPage } from './features/components/ComponentsPage'
import { SuppliersPage } from './features/suppliers/SuppliersPage'
import { MovementsPage } from './features/movements/MovementsPage'
import { LocationsPage } from './features/locations/LocationsPage'
import { SettingsPage } from './features/settings/SettingsPage'
import { AboutPage } from './features/about/AboutPage'
import { AssistantPage } from './features/assistant/AssistantPage'
import { assistantStore } from './features/assistant/store'
import { BomPage } from './features/bom/BomPage'

const TITLES: Record<ViewKey, string> = {
  overview: '概览',
  assistant: 'AI 助手',
  bom: 'BOM 核验',
  components: '电子元器件',
  boards: '开发板',
  modules: '电子模块',
  hardware: '五金',
  consumables: '耗材',
  tool: '工具',
  surplus: '余料',
  suppliers: '供应商',
  movements: '出入库流水',
  locations: '存放位置',
  settings: '设置',
  about: '关于'
}

/** 各物料页面共用一套列表与表单，只是大类不同 */
const KIND_VIEWS: Partial<Record<ViewKey, ItemKind>> = {
  components: 'component',
  boards: 'board',
  modules: 'module',
  hardware: 'hardware',
  consumables: 'consumable',
  tool: 'tool',
  surplus: 'surplus'
}

const VIEWS = Object.keys(TITLES) as ViewKey[]

function initialView(): ViewKey {
  const hash = window.location.hash.replace('#', '')
  return VIEWS.includes(hash as ViewKey) ? (hash as ViewKey) : 'components'
}

export function App() {
  const [view, setView] = useState<ViewKey>(initialView)
  const queryClient = useQueryClient()
  const toast = useToast()

  // 界面字体跟随设置切换（默认 MiSans，可换回系统字体）
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => api.settings.get() })
  useEffect(() => {
    const font = settings?.fontFamily ?? 'misans'
    document.documentElement.setAttribute('data-font', font === 'system' ? 'system' : 'misans')
  }, [settings?.fontFamily])

  // 明暗主题：跟随系统时订阅系统偏好变化，切回浅色/深色就解绑
  const theme = normalizeTheme(settings?.theme)
  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => {
      const resolved: ThemeMode =
        theme === 'system' ? (query.matches ? 'dark' : 'light') : theme
      document.documentElement.setAttribute('data-theme', resolved)
      document.documentElement.style.colorScheme = resolved
    }
    apply()
    if (theme !== 'system') return undefined
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [theme])

  useEffect(() => {
    document.documentElement.setAttribute('data-accent', normalizeAccent(settings?.accentColor))
  }, [settings?.accentColor])

  // AI 流式事件在 App 层常驻订阅：助手页卸载后仍会累积到 store，切回来内容还在
  useEffect(() => {
    return api.ai.onEvent((event) => assistantStore.handleEvent(event))
  }, [])

  // AI 通过 MCP 写入后，主进程会推一条消息过来，这里刷新受影响的列表
  useEffect(() => {
    const keys = ['components', 'movements', 'overview', 'suppliers', 'facets', 'locations', 'component-detail', 'component-movements', 'mcp-status']
    return window.api.onMainMessage((message) => {
      if (message !== 'mcp-activity') return
      for (const key of keys) {
        void queryClient.invalidateQueries({ queryKey: [key] })
      }
    })
  }, [queryClient])

  const kind = KIND_VIEWS[view]

  // 全局快捷键：键盘只匹配一次，命中后按动作广播，具体页面自己订阅
  useEffect(() => {
    return installShortcutListener(() => settings?.shortcuts)
  }, [settings?.shortcuts])

  // 有搜索框的页面自己会处理「聚焦搜索」；其它页面（概览、流水、设置…）统一跳到物料页再落焦
  const hasSearchBox = Boolean(kind) || view === 'suppliers'
  useShortcut('search', () => {
    if (hasSearchBox) return
    requestSearchFocus()
    setView('components')
  })

  useShortcut('refresh', () => {
    void queryClient.invalidateQueries()
    toast.push('已刷新当前页数据')
  })
  useShortcut('go_overview', () => setView('overview'))
  useShortcut('go_components', () => setView('components'))
  useShortcut('go_bom', () => setView('bom'))
  useShortcut('go_assistant', () => setView('assistant'))
  useShortcut('go_settings', () => setView('settings'))

  // 页面级动作在没有对应界面时由这里兜底：先切页，再留一条意图给目标页消费
  useShortcut('new_item', () => {
    if (kind) return
    requestPageIntent('new_item')
    setView('components')
  })
  useShortcut('batch_select', () => {
    if (kind) return
    requestPageIntent('batch_select')
    setView('components')
  })
  useShortcut('ai_new', () => {
    if (view === 'assistant') return
    requestPageIntent('ai_new')
    setView('assistant')
  })

  return (
    <div className="flex h-full flex-col">
      <TitleBar title={TITLES[view]} />
      <div className="flex min-h-0 flex-1">
        <Sidebar view={view} onChange={setView} />
        <main
          className="min-w-0 flex-1 overflow-hidden bg-surface"
          style={{ borderLeft: '1px solid var(--hair)' }}
        >
          {view === 'overview' ? <OverviewPage onNavigate={setView} /> : null}
          {view === 'assistant' ? (
            <AssistantPage onOpenSettings={() => setView('settings')} />
          ) : null}
          {view === 'bom' ? <BomPage /> : null}
          {kind ? <ComponentsPage key={view} kind={kind} /> : null}
          {view === 'suppliers' ? <SuppliersPage /> : null}
          {view === 'movements' ? <MovementsPage /> : null}
          {view === 'locations' ? <LocationsPage /> : null}
          {view === 'settings' ? <SettingsPage /> : null}
          {view === 'about' ? <AboutPage /> : null}
        </main>
      </div>
    </div>
  )
}
