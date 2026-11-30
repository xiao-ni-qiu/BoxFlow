import { getDb } from '../../db'
import { newId, nowIso } from '../../ids'
import type { SourceCandidate, SourceId } from '@shared/sources'

interface SourceRow {
  id: string
  component_id: string
  source: string
  product_code: string
  model: string | null
  brand: string | null
  spec: string | null
  product_url: string
  image_url: string | null
  datasheet_url: string | null
  datasheet_pdf_url: string | null
  stock: number | null
  price: number | null
  moq: number | null
  currency: string
  match_score: number
  matched_by: string
  candidates: string | null
  fetched_at: string
  created_at: string
}

export interface StoredSource {
  componentId: string
  source: SourceId
  productCode: string
  model: string
  brand: string
  spec: string | null
  productUrl: string
  imageUrl: string | null
  datasheetUrl: string | null
  datasheetPdfUrl: string | null
  stock: number | null
  price: number | null
  moq: number | null
  currency: string
  matchScore: number
  matchedBy: 'auto' | 'manual'
  candidates: SourceCandidate[]
  fetchedAt: string
}

function mapRow(row: SourceRow): StoredSource {
  let candidates: SourceCandidate[] = []
  if (row.candidates) {
    try {
      const parsed = JSON.parse(row.candidates) as SourceCandidate[]
      if (Array.isArray(parsed)) candidates = parsed
    } catch {
      candidates = []
    }
  }
  return {
    componentId: row.component_id,
    source: 'lcsc',
    productCode: row.product_code,
    model: row.model ?? '',
    brand: row.brand ?? '',
    spec: row.spec,
    productUrl: row.product_url,
    imageUrl: row.image_url,
    datasheetUrl: row.datasheet_url,
    datasheetPdfUrl: row.datasheet_pdf_url,
    stock: row.stock,
    price: row.price,
    moq: row.moq,
    currency: row.currency,
    matchScore: row.match_score,
    matchedBy: row.matched_by === 'manual' ? 'manual' : 'auto',
    candidates,
    fetchedAt: row.fetched_at
  }
}

export const sourcesRepo = {
  get(componentId: string, source: SourceId = 'lcsc'): StoredSource | null {
    const row = getDb()
      .prepare('SELECT * FROM component_sources WHERE component_id = ? AND source = ?')
      .get(componentId, source) as SourceRow | undefined
    return row ? mapRow(row) : null
  },

  /**
   * 同一条物料 + 数据源只保留一行：新检索结果直接覆盖旧缓存，
   * 避免反复检索在库里堆出多条历史。
   */
  upsert(input: {
    componentId: string
    source: SourceId
    candidate: SourceCandidate
    candidates: SourceCandidate[]
    matchedBy: 'auto' | 'manual'
  }): StoredSource {
    const db = getDb()
    const now = nowIso()
    const existing = db
      .prepare('SELECT id FROM component_sources WHERE component_id = ? AND source = ?')
      .get(input.componentId, input.source) as { id: string } | undefined

    const payload = {
      product_code: input.candidate.productCode,
      model: input.candidate.model,
      brand: input.candidate.brand,
      spec: input.candidate.spec,
      product_url: input.candidate.productUrl,
      image_url: input.candidate.imageUrl,
      datasheet_url: input.candidate.datasheetUrl,
      datasheet_pdf_url: input.candidate.datasheetPdfUrl,
      stock: input.candidate.stock,
      price: input.candidate.price,
      moq: input.candidate.moq,
      currency: input.candidate.currency,
      match_score: input.candidate.score,
      matched_by: input.matchedBy,
      candidates: JSON.stringify(input.candidates.slice(0, 8)),
      fetched_at: now
    }

    if (existing) {
      db.prepare(
        `UPDATE component_sources SET
          product_code = @product_code, model = @model, brand = @brand, spec = @spec,
          product_url = @product_url, image_url = @image_url, datasheet_url = @datasheet_url,
          datasheet_pdf_url = @datasheet_pdf_url, stock = @stock, price = @price, moq = @moq,
          currency = @currency, match_score = @match_score, matched_by = @matched_by,
          candidates = @candidates, fetched_at = @fetched_at
        WHERE id = @id`
      ).run({ ...payload, id: existing.id })
    } else {
      db.prepare(
        `INSERT INTO component_sources (
          id, component_id, source, product_code, model, brand, spec, product_url,
          image_url, datasheet_url, datasheet_pdf_url, stock, price, moq, currency,
          match_score, matched_by, candidates, fetched_at, created_at
        ) VALUES (
          @id, @component_id, @source, @product_code, @model, @brand, @spec, @product_url,
          @image_url, @datasheet_url, @datasheet_pdf_url, @stock, @price, @moq, @currency,
          @match_score, @matched_by, @candidates, @fetched_at, @created_at
        )`
      ).run({
        ...payload,
        id: newId(),
        component_id: input.componentId,
        source: input.source,
        created_at: now
      })
    }

    const saved = sourcesRepo.get(input.componentId, input.source)
    if (!saved) throw new Error('商城资料写入失败')
    return saved
  },

  remove(componentId: string, source: SourceId = 'lcsc'): void {
    getDb()
      .prepare('DELETE FROM component_sources WHERE component_id = ? AND source = ?')
      .run(componentId, source)
  }
}
