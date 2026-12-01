import { useCallback, useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RotateCcw } from 'lucide-react'
import {
  SHORTCUT_DEFS,
  canonicalCombo,
  comboFromEvent,
  resolveShortcut,
  type ShortcutAction,
  type ShortcutGroup
} from '@shared/shortcuts'
import { api, ApiError } from '@renderer/lib/api'
import { Button, useToast } from '@renderer/components/ui'

const GROUP_ORDER: ShortcutGroup[] = ['全局', '页面跳转', '物料', 'AI 助手']

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)

function display(combo: string | null): string {
  if (!combo) return '未绑定'
  if (!isMac) return combo.replace(/\+/g, ' ')
  return combo
    .replace(/^Ctrl/, '⌘')
    .replace(/\+Alt/g, ' ⌥')
    .replace(/\+Shift/g, ' ⇧')
    .replace(/\+/g, ' ')
}

export function ShortcutsPanel() {
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => api.settings.get() })
  const queryClient = useQueryClient()
  const toast = useToast()
  const [capturing, setCapturing] = useState<ShortcutAction | null>(null)

  const map = useMemo(() => settings?.shortcuts ?? {}, [settings?.shortcuts])

  const save = useMutation({
    mutationFn: (next: Record<string, string>) => api.settings.update({ shortcuts: next }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '快捷键保存失败', 'error')
  })

  /** 写入一项；空字符串代表主动禁用 */
  const apply = useCallback(
    (action: ShortcutAction, combo: string) => {
      save.mutate({ ...map, [action]: combo })
    },
    [map, save]
  )

  const resetOne = (action: ShortcutAction): void => {
    const next = { ...map }
    delete next[action]
    save.mutate(next)
  }

  // 录制：按下任意组合键即生效，Esc 取消，退格删除绑定
  useEffect(() => {
    if (!capturing) return undefined
    const onKey = (event: KeyboardEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') {
        setCapturing(null)
        return
      }
      if (event.key === 'Backspace' || event.key === 'Delete') {
        apply(capturing, '')
        setCapturing(null)
        return
      }
      const combo = comboFromEvent(event)
      if (!combo) return
      // 冲突检查：同一个键位不能绑两个动作，否则触发顺序不确定
      const conflict = SHORTCUT_DEFS.find(
        (def) => def.action !== capturing && resolveShortcut(map, def.action) === combo
      )
      if (conflict) {
        toast.push(`${display(combo)} 已被「${conflict.label}」占用`, 'error')
        return
      }
      const canonical = canonicalCombo(combo)
      const def = SHORTCUT_DEFS.find((item) => item.action === capturing)
      // 与默认值相同就不落库，保持配置表干净
      if (def && def.default === canonical) {
        const next = { ...map }
        delete next[capturing]
        save.mutate(next)
      } else {
        apply(capturing, canonical)
      }
      setCapturing(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [apply, capturing, map, save, toast])

  const customCount = Object.keys(map).length

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 pb-2">
        <p className="text-[11.5px] text-t3">
          点击键位后按下新的组合键即可修改；退格清空可取消绑定，Esc 放弃。
        </p>
        <div className="ml-auto flex items-center gap-2">
          <span className="text-[11.5px] text-t3">
            {customCount ? `已自定义 ${customCount} 项` : '当前全部为默认键位'}
          </span>
          <Button
            disabled={!customCount || save.isPending}
            onClick={() => save.mutate({})}
            title="恢复到出厂键位"
          >
            <RotateCcw size={12.5} strokeWidth={1.7} />
            恢复默认
          </Button>
        </div>
      </div>

      {GROUP_ORDER.map((group) => {
        const defs = SHORTCUT_DEFS.filter((item) => item.group === group)
        if (!defs.length) return null
        return (
          <div key={group} className="mt-3 first:mt-0">
            <p className="mb-1 text-[11px] uppercase tracking-wide text-t3">{group}</p>
            <div className="grid gap-px overflow-hidden rounded-ctl" style={{ background: 'var(--hair)' }}>
              {defs.map((def) => {
                const combo = resolveShortcut(map, def.action)
                const isDefault = map[def.action] === undefined
                const active = capturing === def.action
                return (
                  <div
                    key={def.action}
                    className="flex items-center gap-3 px-2.5 py-2"
                    style={{ background: 'var(--bg-panel)' }}
                  >
                    <div className="min-w-0">
                      <p className="text-[12.5px] text-t1">{def.label}</p>
                      {def.hint ? (
                        <p className="mt-0.5 truncate text-[11px] text-t3">{def.hint}</p>
                      ) : null}
                    </div>
                    <div className="ml-auto flex shrink-0 items-center gap-1.5">
                      {!isDefault ? (
                        <button
                          type="button"
                          onClick={() => resetOne(def.action)}
                          className="rounded-ctl px-1.5 py-1 text-[11px] text-t3 transition-colors duration-fast hover:bg-sunken hover:text-t2"
                          title="恢复该项默认键位"
                        >
                          重置
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => setCapturing(active ? null : def.action)}
                        className="mono min-w-[104px] rounded-ctl border px-2.5 py-1 text-[11.5px] transition-colors duration-fast"
                        style={{
                          borderColor: active ? 'var(--accent)' : 'var(--hair-strong)',
                          background: active ? 'var(--accent-soft)' : 'var(--bg-sunken)',
                          color: active ? 'var(--accent)' : combo ? 'var(--text-1)' : 'var(--text-3)'
                        }}
                      >
                        {active ? '按下组合键…' : display(combo)}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}
