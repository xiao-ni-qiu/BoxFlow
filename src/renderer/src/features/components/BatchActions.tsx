import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, MapPin, Tag, Trash2, X } from 'lucide-react'
import { KIND_META, type ItemKind } from '@shared/constants'
import type { Component } from '@shared/types'
import { api, ApiError } from '@renderer/lib/api'
import { Button, Field, Input, Modal, Select, useToast } from '@renderer/components/ui'

/**
 * 批量操作条：选中若干物料后出现。
 * 逐条调用现有接口而不是新写批量 IPC——单条失败不影响其它条，
 * 也能直接复用「位置自动建档」「归档保留流水」这些既有规则。
 */
type BatchOutcome = { ok: number; failed: string[] }

async function runEach<T>(
  items: T[],
  worker: (item: T) => Promise<unknown>
): Promise<BatchOutcome> {
  let ok = 0
  const failed: string[] = []
  for (const item of items) {
    try {
      await worker(item)
      ok += 1
    } catch (err) {
      failed.push(err instanceof ApiError ? err.message : '未知错误')
    }
  }
  return { ok, failed }
}

export function BatchBar({
  kind,
  items,
  onClear,
  onChanged
}: {
  kind: ItemKind
  items: Component[]
  onClear: () => void
  onChanged: () => void
}) {
  const meta = KIND_META[kind]
  const toast = useToast()
  const queryClient = useQueryClient()

  const [editOpen, setEditOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [archiveOpen, setArchiveOpen] = useState(false)

  const [category, setCategory] = useState('')
  const [location, setLocation] = useState('')
  const [safetyStock, setSafetyStock] = useState('')
  const [tag, setTag] = useState('')
  const [supplierId, setSupplierId] = useState('')

  const { data: supplierPage } = useQuery({
    queryKey: ['suppliers', 'for-select'],
    queryFn: () => api.suppliers.list({ pageSize: 200 }),
    enabled: editOpen
  })

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['components'] })
    void queryClient.invalidateQueries({ queryKey: ['overview'] })
    void queryClient.invalidateQueries({ queryKey: ['facets'] })
    onChanged()
  }

  const patchPayload = useMemo(() => {
    const payload: Record<string, unknown> = {}
    if (category) payload.category = category
    if (location.trim()) payload.locationCode = location.trim()
    if (safetyStock !== '') payload.safetyStock = Number(safetyStock)
    if (supplierId) payload.supplierId = supplierId
    return payload
  }, [category, location, safetyStock, supplierId])

  const applyEdit = useMutation({
    mutationFn: async () => {
      const tagText = tag.trim()
      return runEach(items, (item) =>
        api.components.update(item.id, {
          ...patchPayload,
          // 标签是追加而不是覆盖，避免把原有标签冲掉
          ...(tagText
            ? { tags: [item.tags, tagText].filter(Boolean).join(',') }
            : {})
        })
      )
    },
    onSuccess: (outcome) => {
      if (outcome.failed.length) {
        toast.push(
          `已更新 ${outcome.ok} 条，${outcome.failed.length} 条失败：${outcome.failed[0]}`,
          'error'
        )
      } else {
        toast.push(`已更新 ${outcome.ok} 条`)
      }
      setEditOpen(false)
      refresh()
    },
    onError: (err) => toast.push(err instanceof ApiError ? err.message : '批量修改失败', 'error')
  })

  const applyArchive = useMutation({
    mutationFn: () => runEach(items, (item) => api.components.archive(item.id)),
    onSuccess: (outcome) => {
      toast.push(
        outcome.failed.length
          ? `已归档 ${outcome.ok} 条，${outcome.failed.length} 条失败`
          : `已归档 ${outcome.ok} 条，可在「已归档」里恢复`
      )
      setArchiveOpen(false)
      refresh()
    },
    onError: () => toast.push('批量归档失败', 'error')
  })

  const applyDelete = useMutation({
    mutationFn: () => runEach(items, (item) => api.components.remove(item.id)),
    onSuccess: (outcome) => {
      toast.push(
        outcome.failed.length
          ? `已删除 ${outcome.ok} 条，${outcome.failed.length} 条失败`
          : `已删除 ${outcome.ok} 条`,
        outcome.failed.length ? 'error' : 'default'
      )
      setDeleteOpen(false)
      refresh()
    },
    onError: () => toast.push('批量删除失败', 'error')
  })

  const hasEdit = Object.keys(patchPayload).length > 0 || tag.trim().length > 0

  return (
    <>
      <div
        className="flex flex-wrap items-center gap-2 rounded-ctl px-3 py-2"
        style={{ background: 'var(--accent-soft)' }}
      >
        <span className="text-[12.5px]" style={{ color: 'var(--accent)' }}>
          已选 <span className="num font-medium">{items.length}</span> 条
        </span>
        <Button className="!h-7 px-2.5 text-[12px]" onClick={() => setEditOpen(true)}>
          <Tag size={12} strokeWidth={1.7} />
          批量修改
        </Button>
        <Button className="!h-7 px-2.5 text-[12px]" onClick={() => setArchiveOpen(true)}>
          <Archive size={12} strokeWidth={1.7} />
          归档
        </Button>
        <Button
          className="!h-7 px-2.5 text-[12px] hover:bg-danger-soft"
          onClick={() => setDeleteOpen(true)}
        >
          <Trash2 size={12} strokeWidth={1.7} />
          删除
        </Button>
        <Button className="!h-7 px-2.5 text-[12px]" onClick={onClear}>
          <X size={12} strokeWidth={1.7} />
          取消选择
        </Button>
      </div>

      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title={`批量修改 ${items.length} 条${meta.noun}`}
        subtitle="只填想改的项，留空表示保持原值"
        width={640}
        footer={
          <>
            <Button onClick={() => setEditOpen(false)}>取消</Button>
            <Button
              variant="primary"
              disabled={!hasEdit || applyEdit.isPending}
              onClick={() => applyEdit.mutate()}
            >
              {applyEdit.isPending ? '保存中…' : `应用到 ${items.length} 条`}
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-2 gap-x-4 gap-y-3">
          <Field label="分类" hint="留空不改">
            <Select value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">保持原值</option>
              {meta.categories.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="存放位置" hint="填新编码，不存在会自动建档">
            <div className="flex items-center gap-2">
              <MapPin size={13} strokeWidth={1.6} className="shrink-0 text-t3" />
              <Input
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="如 A-01-03，留空不改"
              />
            </div>
          </Field>
          <Field label="安全库存" hint="低于该值触发预警">
            <Input
              value={safetyStock}
              onChange={(e) => setSafetyStock(e.target.value.replace(/[^\d]/g, ''))}
              inputMode="numeric"
              placeholder="留空不改"
            />
          </Field>
          <Field label={meta.makerLabel === '厂商' ? '主供应商' : '供应商'}>
            <Select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">保持原值</option>
              {(supplierPage?.items ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="追加标签" hint="按逗号追加到原标签后，不会覆盖" className="col-span-2">
            <Input
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              placeholder="如：2026 春季备料"
            />
          </Field>
        </div>
        {!hasEdit ? (
          <p className="mt-3 text-[11.5px] text-t3">至少填一项才能应用。</p>
        ) : null}
      </Modal>

      <Modal
        open={archiveOpen}
        onClose={() => setArchiveOpen(false)}
        title={`归档 ${items.length} 条${meta.noun}？`}
        subtitle="归档后不出现在列表里，流水与档案都保留，可随时恢复"
        width={440}
        footer={
          <>
            <Button onClick={() => setArchiveOpen(false)}>取消</Button>
            <Button
              variant="primary"
              disabled={applyArchive.isPending}
              onClick={() => applyArchive.mutate()}
            >
              {applyArchive.isPending ? '归档中…' : '确认归档'}
            </Button>
          </>
        }
      >
        <p className="text-[12.5px] leading-relaxed text-t2">
          适合处理「暂时不用但不想删」的物料。归档不会改变库存数量。
        </p>
      </Modal>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={`永久删除 ${items.length} 条${meta.noun}？`}
        subtitle="档案与流水一起消失，无法撤销"
        width={440}
        footer={
          <>
            <Button onClick={() => setDeleteOpen(false)}>取消</Button>
            <Button
              variant="primary"
              style={{ background: 'var(--danger)' }}
              disabled={applyDelete.isPending}
              onClick={() => applyDelete.mutate()}
            >
              {applyDelete.isPending ? '删除中…' : '永久删除'}
            </Button>
          </>
        }
      >
        <p className="text-[12.5px] leading-relaxed text-t2">
          共 {items.length} 条，合计{' '}
          <span className="num text-t1">{items.reduce((sum, item) => sum + item.quantity, 0)}</span>{' '}
          {items[0]?.unit ?? '个'}。删除会连带清除各自的出入库流水与附件，建议先导出留档。
        </p>
      </Modal>
    </>
  )
}
