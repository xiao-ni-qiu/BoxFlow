import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, FolderOpen, Type } from 'lucide-react'
import clsx from 'clsx'
import { ACCENTS, THEME_LABELS, THEME_MODES, normalizeAccent, normalizeTheme } from '@shared/theme'
import { api, ApiError } from '@renderer/lib/api'
import { Button, Field, Input, Modal, Select, Switch, useToast } from '@renderer/components/ui'
import { PageHeader } from '@renderer/features/overview/OverviewPage'
import { AiPanel } from './AiPanel'
import { CachePanel } from './CachePanel'
import { McpPanel } from './McpPanel'
import { ShortcutsPanel } from './ShortcutsPanel'
import { SourcesPanel } from './SourcesPanel'
import { WebdavPanel } from './WebdavPanel'

/** 设置分区：左侧目录与右侧卡片共用这份定义，顺序即页面顺序 */
const SECTIONS = [
  { id: 'storage', label: '数据存储' },
  { id: 'cache', label: '缓存清理' },
  { id: 'webdav', label: 'WebDAV 备份' },
  { id: 'ai', label: 'AI 助手' },
  { id: 'sources', label: '商城资料' },
  { id: 'appearance', label: '外观' },
  { id: 'shortcuts', label: '快捷键' },
  { id: 'window', label: '窗口与启动' },
  { id: 'mcp', label: 'AI 接入（MCP）' },
  { id: 'danger', label: '危险操作' }
] as const

function Card({
  id,
  title,
  description,
  children
}: {
  id: string
  title: string
  description?: string
  children: React.ReactNode
}) {
  return (
    <section id={id} className="rounded-card border border-hair" style={{ scrollMarginTop: 12 }}>
      <header className="px-4 pb-3 pt-3.5">
        <h2 className="text-[13px] font-medium text-t1">{title}</h2>
        {description ? <p className="mt-0.5 text-[12px] text-t2">{description}</p> : null}
      </header>
      <div className="px-4 pb-4">{children}</div>
    </section>
  )
}

function SettingRow({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <div
      className="flex items-center gap-4 py-3"
      style={{ borderTop: '1px solid var(--hair)' }}
    >
      <div className="min-w-0">
        <p className="text-[12.5px] text-t1">{label}</p>
        {hint ? <p className="mt-0.5 text-[11.5px] text-t3">{hint}</p> : null}
      </div>
      <div className="ml-auto shrink-0">{children}</div>
    </div>
  )
}

export function SettingsPage() {
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => api.settings.get() })
  const [confirmClear, setConfirmClear] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [backupPath, setBackupPath] = useState<string | null>(null)
  const [activeSection, setActiveSection] = useState<string>(SECTIONS[0].id)
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<string>(SECTIONS[0].id)
  /** 点目录触发的平滑滚动期间把高亮锁在点击项上，避免途经的分区抢走选中态 */
  const jumpLockRef = useRef<string | null>(null)
  const jumpTimerRef = useRef<number | null>(null)
  const toast = useToast()
  const queryClient = useQueryClient()

  const applyActive = useCallback((id: string): void => {
    if (activeRef.current === id) return
    activeRef.current = id
    setActiveSection(id)
  }, [])

  /**
   * 高亮判定：以「分区顶部越过容器顶下方的判定线」为准，取最后一个越线的分区。
   * 只看滚动位置，不看交叉批次的先后，避免相邻两节同时可见时判错。
   */
  const measureActive = useCallback(
    (force = false): void => {
      const root = scrollRef.current
      if (!root) return
      if (!force && jumpLockRef.current) return
      const line = root.getBoundingClientRect().top + 28
      let next: string = SECTIONS[0].id
      for (const section of SECTIONS) {
        const element = document.getElementById(section.id)
        if (!element) break
        if (element.getBoundingClientRect().top > line) break
        next = section.id
      }
      // 滚到底时最后几节可能永远够不到判定线，直接归给最后一个分区
      if (root.scrollTop + root.clientHeight >= root.scrollHeight - 2) {
        next = SECTIONS[SECTIONS.length - 1].id
      }
      applyActive(next)
    },
    [applyActive]
  )

  useEffect(() => {
    const root = scrollRef.current
    if (!root) return undefined

    // scroll 事件本身就按帧派发，直接量位置即可；不用 rAF 兜一层，
    // 否则窗口失焦时 rAF 被节流，高亮会停在旧位置。
    const onScroll = (): void => measureActive()

    /** 滚动停下（或兜底超时）后解锁，并按「有没有真的到达点击项」校正高亮 */
    const settle = (): void => {
      if (jumpTimerRef.current !== null) {
        window.clearTimeout(jumpTimerRef.current)
        jumpTimerRef.current = null
      }
      const target = jumpLockRef.current
      jumpLockRef.current = null
      const targetElement = target ? document.getElementById(target) : null
      if (target && targetElement) {
        const line = root.getBoundingClientRect().top + 36
        if (targetElement.getBoundingClientRect().top <= line) {
          applyActive(target)
          return
        }
      }
      measureActive(true)
    }

    root.addEventListener('scroll', onScroll, { passive: true })
    root.addEventListener('scrollend', settle)
    // 面板异步加载 / 窗口缩放会改变内容高度，位置变了要重算一次
    const resize = new ResizeObserver(() => measureActive())
    resize.observe(root)
    if (contentRef.current) resize.observe(contentRef.current)
    measureActive(true)

    return () => {
      if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current)
      root.removeEventListener('scroll', onScroll)
      root.removeEventListener('scrollend', settle)
      resize.disconnect()
    }
    // settings 到位前页面是加载态，卡片还没挂载，必须等数据到了再算
  }, [settings, applyActive, measureActive])

  const jump = (id: string): void => {
    const element = document.getElementById(id)
    if (!element) return
    // 立刻锁定点击项，平滑滚动途中不再跟随
    applyActive(id)
    jumpLockRef.current = id
    if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current)
    element.scrollIntoView({ behavior: 'smooth', block: 'start' })
    // scrollend 不一定每次都来（无位移时没有），留个兜底
    jumpTimerRef.current = window.setTimeout(() => {
      jumpTimerRef.current = null
      const root = scrollRef.current
      jumpLockRef.current = null
      if (!root) return
      const line = root.getBoundingClientRect().top + 36
      if (element.getBoundingClientRect().top <= line) applyActive(id)
      else measureActive(true)
    }, 700)
  }

  const patch = useMutation({
    mutationFn: (next: Record<string, unknown>) => api.settings.update(next),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '保存失败', 'error')
  })

  const backup = useMutation({
    mutationFn: () => api.settings.backupNow(),
    onSuccess: (result) => {
      setBackupPath(result.path)
      toast.push('已生成备份快照')
    },
    onError: () => toast.push('备份失败', 'error')
  })

  const clearAll = useMutation({
    mutationFn: () => api.settings.resetData(),
    onSuccess: () => {
      void queryClient.invalidateQueries()
      setConfirmClear(false)
      toast.push('已清空全部数据')
    },
    onError: () => toast.push('清空失败', 'error')
  })

  if (!settings) {
    return <div className="p-7 text-[12.5px] text-t3">加载中…</div>
  }

  return (
    <div className="flex h-full min-h-0">
      <nav
        className="flex w-[168px] shrink-0 flex-col px-4 pb-6 pt-6"
        style={{ borderRight: '1px solid var(--hair)' }}
      >
        <p className="px-2 pb-2 text-[11px] uppercase tracking-wide text-t3">设置目录</p>
        {SECTIONS.map((section) => {
          const active = activeSection === section.id
          return (
            <button
              key={section.id}
              type="button"
              onClick={() => jump(section.id)}
              className={clsx(
                'mb-0.5 rounded-ctl px-2 py-1.5 text-left text-[12px] transition-colors duration-fast',
                active ? 'font-medium' : 'text-t2 hover:bg-sunken hover:text-t1'
              )}
              style={
                active
                  ? { background: 'var(--accent-soft)', color: 'var(--accent)' }
                  : undefined
              }
            >
              {section.label}
            </button>
          )
        })}
      </nav>

      <div ref={scrollRef} className="min-w-0 flex-1 overflow-auto">
        <PageHeader title="设置" meta="所有数据都保存在本机，不上传任何服务器" centered />

        <div ref={contentRef} className="mx-auto grid w-full max-w-[880px] gap-3 px-7 pb-10 pt-5">
          <Card
            id="storage"
            title="数据存储"
            description="数据库与附件都在这个目录里，整个目录拷走就是完整备份"
          >
            <div
              className="flex items-center gap-2 pb-3"
              style={{ borderBottom: '1px solid var(--hair)' }}
            >
              <code
                className="mono min-w-0 flex-1 truncate rounded-ctl px-2.5 py-1.5 text-[12px] text-t2"
                style={{ background: 'var(--bg-sunken)' }}
              >
                {settings.dataDir}
              </code>
              <Button onClick={() => void api.settings.openDataDir()}>
                <FolderOpen size={13} strokeWidth={1.6} />
                打开
              </Button>
              <Button
                onClick={async () => {
                  const picked = await api.settings.pickDataDir()
                  if (picked) patch.mutate({ dataDir: picked })
                }}
              >
                更改
              </Button>
            </div>

            <SettingRow label="立即备份" hint="生成一致性快照，不影响正常使用">
              <div className="flex items-center gap-2">
                {backupPath ? (
                  <span className="max-w-[180px] truncate text-[11.5px] text-t3">
                    {backupPath.split(/[\\/]/).pop()}
                  </span>
                ) : null}
                <Button onClick={() => backup.mutate()} disabled={backup.isPending}>
                  {backup.isPending ? '备份中…' : '备份'}
                </Button>
              </div>
            </SettingRow>
          </Card>

          <Card
            id="cache"
            title="缓存清理"
            description="检索快照、已下载手册、对话记录与日志，清掉不占地方也不影响库存"
          >
            <CachePanel />
          </Card>

          <Card
            id="webdav"
            title="WebDAV 备份"
            description="把数据库快照传到坚果云等 WebDAV 网盘，换电脑或误删时可一键恢复"
          >
            <WebdavPanel />
          </Card>

          <Card
            id="ai"
            title="AI 助手"
            description="选一家模型服务商，填好 Key 就能在「AI 助手」页用对话管理库存"
          >
            <AiPanel />
          </Card>

          <Card
            id="sources"
            title="商城资料"
            description="物料详情页自动匹配立创商城的商品图与数据手册"
          >
            <SourcesPanel />
          </Card>

          <Card id="appearance" title="外观" description="明暗模式、主题色与界面字体，改完立即生效">
            <div style={{ marginTop: -12 }}>
              <SettingRow
                label="主题"
                hint="深色模式适合夜间；跟随系统会随系统设置在两种模式间自动切换"
              >
                <div
                  className="flex gap-0.5 rounded-ctl p-0.5"
                  style={{ background: 'var(--bg-sunken)' }}
                >
                  {THEME_MODES.map((mode) => {
                    const active = normalizeTheme(settings.theme) === mode
                    return (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => patch.mutate({ theme: mode })}
                        className="rounded-[6px] px-2.5 py-[3px] text-[12px] transition-colors duration-fast"
                        style={
                          active
                            ? {
                                background: 'var(--accent-soft)',
                                color: 'var(--accent)',
                                fontWeight: 500
                              }
                            : { color: 'var(--text-2)' }
                        }
                      >
                        {THEME_LABELS[mode]}
                      </button>
                    )
                  })}
                </div>
              </SettingRow>
              <SettingRow label="主题色" hint="作用于选中项、主按钮与强调文字">
                <div className="flex items-center gap-2">
                  {ACCENTS.map((accent) => {
                    const active = normalizeAccent(settings.accentColor) === accent.key
                    return (
                      <button
                        key={accent.key}
                        type="button"
                        aria-label={accent.label}
                        title={accent.label}
                        onClick={() => patch.mutate({ accentColor: accent.key })}
                        className="flex h-6 w-6 items-center justify-center rounded-full transition-transform duration-fast hover:scale-110"
                        style={{
                          background: accent.swatch,
                          boxShadow: active
                            ? '0 0 0 2px var(--bg-surface), 0 0 0 3.5px ' + accent.swatch
                            : 'none'
                        }}
                      >
                        {active ? <Check size={12} strokeWidth={3} color="#fff" /> : null}
                      </button>
                    )
                  })}
                </div>
              </SettingRow>
              <SettingRow label="界面字体" hint="默认使用小米 MiSans，免费可商用">
                <div className="w-[220px]">
                  <Select
                    value={settings.fontFamily ?? 'misans'}
                    onChange={(e) => patch.mutate({ fontFamily: e.target.value })}
                  >
                    <option value="misans">MiSans（小米）</option>
                    <option value="system">系统默认字体</option>
                  </Select>
                </div>
              </SettingRow>
            </div>
            <p className="mt-1 flex items-center gap-1.5 text-[11.5px] text-t3">
              <Type size={12} strokeWidth={1.6} />
              本软件界面使用小米开源字体 MiSans，特此注明。
            </p>
          </Card>

          <Card
            id="shortcuts"
            title="快捷键"
            description="默认键位可直接用，也可以改成自己顺手的组合；改完立即生效"
          >
            <ShortcutsPanel />
          </Card>

          <Card
            id="window"
            title="窗口与启动"
            description="关闭窗口后程序会留在系统托盘，AI 仍可读写库存"
          >
            <div style={{ marginTop: -12 }}>
              <SettingRow label="关闭窗口时最小化到托盘" hint="关掉后点 × 会直接退出程序">
                <Switch
                  checked={settings.closeToTray}
                  onChange={(next) => patch.mutate({ closeToTray: next })}
                />
              </SettingRow>
              <SettingRow label="最小化时收进托盘" hint="任务栏不保留窗口">
                <Switch
                  checked={settings.minimizeToTray}
                  onChange={(next) => patch.mutate({ minimizeToTray: next })}
                />
              </SettingRow>
              <SettingRow label="开机自动启动" hint="安装版生效，开发模式下不写注册表">
                <Switch
                  checked={settings.launchAtLogin}
                  onChange={(next) => patch.mutate({ launchAtLogin: next })}
                />
              </SettingRow>
            </div>
          </Card>

          <Card
            id="mcp"
            title="AI 接入（MCP）"
            description="让 WorkBuddy、Codex、豆包工作版直接查询和增加库存"
          >
            <McpPanel />
          </Card>

          <Card id="danger" title="危险操作" description="不可撤销，建议先备份">
            <div className="flex items-center gap-4 pt-1">
              <div>
                <p className="text-[12.5px] text-t1">清空全部数据</p>
                <p className="mt-0.5 text-[11.5px] text-t3">
                  删除所有物料、供应商、位置与流水，程序恢复空白状态
                </p>
              </div>
              <Button className="ml-auto" onClick={() => setConfirmClear(true)}>
                <span className="text-danger">清空数据</span>
              </Button>
            </div>
          </Card>

          <p className="text-[11.5px] text-t3">
            BoxFlow v{__APP_VERSION__} · Electron + SQLite · 数据仅存于本机
          </p>
        </div>
      </div>

      <Modal
        open={confirmClear}
        onClose={() => {
          setConfirmClear(false)
          setConfirmText('')
        }}
        title="确认清空全部数据？"
        subtitle="这一步没有撤销，备份文件不会被删除"
        width={440}
        footer={
          <>
            <Button onClick={() => setConfirmClear(false)}>取消</Button>
            <Button
              variant="primary"
              onClick={() => clearAll.mutate()}
              disabled={clearAll.isPending || confirmText !== '清空'}
              style={{ background: 'var(--danger)' }}
            >
              {clearAll.isPending ? '清空中…' : '确认清空'}
            </Button>
          </>
        }
      >
        <Field label="请输入 清空 以确认">
          <Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="清空" />
        </Field>
      </Modal>
    </div>
  )
}
