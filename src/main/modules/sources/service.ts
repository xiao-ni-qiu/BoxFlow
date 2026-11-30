/**
 * 商城资料服务。
 *
 * 职责：检索匹配、缓存读写、下载数据手册、打开外链。
 * 网络请求只在 lookup / choose / download 里发生；get() 纯读缓存，
 * 详情页首屏因此不会因为外网慢而卡住。
 */
import { shell } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getDataDir, getDb } from '../../db'
import { AppError } from '../../errors'
import { newId, nowIso } from '../../ids'
import { loadSettings } from '../../settings'
import { componentsService } from '../components/service'
import {
  SOURCE_LABELS,
  SOURCE_MATCH_THRESHOLD,
  type ComponentSourceView,
  type SourceCandidate,
  type SourceDownloadResult,
  type SourceLookupResult
} from '@shared/sources'
import { byCode, enrich, search } from './lcsc'
import { sourcesRepo, type StoredSource } from './repository'

const DOWNLOAD_TIMEOUT_MS = 25000
const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024
const ALLOWED_HOSTS = new Set(['www.lcsc.com', 'lcsc.com', 'datasheet.lcsc.com', 'assets.lcsc.com'])

function isFresh(fetchedAt: string, days: number): boolean {
  const ts = Date.parse(fetchedAt)
  if (!Number.isFinite(ts)) return false
  return Date.now() - ts < Math.max(1, days) * 86_400_000
}

function toView(stored: StoredSource, cacheDays: number): ComponentSourceView {
  return {
    componentId: stored.componentId,
    source: stored.source,
    sourceLabel: SOURCE_LABELS[stored.source],
    productCode: stored.productCode,
    model: stored.model,
    brand: stored.brand,
    spec: stored.spec,
    productUrl: stored.productUrl,
    imageUrl: stored.imageUrl,
    datasheetUrl: stored.datasheetUrl,
    datasheetPdfUrl: stored.datasheetPdfUrl,
    stock: stored.stock,
    price: stored.price,
    moq: stored.moq,
    currency: stored.currency,
    matchScore: stored.matchScore,
    matchedBy: stored.matchedBy,
    fetchedAt: stored.fetchedAt,
    stale: !isFresh(stored.fetchedAt, cacheDays),
    candidates: stored.candidates
  }
}

function friendly(err: unknown): string {
  if (err instanceof Error && err.name === 'AbortError') return '请求超时，稍后再试'
  if (err instanceof Error && err.message) return err.message
  return '请求失败'
}

function assertAllowedUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new AppError('VALIDATION_FAILED', '链接不合法')
  }
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname)) {
    throw new AppError('VALIDATION_FAILED', '只允许打开立创商城的链接')
  }
  return url
}

function safeFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/-+/g, '-').slice(0, 120)
}

async function fetchPdf(url: string): Promise<Buffer> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'user-agent': 'BoxFlow/1.3 (+https://github.com/xiao-ni-qiu/BoxFlow)' }
    })
    if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`)

    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > MAX_DOWNLOAD_BYTES) throw new Error('文件过大，已取消下载')

    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > MAX_DOWNLOAD_BYTES) throw new Error('文件过大，已取消下载')
    // PDF 头校验：避免把登录页 / 错误页当成手册存下来
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new Error('返回内容不是 PDF')
    }
    return buffer
  } finally {
    clearTimeout(timer)
  }
}

export const sourcesService = {
  /** 只读缓存，不联网 */
  get(componentId: string): ComponentSourceView | null {
    const settings = loadSettings()
    const stored = sourcesRepo.get(componentId, 'lcsc')
    return stored ? toView(stored, settings.sourceCacheDays) : null
  },

  async lookup(componentId: string, options: { force?: boolean } = {}): Promise<SourceLookupResult> {
    const component = componentsService.get(componentId)
    const settings = loadSettings()

    if (!settings.sourceEnabled) {
      return { state: 'disabled', source: null, candidates: [], message: '商城资料已在设置里关闭' }
    }

    const keyword = (component.partNumber ?? '').trim()
    if (!keyword) {
      return { state: 'no-keyword', source: null, candidates: [], message: '型号为空，无法检索' }
    }

    const cached = sourcesRepo.get(componentId, 'lcsc')
    if (cached && !options.force && isFresh(cached.fetchedAt, settings.sourceCacheDays)) {
      return { state: 'ok', source: toView(cached, settings.sourceCacheDays), candidates: cached.candidates }
    }

    let candidates: SourceCandidate[] = []
    try {
      candidates = await search(keyword, {
        manufacturer: component.manufacturer || null,
        package: component.package
      })
    } catch (err) {
      // 刷新失败时旧缓存还能看，直接把上次结果端出去
      if (cached) {
        return {
          state: 'ok',
          source: toView(cached, settings.sourceCacheDays),
          candidates: cached.candidates,
          message: `刷新失败：${friendly(err)}，显示上次结果`
        }
      }
      return { state: 'error', source: null, candidates: [], message: friendly(err) }
    }

    if (candidates.length === 0) {
      return {
        state: 'miss',
        source: null,
        candidates: [],
        message: `立创商城没有找到「${keyword}」`
      }
    }

    const best = candidates[0]
    if (best.score < SOURCE_MATCH_THRESHOLD) {
      // 型号能沾上边但不确信，交给用户挑，避免挂错手册
      return {
        state: 'ambiguous',
        source: null,
        candidates: candidates.slice(0, 5),
        message: '找到相近型号，请确认是哪一个'
      }
    }

    const enriched = await enrich(best.productCode)
    const merged: SourceCandidate = {
      ...best,
      imageUrl: enriched.imageUrl ?? best.imageUrl,
      datasheetPdfUrl: enriched.datasheetPdfUrl ?? best.datasheetPdfUrl
    }
    const saved = sourcesRepo.upsert({
      componentId,
      source: 'lcsc',
      candidate: merged,
      candidates,
      matchedBy: 'auto'
    })
    return { state: 'ok', source: toView(saved, settings.sourceCacheDays), candidates }
  },

  /** 用户从候选里手动指定一个商品 */
  async choose(componentId: string, productCode: string): Promise<SourceLookupResult> {
    const component = componentsService.get(componentId)
    const settings = loadSettings()

    const candidate = await byCode(productCode, {
      partNumber: component.partNumber,
      manufacturer: component.manufacturer || null,
      package: component.package
    })
    if (!candidate) {
      throw new AppError('SOURCE_NOT_FOUND', `立创商城没有编号为 ${productCode} 的商品`)
    }

    const enriched = await enrich(candidate.productCode)
    const merged: SourceCandidate = {
      ...candidate,
      imageUrl: enriched.imageUrl ?? candidate.imageUrl,
      datasheetPdfUrl: enriched.datasheetPdfUrl ?? candidate.datasheetPdfUrl
    }
    const saved = sourcesRepo.upsert({
      componentId,
      source: 'lcsc',
      candidate: merged,
      candidates: [merged],
      matchedBy: 'manual'
    })
    return { state: 'ok', source: toView(saved, settings.sourceCacheDays), candidates: [merged] }
  },

  clear(componentId: string): boolean {
    sourcesRepo.remove(componentId, 'lcsc')
    return true
  },

  /** 打开检索页（未命中时的兜底入口），只放行立创商城的搜索地址 */
  async openUrl(raw: string): Promise<boolean> {
    const url = assertAllowedUrl(raw)
    if (!/^\/(search|product-detail)/.test(url.pathname)) {
      throw new AppError('VALIDATION_FAILED', '只允许打开立创商城的检索页')
    }
    await shell.openExternal(url.toString())
    return true
  },

  async open(componentId: string, target: 'product' | 'datasheet'): Promise<boolean> {    const stored = sourcesRepo.get(componentId, 'lcsc')
    if (!stored) throw new AppError('SOURCE_NOT_FOUND', '还没有匹配到商城资料')

    const raw =
      target === 'product'
        ? stored.productUrl
        : (stored.datasheetPdfUrl ?? stored.datasheetUrl ?? '')
    if (!raw) throw new AppError('SOURCE_NOT_FOUND', '没有可打开的数据手册链接')

    const url = assertAllowedUrl(raw)
    await shell.openExternal(url.toString())
    return true
  },

  /** 下载数据手册并挂成物料附件，离线也能看 */
  async downloadDatasheet(componentId: string): Promise<SourceDownloadResult> {
    const stored = sourcesRepo.get(componentId, 'lcsc')
    if (!stored) throw new AppError('SOURCE_NOT_FOUND', '还没有匹配到商城资料')

    const raw = stored.datasheetPdfUrl
    if (!raw) {
      throw new AppError('SOURCE_NOT_FOUND', '这个商品没有可直接下载的 PDF，先点「查看」用浏览器打开')
    }
    const url = assertAllowedUrl(raw)

    const component = componentsService.get(componentId)
    const fileName = `${safeFileName(component.partNumber)}-${stored.productCode}.pdf`
    const dir = join(getDataDir(), 'files', 'datasheets')
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, fileName)

    const db = getDb()
    const existing = db
      .prepare('SELECT id, size FROM attachments WHERE component_id = ? AND file_path = ?')
      .get(componentId, filePath) as { id: string; size: number | null } | undefined

    if (existing && existsSync(filePath)) {
      return { path: filePath, fileName, bytes: existing.size ?? 0, reused: true }
    }

    let buffer: Buffer
    try {
      buffer = await fetchPdf(url.toString())
    } catch (err) {
      throw new AppError('SOURCE_FETCH_FAILED', friendly(err))
    }

    await writeFile(filePath, buffer)
    const sha256 = createHash('sha256').update(buffer).digest('hex')

    if (existing) {
      db.prepare('UPDATE attachments SET size = ?, sha256 = ?, created_at = ? WHERE id = ?').run(
        buffer.length,
        sha256,
        nowIso(),
        existing.id
      )
    } else {
      db.prepare(
        `INSERT INTO attachments (id, component_id, kind, file_name, file_path, mime, size, sha256, created_at)
         VALUES (?, ?, 'datasheet', ?, ?, 'application/pdf', ?, ?, ?)`
      ).run(newId(), componentId, fileName, filePath, buffer.length, sha256, nowIso())
    }

    return { path: filePath, fileName, bytes: buffer.length, reused: false }
  }
}
