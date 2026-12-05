import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowUp,
  Check,
  FileSpreadsheet,
  MessageSquarePlus,
  Settings2,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X
} from 'lucide-react'
import clsx from 'clsx'
import type { AiConversation, AiToolTrace, ParsedReport } from '@shared/ai'
import { api, ApiError } from '@renderer/lib/api'
import { consumePageIntent } from '@renderer/lib/hooks'
import { shortcutLabel, useShortcut } from '@renderer/lib/shortcuts'
import { Button, IconButton, useToast } from '@renderer/components/ui'
import { Markdown } from './Markdown'
import { assistantStore, useAssistantState } from './store'

interface PendingConfirm {
  callId: string
  title: string
  summary: string
  args: Record<string, unknown>
}

const SUGGESTIONS = [
  '现在有哪些物料快用完了？按缺口从大到小列一下',
  '帮我查一下 STM32F103C8T6 还剩多少、放在哪',
  '这批新到的 10kΩ 电阻入库 500 个，放到 A-01-03'
]

/** 会话列表里的时间：今天显示时分，今年显示月日，更早显示年月日 */
function listTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

function ToolCard({ trace }: { trace: AiToolTrace }) {
  const [open, setOpen] = useState(false)
  return (
    <div
      className="mt-1.5 overflow-hidden rounded-ctl border"
      style={{ borderColor: 'var(--hair)', background: 'var(--bg-panel)' }}
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <Wrench size={12} strokeWidth={1.7} className="shrink-0 text-t3" />
        <span className="shrink-0 text-[12px] text-t2">{trace.title}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-t3">{trace.summary}</span>
        {trace.ok ? (
          <Check size={12} strokeWidth={2} style={{ color: 'var(--ok)' }} />
        ) : (
          <X size={12} strokeWidth={2} style={{ color: 'var(--danger)' }} />
        )}
      </button>
      {open ? (
        <pre
          className="mono max-h-40 overflow-auto px-3 pb-2 text-[11px] leading-relaxed text-t3"
          style={{ borderTop: '1px solid var(--hair)' }}
        >
          {JSON.stringify(trace.args, null, 2)}
        </pre>
      ) : null}
    </div>
  )
}

function Typing() {
  return (
    <span className="inline-flex items-center gap-1 py-1">
      {[0, 1, 2].map((index) => (
        <span
          key={index}
          className="h-1 w-1 animate-pulse rounded-full"
          style={{ background: 'var(--text-3)', animationDelay: `${index * 160}ms` }}
        />
      ))}
    </span>
  )
}

function HistoryRail({
  conversations,
  activeId,
  runningId,
  newKey,
  onOpen,
  onNew,
  onRemove
}: {
  conversations: AiConversation[]
  activeId: string | null
  runningId: string | null
  newKey: string
  onOpen: (id: string) => void
  onNew: () => void
  onRemove: (id: string) => void
}) {
  return (
    <aside
      className="flex w-[212px] shrink-0 flex-col"
      style={{ borderRight: '1px solid var(--hair)', background: 'var(--bg-panel)' }}
    >
      <div className="px-3 pb-2 pt-3">
        <button
          type="button"
          onClick={onNew}
          className="flex w-full items-center gap-2 rounded-ctl px-2.5 py-[7px] text-[12.5px] font-medium transition-opacity duration-fast hover:opacity-90"
          style={{ background: 'var(--accent)', color: '#fff' }}
        >
          <MessageSquarePlus size={14} strokeWidth={1.8} className="shrink-0" />
          <span>新建对话</span>
          <span className="mono ml-auto shrink-0 text-[10px] font-normal" style={{ opacity: 0.75 }}>
            {newKey}
          </span>
        </button>
      </div>

      <div className="flex items-center gap-2 px-3 pb-1.5">
        <p className="text-[11px] uppercase tracking-wide text-t3">历史对话</p>
        <span className="text-[11px] text-t3">{conversations.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-3">
        {conversations.length === 0 ? (
          <p className="px-2 py-6 text-center text-[11.5px] leading-relaxed text-t3">
            还没有历史对话
            <br />
            发第一条消息后会自动保存
          </p>
        ) : (
          conversations.map((conversation) => {
            const active = conversation.id === activeId
            const running = conversation.id === runningId
            return (
              <div
                key={conversation.id}
                className={clsx(
                  'group mb-0.5 flex items-center gap-2 rounded-ctl px-2 py-1.5 transition-colors duration-fast',
                  active ? 'text-t1' : 'text-t2 hover:bg-sunken'
                )}
                style={active ? { background: 'var(--accent-soft)' } : undefined}
              >
                <button
                  type="button"
                  onClick={() => onOpen(conversation.id)}
                  className="min-w-0 flex-1 text-left"
                  title={conversation.title}
                >
                  <span
                    className="block truncate text-[12px]"
                    style={active ? { color: 'var(--accent)', fontWeight: 500 } : undefined}
                  >
                    {conversation.title || '新对话'}
                  </span>
                  <span className="mt-0.5 block text-[10.5px] text-t3">
                    {running ? '正在回答…' : listTime(conversation.updatedAt)}
                  </span>
                </button>
                {running ? (
                  <span
                    className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full"
                    style={{ background: 'var(--accent)' }}
                  />
                ) : null}
                <button
                  type="button"
                  aria-label="删除这个对话"
                  title="删除这个对话"
                  onClick={(event) => {
                    event.stopPropagation()
                    onRemove(conversation.id)
                  }}
                  className="shrink-0 rounded p-0.5 text-t3 opacity-0 transition-opacity duration-fast hover:text-danger group-hover:opacity-100"
                >
                  <Trash2 size={12} strokeWidth={1.7} />
                </button>
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}

export function AssistantPage({ onOpenSettings }: { onOpenSettings: () => void }) {
  const toast = useToast()
  const { data: config } = useQuery({ queryKey: ['ai-config'], queryFn: () => api.ai.config() })
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => api.settings.get() })
  const state = useAssistantState()

  const [input, setInput] = useState('')
  const [report, setReport] = useState<ParsedReport | null>(null)
  const [sending, setSending] = useState(false)

  const bottomRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const activeId = state.activeId
  const bucket = activeId ? state.buckets[activeId] : undefined
  const messages = bucket?.messages ?? []
  const confirm: PendingConfirm | null = bucket?.confirm ?? null
  const running = Boolean(state.runConversationId)
  const activeRunning = Boolean(activeId && state.runConversationId === activeId)
  const loading = Boolean(bucket?.loading) || state.listLoading

  useEffect(() => {
    void assistantStore.init()
  }, [])

  // 切到会话时若还没拉过历史，补一次
  useEffect(() => {
    if (!activeId) return
    const current = state.buckets[activeId]
    if (current && (current.loaded || current.loading)) return
    void assistantStore.openConversation(activeId)
  }, [activeId, state.buckets])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [messages, confirm])

  const configured = Boolean(config?.ready)

  const submit = useCallback(async () => {
    const text = input.trim()
    if (sending || running || (!text && !report)) return
    if (!configured) {
      onOpenSettings()
      return
    }
    setSending(true)
    setInput('')
    const error = await assistantStore.send(text, report)
    setSending(false)
    if (error) {
      toast.push(error, 'error')
      setInput(text)
      return
    }
    setReport(null)
  }, [configured, input, onOpenSettings, report, running, sending, toast])

  const stop = (): void => {
    void assistantStore.abort()
  }

  const answer = async (approved: boolean): Promise<void> => {
    if (!confirm) return
    await assistantStore.answerConfirm(confirm.callId, approved)
  }

  const attach = async (): Promise<void> => {
    try {
      const parsed = await api.ai.pickReport()
      if (!parsed) return
      setReport(parsed)
      if (parsed.truncated) {
        toast.push(`报表较大，只读取了前 ${parsed.meta.rows} 行的一部分`)
      }
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : '读取报表失败', 'error')
    }
  }

  const newChat = async (): Promise<void> => {
    if (running) stop()
    setInput('')
    setReport(null)
    try {
      await assistantStore.newConversation()
    } catch {
      toast.push('新建对话失败', 'error')
    }
  }

  const remove = async (id: string): Promise<void> => {
    try {
      await assistantStore.removeConversation(id)
    } catch {
      toast.push('删除对话失败', 'error')
    }
  }

  useShortcut('ai_new', () => void newChat())

  // 从别的页面按「新建对话」跳过来时，挂载后直接开一个新会话
  useEffect(() => {
    if (!consumePageIntent('ai_new')) return
    void newChat()
    // 只在首次挂载时消费一次意图
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const runningHint = useMemo(() => {
    if (!running) return ''
    if (activeRunning) return '正在生成，可点右侧停止'
    return '另一个对话正在回答，可切过去查看'
  }, [activeRunning, running])

  return (
    <div className="flex h-full min-h-0">
      <HistoryRail
        conversations={state.conversations}
        activeId={activeId}
        runningId={state.runConversationId}
        newKey={shortcutLabel(settings?.shortcuts, 'ai_new')}
        onOpen={(id) => void assistantStore.openConversation(id)}
        onNew={() => void newChat()}
        onRemove={(id) => void remove(id)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center px-7 pb-3 pt-6">
          <div className="min-w-0">
            <h1 className="text-[20px] font-medium leading-[1.3] tracking-[-0.2px] text-t1">
              AI 助手
            </h1>
            <p className="mt-1.5 truncate text-[12px] text-t2">
              {config
                ? config.ready
                  ? `当前模型 ${config.model} · 改动库存${config.confirmWrites ? '前会先问你' : '会直接执行'}`
                  : '还没配置模型，先去设置里填一下'
                : '正在读取配置…'}
            </p>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {config && !config.ready ? (
              <Button onClick={onOpenSettings}>
                <Settings2 size={13} strokeWidth={1.6} />
                去设置
              </Button>
            ) : null}
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-auto">
          <div className="mx-auto w-full max-w-[820px] px-7 pb-6">
            {loading ? (
              <p className="py-16 text-center text-[12.5px] text-t3">加载对话…</p>
            ) : messages.length === 0 ? (
              <div className="py-12">
                <div
                  className="flex h-11 w-11 items-center justify-center rounded-[12px]"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  <Sparkles size={20} strokeWidth={1.6} />
                </div>
                <h2 className="mt-4 text-[17px] font-medium text-t1">
                  {configured ? '想让仓库做点什么？' : '先配一个模型再聊'}
                </h2>
                <p className="mt-1.5 max-w-[520px] text-[12.5px] leading-relaxed text-t2">
                  {configured
                    ? '直接说人话就行——查库存、入库、出库、盘点，或者把一份到货清单丢进来让它逐行核对。也可以问和库存无关的技术问题。'
                    : '到「设置 → AI 助手」选一家服务商，填上 API Key 即可。支持 DeepSeek、Kimi、通义千问、智谱、OpenAI、Claude、Gemini 和本地 Ollama。'}
                </p>

                {configured ? (
                  <div className="mt-5 grid gap-2">
                    {SUGGESTIONS.map((item) => (
                      <button
                        key={item}
                        type="button"
                        onClick={() => {
                          setInput(item)
                          textareaRef.current?.focus()
                        }}
                        className="rounded-ctl border px-3.5 py-2.5 text-left text-[12.5px] text-t2 transition-colors duration-fast hover:text-t1"
                        style={{ borderColor: 'var(--hair)' }}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                ) : (
                  <Button variant="primary" className="mt-5" onClick={onOpenSettings}>
                    打开模型设置
                  </Button>
                )}
              </div>
            ) : (
              <div className="pt-2">
                {messages.map((message) =>
                  message.role === 'user' ? (
                    <div key={message.id} className="mt-6 flex justify-end">
                      <div
                        className="max-w-[78%] rounded-card px-3.5 py-2.5 text-[13px] leading-relaxed text-t1"
                        style={{ background: 'var(--accent-soft)' }}
                      >
                        {message.content ? (
                          <p className="whitespace-pre-wrap">{message.content}</p>
                        ) : null}
                        {message.attachments.map((file) => (
                          <div
                            key={file.name}
                            className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-t2"
                          >
                            <FileSpreadsheet size={12} strokeWidth={1.6} />
                            {file.name} · {file.rows} 行
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div key={message.id} className="mt-6">
                      <div className="flex items-center gap-1.5 text-[11.5px] text-t3">
                        <Sparkles size={12} strokeWidth={1.7} />
                        助手
                      </div>
                      <div className="mt-1.5">
                        {message.content ? (
                          <Markdown text={message.content} />
                        ) : message.streaming ? (
                          <Typing />
                        ) : null}
                      </div>
                      {message.tools.map((trace) => (
                        <ToolCard key={trace.callId} trace={trace} />
                      ))}
                      {message.error ? (
                        <p className="mt-2 text-[12px]" style={{ color: 'var(--danger)' }}>
                          {message.error}
                        </p>
                      ) : null}
                    </div>
                  )
                )}

                {confirm ? (
                  <div
                    className="mt-4 rounded-card border px-4 py-3"
                    style={{ borderColor: 'var(--accent)', background: 'var(--accent-soft)' }}
                  >
                    <p className="text-[12.5px] font-medium text-t1">需要你确认这次写入</p>
                    <p className="mt-1 text-[12px] text-t2">
                      {confirm.title} · {confirm.summary}
                    </p>
                    <pre className="mono mt-2 max-h-32 overflow-auto text-[11px] leading-relaxed text-t3">
                      {JSON.stringify(confirm.args, null, 2)}
                    </pre>
                    <div className="mt-3 flex items-center gap-2">
                      <Button variant="primary" onClick={() => void answer(true)}>
                        <Check size={13} strokeWidth={2} />
                        执行
                      </Button>
                      <Button onClick={() => void answer(false)}>跳过</Button>
                      <span className="ml-auto text-[11px] text-t3">5 分钟内不选会自动跳过</span>
                    </div>
                  </div>
                ) : null}

                <div ref={bottomRef} className="h-1" />
              </div>
            )}
          </div>
        </div>

        <div className="shrink-0 px-7 pb-5 pt-2">
          <div className="mx-auto w-full max-w-[820px]">
            {report ? (
              <div
                className="mb-2 flex items-center gap-2 rounded-ctl px-3 py-2 text-[12px] text-t2"
                style={{ background: 'var(--bg-sunken)' }}
              >
                <FileSpreadsheet size={13} strokeWidth={1.6} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {report.meta.name} · {report.meta.rows} 行
                  {report.truncated ? '（过长已截断）' : ''}
                </span>
                <IconButton label="移除报表" onClick={() => setReport(null)}>
                  <X size={13} strokeWidth={1.8} />
                </IconButton>
              </div>
            ) : null}

            <div
              className="rounded-card border px-3 py-2 transition-colors focus-within:border-accent"
              style={{ borderColor: 'var(--hair)', background: 'var(--bg-surface)' }}
            >
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void submit()
                  }
                }}
                rows={2}
                disabled={!activeRunning && running}
                placeholder={
                  !configured
                    ? '还没配置模型，先到设置里填 Key'
                    : activeRunning
                      ? '正在回答，稍候或点右侧停止'
                      : running
                        ? '另一个对话正在回答，切过去查看或先停止'
                        : '例如：把这份表里的数量都入到库存 / 5 个 10kΩ 电阻出库给样机 / 哪些物料该补货了'
                }
                className="max-h-40 w-full resize-none bg-transparent px-1 py-1 text-[13px] leading-relaxed text-t1 outline-none placeholder:text-t3 disabled:opacity-60"
              />
              <div className="flex items-center gap-1.5 px-1">
                <IconButton
                  label="上传物料报表"
                  onClick={() => void attach()}
                  disabled={running}
                >
                  <FileSpreadsheet size={15} strokeWidth={1.6} />
                </IconButton>
                <span className="text-[11px] text-t3">
                  {running ? runningHint : 'Enter 发送 · Shift+Enter 换行'}
                </span>
                <div className="ml-auto">
                  {activeRunning ? (
                    <button
                      type="button"
                      onClick={stop}
                      aria-label="停止生成"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-ctl text-t2 transition-colors duration-fast hover:bg-sunken hover:text-t1"
                    >
                      <Square size={13} strokeWidth={2} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void submit()}
                      disabled={running || sending || (!input.trim() && !report)}
                      aria-label="发送"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-ctl text-white transition-opacity duration-fast disabled:opacity-40"
                      style={{ background: 'var(--accent)' }}
                    >
                      <ArrowUp size={15} strokeWidth={2} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            <p className="mt-2 text-center text-[11px] text-t3">
              {configured && config?.confirmWrites
                ? '涉及库存的写入会先给你看明细，确认后才执行'
                : 'AI 可能出错，重要数据建议先备份'}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}
