import { useSyncExternalStore } from 'react'
import type {
  AiChatMessage,
  AiConversation,
  AiEvent,
  AiToolTrace,
  ParsedReport
} from '@shared/ai'
import { api, ApiError } from '@renderer/lib/api'

/**
 * AI 对话状态放在模块级而不是组件里。
 *
 * 起因：助手页一卸载，流式回调就没人接了，切回来只能看到「最新一次会话」，
 * 正在生成的内容全部丢掉。现在事件订阅常驻在 App 层，状态也留在这里，
 * 页面只是个渲染器——来回切页不会中断，回来后原样还在。
 *
 * 每个会话一个 bucket，互不干扰：A 在生成时切到 B，B 正常查看，A 继续在后台累积。
 */

export interface UiMessage extends AiChatMessage {
  streaming?: boolean
}

export interface PendingConfirm {
  callId: string
  name: string
  title: string
  summary: string
  args: Record<string, unknown>
}

interface Bucket {
  messages: UiMessage[]
  /** 是否已从数据库拉过历史 */
  loaded: boolean
  loading: boolean
  /** 该会话是否有正在生成的回答 */
  running: boolean
  confirm: PendingConfirm | null
}

export interface AssistantState {
  conversations: AiConversation[]
  activeId: string | null
  buckets: Record<string, Bucket>
  /** 正在生成的那一轮属于哪个会话 */
  runConversationId: string | null
  listLoading: boolean
  initialized: boolean
}

const emptyBucket = (): Bucket => ({
  messages: [],
  loaded: false,
  loading: false,
  running: false,
  confirm: null
})

let state: AssistantState = {
  conversations: [],
  activeId: null,
  buckets: {},
  runConversationId: null,
  listLoading: false,
  initialized: false
}

const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function set(next: Partial<AssistantState>): void {
  state = { ...state, ...next }
  emit()
}

function patchBucket(id: string, patch: Partial<Bucket>): void {
  const current = state.buckets[id] ?? emptyBucket()
  set({ buckets: { ...state.buckets, [id]: { ...current, ...patch } } })
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

/** 生成完成后刷新会话列表，标题与排序才会更新 */
async function refreshList(): Promise<void> {
  try {
    const conversations = await api.ai.conversations()
    set({ conversations })
  } catch {
    /* 列表刷新失败不影响当前对话 */
  }
}

export const assistantStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },

  snapshot(): AssistantState {
    return state
  },

  /** 首次进入助手页时调用：拉会话列表并接上上次那条 */
  async init(): Promise<void> {
    if (state.initialized) return
    set({ initialized: true, listLoading: true })
    try {
      const conversations = await api.ai.conversations()
      set({ conversations })
      const target = state.activeId ?? conversations[0]?.id ?? null
      if (target) await assistantStore.openConversation(target)
    } catch {
      /* 首次使用没有会话是正常的 */
    } finally {
      set({ listLoading: false })
    }
  },

  async openConversation(id: string): Promise<void> {
    set({ activeId: id })
    const bucket = state.buckets[id] ?? emptyBucket()
    if (!state.buckets[id]) patchBucket(id, bucket)
    if (bucket.loaded || bucket.loading) return
    patchBucket(id, { loading: true })
    try {
      const messages = await api.ai.messages(id)
      patchBucket(id, { messages, loaded: true, loading: false })
    } catch {
      patchBucket(id, { loading: false })
    }
  },

  async newConversation(): Promise<string> {
    const conversation = await api.ai.newConversation()
    set({
      conversations: [conversation, ...state.conversations],
      activeId: conversation.id,
      buckets: { ...state.buckets, [conversation.id]: { ...emptyBucket(), loaded: true } }
    })
    return conversation.id
  },

  async removeConversation(id: string): Promise<void> {
    await api.ai.removeConversation(id)
    const previousActive = state.activeId
    const buckets = { ...state.buckets }
    delete buckets[id]
    const conversations = state.conversations.filter((item) => item.id !== id)
    const activeId = previousActive === id ? (conversations[0]?.id ?? null) : previousActive
    set({ conversations, buckets, activeId })
    if (activeId && activeId !== previousActive) await assistantStore.openConversation(activeId)
  },

  /** 发送一条消息；返回错误文案用于提示（成功返回 null） */
  async send(text: string, report: ParsedReport | null): Promise<string | null> {
    if (state.runConversationId) return '上一条还在回答中，先等它结束或点停止'
    const content = text.trim()
    if (!content && !report) return '说点什么再发送'

    let conversationId = state.activeId
    try {
      if (!conversationId) conversationId = await assistantStore.newConversation()
      const bucket = state.buckets[conversationId] ?? emptyBucket()
      const userMessage: UiMessage = {
        id: `local-${Date.now()}`,
        role: 'user',
        content,
        tools: [],
        attachments: report ? [report.meta] : [],
        createdAt: new Date().toISOString()
      }
      patchBucket(conversationId, {
        loaded: true,
        running: true,
        confirm: null,
        messages: [...bucket.messages, userMessage]
      })

      await api.ai.send({
        conversationId,
        text: content,
        reportText: report?.text,
        reportMeta: report?.meta
      })
      return null
    } catch (err) {
      if (conversationId) patchBucket(conversationId, { running: false })
      return errorText(err, '发送失败')
    }
  },

  async abort(): Promise<void> {
    await api.ai.abort()
  },

  async answerConfirm(callId: string, approved: boolean): Promise<void> {
    if (state.runConversationId) patchBucket(state.runConversationId, { confirm: null })
    await api.ai.confirm(callId, approved)
  },

  /** 外部事件入口：由 App 层常驻订阅后转发进来 */
  handleEvent(event: AiEvent): void {
    switch (event.type) {
      case 'start': {
        const id = event.conversationId
        const bucket = state.buckets[id] ?? emptyBucket()
        // 只补空位，不抢用户当前正在看的会话
        set({ runConversationId: id, activeId: state.activeId ?? id })
        patchBucket(id, {
          loaded: true,
          running: true,
          messages: [
            ...bucket.messages,
            {
              id: event.assistantId,
              role: 'assistant',
              content: '',
              tools: [],
              attachments: [],
              createdAt: new Date().toISOString(),
              streaming: true
            }
          ]
        })
        break
      }
      case 'delta': {
        const id = state.runConversationId
        if (!id) return
        const bucket = state.buckets[id]
        if (!bucket) return
        patchBucket(id, {
          messages: bucket.messages.map((message, index) =>
            index === bucket.messages.length - 1 && message.role === 'assistant'
              ? { ...message, content: message.content + event.text }
              : message
          )
        })
        break
      }
      case 'tool-start': {
        const id = state.runConversationId
        const bucket = id ? state.buckets[id] : null
        if (!id || !bucket) return
        const messages = [...bucket.messages]
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i].role !== 'assistant') continue
          messages[i] = {
            ...messages[i],
            tools: [
              ...messages[i].tools,
              {
                callId: event.callId,
                name: event.name,
                title: event.title,
                args: event.args,
                ok: true,
                summary: '执行中…'
              }
            ]
          }
          break
        }
        patchBucket(id, { messages })
        break
      }
      case 'tool-result': {
        const id = state.runConversationId
        const bucket = id ? state.buckets[id] : null
        if (!id || !bucket) return
        patchBucket(id, {
          confirm: bucket.confirm?.callId === event.callId ? null : bucket.confirm,
          messages: bucket.messages.map((message) =>
            message.role === 'assistant'
              ? {
                  ...message,
                  tools: message.tools.map((tool: AiToolTrace) =>
                    tool.callId === event.callId
                      ? { ...tool, ok: event.ok, summary: event.summary }
                      : tool
                  )
                }
              : message
          )
        })
        break
      }
      case 'confirm-request': {
        const id = state.runConversationId
        if (!id) return
        patchBucket(id, {
          confirm: {
            callId: event.callId,
            name: event.name,
            title: event.title,
            summary: event.summary,
            args: event.args
          }
        })
        break
      }
      case 'done': {
        const id = state.runConversationId
        if (id) {
          const bucket = state.buckets[id]
          if (bucket) {
            patchBucket(id, {
              running: false,
              confirm: null,
              messages: bucket.messages.map((message) =>
                message.id === event.messageId ? { ...message, streaming: false } : message
              )
            })
          }
        }
        set({ runConversationId: null })
        void refreshList()
        break
      }
      case 'aborted': {
        const id = state.runConversationId
        if (id) {
          const bucket = state.buckets[id]
          if (bucket) {
            patchBucket(id, {
              running: false,
              confirm: null,
              messages: bucket.messages.map((message) =>
                message.streaming ? { ...message, streaming: false } : message
              )
            })
          }
        }
        set({ runConversationId: null })
        break
      }
      case 'error': {
        const id = state.runConversationId
        if (id) {
          const bucket = state.buckets[id]
          if (bucket) {
            patchBucket(id, {
              running: false,
              confirm: null,
              messages: bucket.messages.map((message) =>
                message.streaming
                  ? { ...message, streaming: false, error: event.message }
                  : message
              )
            })
          }
        }
        set({ runConversationId: null })
        break
      }
      default:
        break
    }
  }
}

export function useAssistantState(): AssistantState {
  return useSyncExternalStore(assistantStore.subscribe, assistantStore.snapshot, assistantStore.snapshot)
}
