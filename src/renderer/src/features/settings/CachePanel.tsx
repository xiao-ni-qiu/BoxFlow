import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Eraser } from 'lucide-react'
import type { CacheKey } from '@shared/cache'
import { api, ApiError } from '@renderer/lib/api'
import { formatBytes, formatNumber } from '@renderer/lib/format'
import { Button, useToast } from '@renderer/components/ui'

export function CachePanel() {
  const { data, isLoading } = useQuery({
    queryKey: ['cache-overview'],
    queryFn: () => api.cache.overview()
  })
  const [picked, setPicked] = useState<CacheKey[]>([])
  const toast = useToast()
  const queryClient = useQueryClient()

  const clear = useMutation({
    mutationFn: (keys: CacheKey[]) => api.cache.clear(keys),
    onSuccess: (result) => {
      setPicked([])
      queryClient.setQueryData(['cache-overview'], result.overview)
      void queryClient.invalidateQueries({ queryKey: ['component-source'] })
      toast.push(
        result.freedBytes > 0
          ? `已清理，释放 ${formatBytes(result.freedBytes)}`
          : '已清理选中项'
      )
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '清理失败', 'error')
  })

  const toggle = (key: CacheKey): void => {
    setPicked((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
  }

  if (isLoading || !data) {
    return <p className="py-3 text-[12px] text-t3">正在统计占用…</p>
  }

  return (
    <div>
      <div className="flex items-baseline gap-2 pb-2">
        <span className="num text-[20px] font-medium leading-none text-t1">
          {formatBytes(data.totalBytes)}
        </span>
        <span className="text-[11.5px] text-t3">可清理，不影响物料与流水</span>
        <Button
          className="ml-auto"
          onClick={() => clear.mutate(picked)}
          disabled={!picked.length || clear.isPending}
        >
          <Eraser size={13} strokeWidth={1.6} />
          {clear.isPending ? '清理中…' : '清理选中'}
        </Button>
      </div>

      {data.items.map((item) => {
        const active = picked.includes(item.key)
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => toggle(item.key)}
            className="flex w-full items-center gap-3 py-2.5 text-left transition-colors duration-fast hover:bg-sunken"
            style={{ borderTop: '1px solid var(--hair)' }}
          >
            <span
              className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border"
              style={{
                borderColor: active ? 'var(--accent)' : 'var(--hair-strong)',
                background: active ? 'var(--accent)' : 'transparent'
              }}
            >
              {active ? (
                <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true">
                  <path
                    d="M1.5 5.2 4 7.6 8.6 2.4"
                    fill="none"
                    stroke="#fff"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              ) : null}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[12.5px] text-t1">{item.label}</span>
              <span className="mt-0.5 block text-[11.5px] text-t3">{item.description}</span>
            </span>
            <span className="shrink-0 text-right">
              <span className="num block text-[12.5px] text-t2">{formatBytes(item.bytes)}</span>
              <span className="block text-[11px] text-t3">
                {formatNumber(item.count)} {item.countLabel}
              </span>
            </span>
          </button>
        )
      })}

      <p className="pt-2.5 text-[11.5px] text-t3">
        清理后：商城资料下次打开详情会重新检索，数据手册需要时重新下载，AI 历史对话不可恢复。
      </p>
    </div>
  )
}
