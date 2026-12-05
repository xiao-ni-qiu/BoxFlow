import { useEffect, useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { ClipboardCheck, FileSpreadsheet, Sparkles, Upload } from 'lucide-react'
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
import { Button, Select, useToast } from '@renderer/components/ui'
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

const PASTE_HINT = [
  '型号\t数量\t厂商\t封装\t位号',
  'STM32F103C8T6\t2\tST\tLQFP-48\tU1',
  '10kΩ 1% 0603\t20\tUNI-ROYAL\t0603\tR1 R2'
].join('\n')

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

  /** text：粘贴进来的一段文本；file：上传的 xlsx / csv */
  const [source, setSource] = useState<'text' | 'file'>('text')
  const [text, setText] = useState('')
  const [parsing, setParsing] = useState(false)
  const [parseError, setParseError] = useState<string | null>(null)
  const [preview, setPreview] = useState<BomSheetPreview | null>(null)
  const [mapping, setMapping] = useState<BomMapping | null>(null)
  const [result, setResult] = useState<BomCheckResult | null>(null)
  const [filter, setFilter] = useState<'all' | BomLineState>('all')
  const [advice, setAdvice] = useState<BomRecommendResult | null>(null)
  /** 核验出结果后把粘贴框收起来，别把结果挤到屏幕下面；点「修改内容」再展开 */
  const [editorOpen, setEditorOpen] = useState(true)

  useEffect(() => {
    setAdvice(null)
  }, [result])

  // 粘贴内容防抖解析：停手 350ms 才识别，避免每敲一个字符就跑一次 IPC
  useEffect(() => {
    if (source === 'file') return undefined
    if (!text.trim()) {
      setPreview(null)
      setMapping(null)
      setResult(null)
      setParseError(null)
      setParsing(false)
      return undefined
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      setParsing(true)
      void api.bom
        .parseText(text)
        .then((data) => {
          if (cancelled) return
          setPreview(data)
          setMapping(data.guess)
          setResult(null)
          setParseError(null)
        })
        .catch((err) => {
          if (cancelled) return
          setPreview(null)
          setMapping(null)
          setParseError(err instanceof ApiError ? err.message : '这段内容没法当 BOM 解析')
        })
        .finally(() => {
          if (!cancelled) setParsing(false)
        })
    }, 350)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [text, source])

  const pick = useMutation({
    mutationFn: () => api.bom.pickFile(),
    onSuccess: (data) => {
      if (!data) return
      setSource('file')
      setPreview(data)
      setMapping(data.guess)
      setResult(null)
      setParseError(null)
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '读取失败', 'error')
  })

  const check = useMutation({
    mutationFn: () => {
      if (!preview || !mapping) throw new Error('还没有可核验的内容')
      return preview.filePath
        ? api.bom.check(preview.filePath, mapping)
        : api.bom.checkText(text, mapping)
    },
    onSuccess: (data) => {
      setResult(data)
      setEditorOpen(false)
      // 落在第一个有内容的分类上，别让用户看到一张空表
      const firstNonZero =
        data.shortCount > 0 ? 'short' : data.missingCount > 0 ? 'missing' : data.ambiguousCount > 0 ? 'ambiguous' : 'all'
      setFilter(firstNonZero)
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

  const clearAll = (): void => {
    setText('')
    setSource('text')
    setPreview(null)
    setMapping(null)
    setResult(null)
    setParseError(null)
    setEditorOpen(true)
  }

  const empty = !text.trim() && !preview

  return (
    <div className="h-full overflow-auto">
      <PageHeader
        title="BOM 核验"
        meta="把料表粘进来，或者上传一份表格，逐行跟库存对一遍"
        action={
          <Button onClick={() => pick.mutate()} disabled={pick.isPending}>
            <Upload size={13.5} strokeWidth={1.6} />
            {pick.isPending ? '读取中…' : '上传表格'}
          </Button>
        }
      />

      <div className="px-7 pb-10 pt-5">
        {editorOpen || !result ? (
          <>
            {source === 'file' && preview ? (
          <section className="mb-3 flex items-center gap-2 rounded-card border border-hair px-4 py-3">
            <FileSpreadsheet size={14} strokeWidth={1.6} className="shrink-0 text-t2" />
            <span className="text-[12.5px] font-medium text-t1">{preview.fileName}</span>
            <span className="text-[11.5px] text-t3">{formatNumber(preview.totalRows)} 行</span>
            <span className="text-[11.5px] text-t3">· 来自上传文件</span>
            <button
              type="button"
              onClick={clearAll}
              className="ml-auto rounded-ctl px-2 py-1 text-[11.5px] text-t3 transition-colors duration-fast hover:bg-sunken hover:text-t1"
            >
              改用粘贴
            </button>
          </section>
        ) : null}

        <section className="rounded-card border border-hair px-4 py-3.5">
          <div className="flex flex-wrap items-baseline gap-2">
            <p className="text-[13px] font-medium text-t1">粘贴 BOM</p>
            <span className="text-[11.5px] text-t3">
              从 Excel / WPS / 网页里选中复制，直接粘进来；制表符、逗号、空格对齐都能认
            </span>
          </div>

          <textarea
            value={text}
            onChange={(event) => {
              setSource('text')
              setText(event.target.value)
            }}
            rows={7}
            spellCheck={false}
            placeholder={`第一行写列名，下面写数据，例如：\n${PASTE_HINT}`}
            className="mono mt-2.5 w-full resize-y rounded-ctl border px-3 py-2.5 text-[12px] leading-relaxed text-t1 outline-none transition-colors focus:border-accent"
            style={{ borderColor: 'var(--hair)', background: 'var(--bg-sunken)' }}
          />

          <div className="mt-2 flex flex-wrap items-center gap-2">
            {parseError ? (
              <span className="text-[11.5px]" style={{ color: 'var(--danger)' }}>
                {parseError}
              </span>
            ) : parsing ? (
              <span className="text-[11.5px] text-t3">正在识别…</span>
            ) : preview ? (
              <span className="text-[11.5px] text-t3">
                识别到 {formatNumber(preview.totalRows)} 行 · {preview.headers.length} 列
              </span>
            ) : (
              <span className="text-[11.5px] text-t3">还没粘内容</span>
            )}

            <div className="ml-auto flex items-center gap-2">
              <Button onClick={clearAll} disabled={empty}>
                清空
              </Button>
              <Button
                variant="primary"
                onClick={() => check.mutate()}
                disabled={check.isPending || !preview || !mapping?.partNumber}
              >
                <ClipboardCheck size={14} strokeWidth={1.6} />
                {check.isPending ? '核验中…' : '开始核验'}
              </Button>
            </div>
          </div>
        </section>

        {empty ? (
          <p className="mt-5 text-center text-[12px] text-t3">
            也可以点右上角「上传表格」选一份 .xlsx / .xlsm / .csv，两种方式结果一样
          </p>
        ) : null}

        {preview && mapping ? (
          <section className="mt-3 rounded-card border border-hair px-4 py-3.5">
            <div className="flex flex-wrap items-baseline gap-2">
              <p className="text-[12.5px] font-medium text-t1">列对应关系</p>
              <span className="text-[11.5px] text-t3">
                自动识别的结果，认错了直接改，改完重新点「开始核验」
              </span>
            </div>

            <div className="mt-3 grid grid-cols-5 gap-2.5">
              <MapField
                label="型号（必填）"
                value={mapping.partNumber}
                headers={preview.headers}
                onChange={(next) => patchMapping('partNumber', next)}
              />
              <MapField
                label="数量"
                value={mapping.quantity}
                headers={preview.headers}
                onChange={(next) => patchMapping('quantity', next)}
              />
              <MapField
                label="厂商"
                value={mapping.manufacturer}
                headers={preview.headers}
                onChange={(next) => patchMapping('manufacturer', next)}
              />
              <MapField
                label="封装"
                value={mapping.package}
                headers={preview.headers}
                onChange={(next) => patchMapping('package', next)}
              />
              <MapField
                label="位号"
                value={mapping.reference}
                headers={preview.headers}
                onChange={(next) => patchMapping('reference', next)}
              />
            </div>

            {!mapping.partNumber ? (
              <p className="mt-2 text-[11.5px]" style={{ color: 'var(--warn)' }}>
                还没认出型号列，手动选一个再核验
              </p>
            ) : null}

            <div className="mt-3 overflow-hidden rounded-ctl border" style={{ borderColor: 'var(--hair)' }}>
              <table className="w-full table-fixed border-collapse">
                <thead>
                  <tr>
                    {preview.headers.map((header) => (
                      <th
                        key={header}
                        className="truncate px-2 py-1.5 text-left text-[11px] font-normal text-t3"
                        style={{ background: 'var(--bg-app)' }}
                      >
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((row) => (
                    <tr key={row.row}>
                      {preview.headers.map((header, index) => (
                        <td
                          key={header}
                          className="truncate px-2 py-1.5 text-[11.5px] text-t2"
                          style={{ borderTop: '1px solid var(--hair)' }}
                          title={row.cells[index] ?? ''}
                        >
                          {row.cells[index] || '—'}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.totalRows > preview.rows.length ? (
              <p className="mt-1.5 text-[11px] text-t3">
                上面只显示前 {preview.rows.length} 行，核验会覆盖全部 {formatNumber(preview.totalRows)} 行
              </p>
            ) : null}
          </section>
            ) : null}
          </>
        ) : (
          <section className="flex flex-wrap items-center gap-2 rounded-card border border-hair px-4 py-2.5">
            <FileSpreadsheet size={13.5} strokeWidth={1.6} className="shrink-0 text-t2" />
            <span className="text-[12.5px] font-medium text-t1">
              {preview?.filePath ? preview.fileName : '粘贴的 BOM'}
            </span>
            <span className="text-[11.5px] text-t3">
              {formatNumber(preview?.totalRows ?? 0)} 行 · {preview?.headers.length ?? 0} 列
            </span>
            {mapping?.partNumber ? (
              <span className="text-[11.5px] text-t3">型号列「{mapping.partNumber}」</span>
            ) : null}
            <div className="ml-auto flex items-center gap-2">
              <Button onClick={() => setEditorOpen(true)}>修改内容</Button>
              <Button
                variant="primary"
                onClick={() => check.mutate()}
                disabled={check.isPending || !preview || !mapping?.partNumber}
              >
                <ClipboardCheck size={14} strokeWidth={1.6} />
                {check.isPending ? '核验中…' : '重新核验'}
              </Button>
            </div>
          </section>
        )}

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
                  <p
                    className="num mt-1 text-[22px] font-medium leading-none"
                    style={{ color: item.value === 0 ? 'var(--text-3)' : item.tone }}
                  >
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
                <p className="py-10 text-center text-[12px] text-t3">
                  这一类没有条目，点上面的「全部」看完整结果
                </p>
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
      </div>
    </div>
  )
}
