import { useEffect, useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { ClipboardCheck, FileSpreadsheet, Sparkles } from 'lucide-react'
import type {
  BomCheckResult,
  BomLine,
  BomLineState,
  BomMapping,
  BomRecommendResult,
  BomSheetPreview
} from '@shared/bom'
import { api, ApiError } from '@renderer/lib/api'
import { formatNumber, formatPrice } from '@renderer/lib/format'
import { Button, EmptyState, Select, useToast } from '@renderer/components/ui'
import { PageHeader } from '@renderer/features/overview/OverviewPage'

const STATE_META: Record<BomLineState, { label: string; tone: string }> = {
  ok: { label: '齐套', tone: 'var(--ok)' },
  short: { label: '缺料', tone: 'var(--warn)' },
  missing: { label: '无此料', tone: 'var(--danger)' },
  ambiguous: { label: '待确认', tone: 'var(--accent)' }
}

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'short', label: '缺料' },
  { key: 'missing', label: '缺型号' },
  { key: 'ambiguous', label: '待确认' }
] as const

function StateTag({ state }: { state: BomLineState }) {
  const meta = STATE_META[state]
  return (
    <span
      className="inline-flex h-[19px] items-center rounded-[4px] px-1.5 text-[11px]"
      style={{ color: meta.tone, background: 'var(--bg-sunken)' }}
    >
      {meta.label}
    </span>
  )
}

function MapField({
  label,
  value,
  headers,
  onChange
}: {
  label: string
  value: string
  headers: string[]
  onChange: (next: string) => void
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[11.5px] text-t2">{label}</span>
      <Select value={value} onChange={(e) => onChange(e.target.value)} placeholder="未使用">
        <option value="">未使用</option>
        {headers.map((header) => (
          <option key={header} value={header}>
            {header}
          </option>
        ))}
      </Select>
    </label>
  )
}

export function BomPage() {
  const toast = useToast()
  const [preview, setPreview] = useState<BomSheetPreview | null>(null)
  const [mapping, setMapping] = useState<BomMapping | null>(null)
  const [result, setResult] = useState<BomCheckResult | null>(null)
  const [filter, setFilter] = useState<'all' | BomLineState>('all')
  const [advice, setAdvice] = useState<BomRecommendResult | null>(null)

  useEffect(() => {
    setAdvice(null)
  }, [result])

  const pick = useMutation({
    mutationFn: () => api.bom.pickFile(),
    onSuccess: (data) => {
      if (!data) return
      setPreview(data)
      setMapping(data.guess)
      setResult(null)
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '读取失败', 'error')
  })

  const check = useMutation({
    mutationFn: () => api.bom.check(preview!.filePath, mapping!),
    onSuccess: (data) => {
      setResult(data)
      setFilter(data.shortCount + data.missingCount > 0 ? 'short' : 'all')
      if (data.missingCount || data.shortCount) {
        toast.push(`核验完成：缺料 ${data.shortCount} 项、缺型号 ${data.missingCount} 项`)
      } else {
        toast.push('核验完成，全部齐套')
      }
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '核验失败', 'error')
  })

  const recommend = useMutation({
    mutationFn: () => {
      const lines = (result?.lines ?? [])
        .filter((line) => line.state !== 'ok')
        .map((line) => ({
          partNumber: line.partNumber,
          manufacturer: line.manufacturer,
          package: line.package,
          required: line.required,
          shortage: line.shortage
        }))
      return api.bom.recommend(lines)
    },
    onSuccess: (data) => {
      setAdvice(data)
      if (!data.usedAi && data.note) toast.push(data.note, 'error')
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '获取建议失败', 'error')
  })

  const visible: BomLine[] = useMemo(() => {
    if (!result) return []
    if (filter === 'all') return result.lines
    return result.lines.filter((line) => line.state === filter)
  }, [result, filter])

  const needAdvice = (result?.shortCount ?? 0) + (result?.missingCount ?? 0) > 0

  const patchMapping = (key: keyof BomMapping, value: string): void => {
    setMapping((prev) => ({
      partNumber: '',
      quantity: '',
      manufacturer: '',
      package: '',
      reference: '',
      ...(prev ?? {}),
      [key]: value
    }))
  }

  return (
    <div className="h-full overflow-auto">
      <PageHeader
        title="BOM 核验"
        meta="选一份 BOM，按型号跟本地库存对一遍，缺什么一目了然"
        action={
          <Button variant="primary" onClick={() => pick.mutate()} disabled={pick.isPending}>
            <FileSpreadsheet size={14} strokeWidth={1.6} />
            {pick.isPending ? '读取中…' : preview ? '换一份 BOM' : '选择 BOM 文件'}
          </Button>
        }
      />

      <div className="px-7 pb-10 pt-5">
        {!preview ? (
          <EmptyState
            title="还没有选择 BOM"
            description="支持 .xlsx / .xlsm / .csv。型号、数量两列会自动识别，认错了可以在下一步手动指定；同一个型号出现多行会合并用量。"
            action={
              <Button variant="primary" onClick={() => pick.mutate()} disabled={pick.isPending}>
                选择 BOM 文件
              </Button>
            }
          />
        ) : (
          <>
            <section className="rounded-card border border-hair px-4 py-3.5">
              <div className="flex items-baseline gap-2">
                <span className="text-[13px] font-medium text-t1">{preview.fileName}</span>
                <span className="text-[11.5px] text-t3">{formatNumber(preview.totalRows)} 行</span>
                <span className="ml-auto text-[11.5px] text-t3">
                  下面选一下每列对应什么，识别错了直接改
                </span>
              </div>

              <div className="mt-3 grid grid-cols-5 gap-2.5">
                <MapField
                  label="型号（必填）"
                  value={mapping?.partNumber ?? ''}
                  headers={preview.headers}
                  onChange={(next) => patchMapping('partNumber', next)}
                />
                <MapField
                  label="数量"
                  value={mapping?.quantity ?? ''}
                  headers={preview.headers}
                  onChange={(next) => patchMapping('quantity', next)}
                />
                <MapField
                  label="厂商"
                  value={mapping?.manufacturer ?? ''}
                  headers={preview.headers}
                  onChange={(next) => patchMapping('manufacturer', next)}
                />
                <MapField
                  label="封装"
                  value={mapping?.package ?? ''}
                  headers={preview.headers}
                  onChange={(next) => patchMapping('package', next)}
                />
                <MapField
                  label="位号"
                  value={mapping?.reference ?? ''}
                  headers={preview.headers}
                  onChange={(next) => patchMapping('reference', next)}
                />
              </div>

              <div className="mt-3 flex items-center gap-2">
                <Button
                  variant="primary"
                  onClick={() => check.mutate()}
                  disabled={check.isPending || !mapping?.partNumber}
                >
                  <ClipboardCheck size={14} strokeWidth={1.6} />
                  {check.isPending ? '核验中…' : '开始核验'}
                </Button>
                {!mapping?.partNumber ? (
                  <span className="text-[11.5px] text-warn">至少指定型号列</span>
                ) : null}
              </div>
            </section>

            {result ? (
              <>
                <div className="mt-3 grid grid-cols-4 gap-2.5">
                  {[
                    { label: 'BOM 条目', value: result.total, tone: 'var(--text-1)' },
                    { label: '齐套', value: result.okCount, tone: 'var(--ok)' },
                    { label: '缺料', value: result.shortCount, tone: 'var(--warn)' },
                    { label: '缺型号 / 待确认', value: result.missingCount + result.ambiguousCount, tone: 'var(--danger)' }
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="rounded-card px-4 py-3"
                      style={{ background: 'var(--bg-sunken)' }}
                    >
                      <p className="text-[11.5px] text-t2">{item.label}</p>
                      <p className="num mt-1 text-[22px] font-medium leading-none" style={{ color: item.tone }}>
                        {formatNumber(item.value)}
                      </p>
                    </div>
                  ))}
                </div>

                <div className="mt-3 flex items-center gap-1">
                  {FILTERS.map((item) => {
                    const active = filter === item.key
                    const count =
                      item.key === 'all'
                        ? result.total
                        : item.key === 'short'
                          ? result.shortCount
                          : item.key === 'missing'
                            ? result.missingCount
                            : result.ambiguousCount
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => setFilter(item.key)}
                        className="rounded-ctl px-2.5 py-1 text-[12px] transition-colors duration-fast"
                        style={
                          active
                            ? { background: 'var(--accent-soft)', color: 'var(--accent)' }
                            : { color: 'var(--text-2)' }
                        }
                      >
                        {item.label}
                        <span className="ml-1 text-[11px] text-t3">{count}</span>
                      </button>
                    )
                  })}

                  {needAdvice ? (
                    <Button
                      className="ml-auto"
                      onClick={() => recommend.mutate()}
                      disabled={recommend.isPending}
                    >
                      <Sparkles size={13} strokeWidth={1.6} />
                      {recommend.isPending ? '正在分析…' : 'AI 替代建议'}
                    </Button>
                  ) : null}
                </div>

                <div className="mt-2 overflow-hidden rounded-card border border-hair">
                  <table className="w-full table-fixed border-collapse">
                    <thead>
                      <tr>
                        {['状态', '型号', '厂商', '封装', '位号', '需求', '库存', '缺口', '位置'].map((label, index) => (
                          <th
                            key={label}
                            className="whitespace-nowrap px-2 py-2 text-left text-[11px] font-normal text-t3"
                            style={{
                              width: [64, 210, 110, 100, 140, 64, 64, 64, 96][index],
                              background: 'var(--bg-app)',
                              borderBottom: '1px solid var(--hair)'
                            }}
                          >
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((line) => (
                        <tr key={`${line.row}-${line.partNumber}`} className="row-hover">
                          <td className="px-2 py-2" style={{ borderTop: '1px solid var(--hair)' }}>
                            <StateTag state={line.state} />
                          </td>
                          <td className="truncate px-2 py-2 text-[12px] text-t1" style={{ borderTop: '1px solid var(--hair)' }}>
                            <span className="mono">{line.partNumber}</span>
                          </td>
                          <td className="truncate px-2 py-2 text-[12px] text-t2" style={{ borderTop: '1px solid var(--hair)' }}>
                            {line.manufacturer || '—'}
                          </td>
                          <td className="truncate px-2 py-2 text-[12px] text-t2" style={{ borderTop: '1px solid var(--hair)' }}>
                            {line.package || '—'}
                          </td>
                          <td className="truncate px-2 py-2 text-[11.5px] text-t3" style={{ borderTop: '1px solid var(--hair)' }}>
                            {line.reference || '—'}
                          </td>
                          <td className="num px-2 py-2 text-[12px] text-t1" style={{ borderTop: '1px solid var(--hair)' }}>
                            {formatNumber(line.required)}
                          </td>
                          <td className="num px-2 py-2 text-[12px] text-t2" style={{ borderTop: '1px solid var(--hair)' }}>
                            {formatNumber(line.available)}
                          </td>
                          <td
                            className="num px-2 py-2 text-[12px]"
                            style={{
                              borderTop: '1px solid var(--hair)',
                              color: line.shortage > 0 ? 'var(--warn)' : 'var(--text-3)'
                            }}
                          >
                            {line.shortage > 0 ? formatNumber(line.shortage) : '—'}
                          </td>
                          <td className="truncate px-2 py-2 text-[11.5px] text-t3" style={{ borderTop: '1px solid var(--hair)' }}>
                            {line.locationCode || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {visible.length === 0 ? (
                    <p className="py-10 text-center text-[12px] text-t3">这一类没有条目</p>
                  ) : null}
                </div>

                {advice ? (
                  <section className="mt-4 rounded-card border border-hair px-4 py-3.5">
                    <div className="flex items-baseline gap-2">
                      <h2 className="text-[13px] font-medium text-t1">替代方案</h2>
                      <span className="text-[11.5px] text-t3">
                        {advice.usedAi ? '由 AI 结合本地库存给出' : '本地库存候选'}
                      </span>
                    </div>
                    {advice.note ? (
                      <p className="mt-2 rounded-ctl px-2.5 py-2 text-[11.5px] text-t2" style={{ background: 'var(--warn-soft)' }}>
                        {advice.note}
                      </p>
                    ) : null}
                    <div className="mt-2">
                      {advice.items.map((item) => (
                        <div
                          key={item.partNumber}
                          className="py-3"
                          style={{ borderTop: '1px solid var(--hair)' }}
                        >
                          <p className="mono text-[12.5px] text-t1">{item.partNumber}</p>
                          <p className="mt-1 text-[12px] text-t2">{item.suggestion}</p>
                          {item.alternatives.length ? (
                            <div className="mt-2 flex flex-col gap-1">
                              {item.alternatives.map((alt) => (
                                <div key={alt.name} className="flex items-start gap-2 text-[11.5px]">
                                  <span
                                    className="mt-[5px] inline-block h-1 w-1 shrink-0 rounded-full"
                                    style={{
                                      background:
                                        alt.kind === 'inventory' ? 'var(--ok)' : 'var(--text-3)'
                                    }}
                                  />
                                  <span className="mono shrink-0 text-t1">{alt.name}</span>
                                  {alt.stock !== null ? (
                                    <span className="num shrink-0 text-t3">库存 {formatNumber(alt.stock)}</span>
                                  ) : null}
                                  {alt.price !== null && alt.price !== undefined ? (
                                    <span className="num shrink-0 text-t3">¥{formatPrice(alt.price)}</span>
                                  ) : null}
                                  <span className="min-w-0 text-t2">{alt.note}</span>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </section>
                ) : null}
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
