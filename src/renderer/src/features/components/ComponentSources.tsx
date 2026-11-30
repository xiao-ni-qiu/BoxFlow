import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, ExternalLink, ImageIcon, RefreshCw } from 'lucide-react'
import type { Component } from '@shared/types'
import { SOURCE_LABELS, SOURCE_SEARCH_URLS, type SourceCandidate } from '@shared/sources'
import { api, ApiError } from '@renderer/lib/api'
import { formatNumber, formatPrice } from '@renderer/lib/format'
import { Button, IconButton, Input, useToast } from '@renderer/components/ui'
import { ComponentImage, ImageLightbox } from './ComponentImage'

function priceText(price: number | null): string | null {
  if (price === null || !Number.isFinite(price)) return null
  // 单价常见到小数点后四位（0.0048），少于两位就按四位显示
  return price < 0.1 ? `¥ ${price.toFixed(4)}` : `¥ ${formatPrice(price)}`
}

function CandidateRow({
  candidate,
  onPick
}: {
  candidate: SourceCandidate
  onPick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors duration-fast hover:bg-sunken"
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] text-t1">{candidate.model || candidate.productCode}</span>
        <span className="block truncate text-[11px] text-t3">
          {[candidate.brand, candidate.spec].filter(Boolean).join(' · ') || '—'}
        </span>
      </span>
      <span className="mono shrink-0 text-[11px] text-t3">{candidate.productCode}</span>
    </button>
  )
}

/**
 * 详情页的「商城资料」区块。
 *
 * 打开详情时先在本地缓存里取（快、无网络），缓存缺失或过期才去立创商城检索。
 * 检索失败只是把这块降级成一句提示 + 跳转按钮，不影响详情页其它内容。
 */
export function ComponentSources({
  component,
  enabled,
  autoLookup
}: {
  component: Component
  enabled: boolean
  autoLookup: boolean
}) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [preview, setPreview] = useState(false)
  const [manualCode, setManualCode] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<SourceCandidate[]>([])
  const [missed, setMissed] = useState(false)
  const autoTried = useRef<string | null>(null)

  const { data: cached } = useQuery({
    queryKey: ['component-source', component.id],
    queryFn: () => api.sources.get(component.id),
    enabled
  })

  const lookup = useMutation({
    mutationFn: (force: boolean) => api.sources.lookup(component.id, force),
    onSuccess: (result) => {
      // 只有「找到相近但不确定」时才把候选摆出来，命中时不必打扰
      setCandidates(result.state === 'ambiguous' ? result.candidates : [])
      setMissed(result.state === 'miss')
      setMessage(result.message ?? null)
      void queryClient.invalidateQueries({ queryKey: ['component-source', component.id] })
    },
    onError: (err) => {
      setMessage(err instanceof ApiError ? err.message : '检索失败')
    }
  })

  const choose = useMutation({
    mutationFn: (code: string) => api.sources.choose(component.id, code),
    onSuccess: (result) => {
      setMessage(result.message ?? null)
      setMissed(false)
      setCandidates([])
      setManualCode('')
      toast.push('已关联商城商品')
      void queryClient.invalidateQueries({ queryKey: ['component-source', component.id] })
    },
    onError: (err) => setMessage(err instanceof ApiError ? err.message : '关联失败')
  })

  const download = useMutation({
    mutationFn: () => api.sources.download(component.id),
    onSuccess: (result) => {
      toast.push(result.reused ? '本地已有这份手册' : `已下载 ${result.fileName}`)
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '下载失败', 'error')
  })

  // 缓存缺失或已过期才自动检索；同一个物料在同一次打开里只触发一次
  useEffect(() => {
    if (!enabled || !autoLookup) return
    if (cached === undefined) return
    const shouldLookup = cached === null || cached.stale
    if (!shouldLookup) return
    if (autoTried.current === component.id) return
    autoTried.current = component.id
    lookup.mutate(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [component.id, cached, enabled, autoLookup])

  const source = cached ?? null
  const busy = lookup.isPending

  const openExternal = async (target: 'product' | 'datasheet'): Promise<void> => {
    try {
      await api.sources.open(component.id, target)
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : '打开失败', 'error')
    }
  }

  const searchOnMall = async (): Promise<void> => {
    const base = SOURCE_SEARCH_URLS.lcsc
    try {
      await api.sources.openUrl(`${base}${encodeURIComponent(component.partNumber)}`)
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : '打开失败', 'error')
    }
  }

  if (!enabled) {
    return (
      <div className="mt-5">
        <p className="mb-1 text-[12px] font-medium text-t2">商城资料</p>
        <p className="py-3 text-[12px] text-t3">已在设置里关闭，开启后可按型号自动匹配立创商城的图片与数据手册。</p>
      </div>
    )
  }

  return (
    <div className="mt-5">
      <div className="mb-1 flex items-center gap-2">
        <p className="text-[12px] font-medium text-t2">商城资料</p>
        <span className="text-[11px] text-t3">{SOURCE_LABELS.lcsc}</span>
        <IconButton
          label="重新检索"
          className="ml-auto"
          disabled={busy}
          onClick={() => lookup.mutate(true)}
        >
          <RefreshCw size={13} strokeWidth={1.7} className={busy ? 'animate-spin' : ''} />
        </IconButton>
      </div>

      {busy && !source ? (
        <p className="py-3 text-[12px] text-t3">正在立创商城检索…</p>
      ) : null}

      {source ? (
        <div className="rounded-card border border-hair p-3">
          <div className="flex gap-3">
            {source.imageUrl ? (
              <ComponentImage
                url={source.imageUrl}
                alt={source.model}
                className="h-16 w-16"
                onOpen={() => setPreview(true)}
              />
            ) : (
              <div
                className="flex h-16 w-16 shrink-0 items-center justify-center rounded-ctl text-t3"
                style={{ background: 'var(--bg-sunken)' }}
              >
                <ImageIcon size={18} strokeWidth={1.5} />
              </div>
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12.5px] text-t1">
                {[source.brand, source.model].filter(Boolean).join(' · ') || source.productCode}
              </p>
              <p className="mono mt-0.5 truncate text-[11.5px] text-t3">
                {source.productCode}
                {source.spec ? ` · ${source.spec}` : ''}
              </p>
              <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[11.5px] text-t2">
                {source.stock !== null ? <span>库存 {formatNumber(source.stock)}</span> : null}
                {priceText(source.price) ? <span>起订价 {priceText(source.price)}</span> : null}
                {source.moq !== null && source.moq > 1 ? <span>MOQ {source.moq}</span> : null}
              </p>
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <Button
              className="h-7 px-2.5 text-[12px]"
              disabled={!source.datasheetPdfUrl && !source.datasheetUrl}
              onClick={() => void openExternal('datasheet')}
            >
              数据手册
            </Button>
            <Button
              className="h-7 px-2.5 text-[12px]"
              disabled={download.isPending || !source.datasheetPdfUrl}
              title={source.datasheetPdfUrl ? '下载 PDF 并存为附件' : '该商品没有可直接下载的 PDF'}
              onClick={() => download.mutate()}
            >
              <Download size={12} strokeWidth={1.7} />
              {download.isPending ? '下载中…' : '下载'}
            </Button>
            <Button
              className="h-7 px-2.5 text-[12px]"
              onClick={() => void openExternal('product')}
            >
              <ExternalLink size={12} strokeWidth={1.7} />
              商品页
            </Button>
          </div>

          <p className="mt-2 text-[11px] text-t3">
            {source.stale ? '缓存已过期，建议刷新' : '数据来自立创商城'} · 匹配度{' '}
            {source.matchScore}% · {source.matchedBy === 'manual' ? '手动指定' : '自动匹配'}
          </p>
        </div>
      ) : null}

      {!source && !busy ? (
        <div className="rounded-card border border-hair px-3 py-3">
          <p className="text-[12px] text-t2">
            {message ?? (missed ? `立创商城没有匹配到「${component.partNumber}」` : '暂无商城资料')}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Button className="h-7 px-2.5 text-[12px]" onClick={() => lookup.mutate(true)}>
              重新检索
            </Button>
            <Button className="h-7 px-2.5 text-[12px]" onClick={() => void searchOnMall()}>
              <ExternalLink size={12} strokeWidth={1.7} />
              去立创搜索
            </Button>
          </div>
        </div>
      ) : null}

      {candidates.length > 1 ? (
        <div className="mt-2 rounded-card border border-hair p-2">
          <p className="px-1 pb-1 text-[11px] text-t3">或者从这些相近结果里挑一个</p>
          {candidates.slice(0, 4).map((candidate) => (
            <CandidateRow
              key={candidate.productCode}
              candidate={candidate}
              onPick={() => choose.mutate(candidate.productCode)}
            />
          ))}
        </div>
      ) : null}

      {(!source || missed) && (
        <div className="mt-2 flex items-center gap-1.5">
          <Input
            className="h-7 flex-1 text-[12px]"
            value={manualCode}
            onChange={(event) => setManualCode(event.target.value.toUpperCase())}
            placeholder="也可以直接填立创编号，如 C1525"
          />
          <Button
            className="h-7 px-2.5 text-[12px]"
            disabled={choose.isPending || !/^C\d{3,}$/.test(manualCode.trim())}
            onClick={() => choose.mutate(manualCode.trim())}
          >
            {choose.isPending ? '关联中…' : '关联'}
          </Button>
        </div>
      )}

      {message && source ? <p className="mt-1.5 text-[11px] text-t3">{message}</p> : null}

      <ImageLightbox
        url={preview ? source?.imageUrl ?? null : null}
        alt={source?.model ?? component.partNumber}
        onClose={() => setPreview(false)}
      />
    </div>
  )
}
