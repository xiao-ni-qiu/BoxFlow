import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, ApiError } from '@renderer/lib/api'
import { Select, Switch, useToast } from '@renderer/components/ui'

function Row({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex items-center gap-4 py-3" style={{ borderTop: '1px solid var(--hair)' }}>
      <div className="min-w-0">
        <p className="text-[12.5px] text-t1">{label}</p>
        {hint ? <p className="mt-0.5 text-[11.5px] text-t3">{hint}</p> : null}
      </div>
      <div className="ml-auto shrink-0">{children}</div>
    </div>
  )
}

/**
 * 商城资料设置。
 *
 * 立创商城这条链路走的是嘉立创 EDA 商城在用的检索接口（国内站口径），
 * 没有官方文档承诺，所以这里把开关、缓存时长都交给用户，并且默认允许随时关掉。
 */
export function SourcesPanel() {
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => api.settings.get() })
  const queryClient = useQueryClient()
  const toast = useToast()

  const patch = useMutation({
    mutationFn: (next: Record<string, unknown>) => api.settings.update(next),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings'] })
      void queryClient.invalidateQueries({ queryKey: ['component-source'] })
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '保存失败', 'error')
  })

  if (!settings) return <p className="py-3 text-[12px] text-t3">加载中…</p>

  const enabled = settings.sourceEnabled !== false

  return (
    <>
      <div style={{ marginTop: -12 }}>
        <Row label="启用商城资料" hint="按型号在立创商城检索商品图与数据手册">
          <Switch checked={enabled} onChange={(next) => patch.mutate({ sourceEnabled: next })} />
        </Row>
        <Row label="打开详情时自动匹配" hint="关掉后只在详情页点「重新检索」才联网">
          <Switch
            checked={settings.sourceAutoLookup !== false}
            disabled={!enabled}
            onChange={(next) => patch.mutate({ sourceAutoLookup: next })}
          />
        </Row>
        <Row label="结果缓存" hint="缓存期内直接读本地，不再请求商城">
          <div className="w-[130px]">
            <Select
              value={String(settings.sourceCacheDays ?? 7)}
              disabled={!enabled}
              onChange={(event) => patch.mutate({ sourceCacheDays: Number(event.target.value) })}
            >
              <option value="1">1 天</option>
              <option value="3">3 天</option>
              <option value="7">7 天</option>
              <option value="14">14 天</option>
              <option value="30">30 天</option>
            </Select>
          </div>
        </Row>
      </div>
      <p className="mt-1 text-[11.5px] leading-relaxed text-t3">
        商品图与数据手册均为立创商城国内站的外链，只在查看时加载，不随数据库同步。库存与价格取国内仓、人民币口径，
        来自嘉立创 EDA 商城在用的检索接口（非官方接口，可能随时调整）；检索不到不影响本地库存数据。
      </p>
    </>
  )
}
