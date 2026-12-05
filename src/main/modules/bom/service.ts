import { basename } from 'node:path'
import { getDb } from '../../db'
import { AppError } from '../../errors'
import { parseSheet } from '../transfer/import'
import { loadConfig, readApiKey } from '../ai/store'
import { completeText } from '../ai/client'
import { findProvider } from '@shared/ai'
import type {
  BomAlternative,
  BomCandidate,
  BomCheckResult,
  BomLine,
  BomLineInput,
  BomLineState,
  BomMapping,
  BomRecommendPayload,
  BomRecommendResult,
  BomSheetPreview,
  BomSuggestion
} from '@shared/bom'

interface StockRow {
  id: string
  part_number: string
  manufacturer: string
  package: string | null
  quantity: number
  unit: string
  unit_price: number | null
  location_full_code: string | null
}

const MAX_PREVIEW_ROWS = 8

/* ------------------------------ 列识别 ------------------------------ */

const ALIASES: Record<keyof BomMapping, string[]> = {
  partNumber: [
    '型号',
    '料号',
    '物料编码',
    '物料编号',
    '器件型号',
    '规格型号',
    '器件名称',
    '规格',
    '名称',
    'mpn',
    'partnumber',
    'partno',
    'pn',
    'value',
    'comment',
    'description'
  ],
  quantity: ['数量', '用量', '需求数量', '单机用量', 'qty', 'quantity', 'pcs'],
  manufacturer: ['厂商', '品牌', '厂家', '制造商', 'manufacturer', 'mfr', 'brand', 'maker'],
  package: ['封装', '封装形式', '规格封装', 'footprint', 'package', 'case'],
  reference: ['位号', '参考位号', 'designator', 'reference', 'refdes', 'ref']
}

function normHeader(text: string): string {
  return text.toLowerCase().replace(/[\s_\-()（）[\]]/g, '')
}

function guessMapping(headers: string[]): BomMapping {
  const normalized = headers.map(normHeader)
  const pick = (field: keyof BomMapping): string => {
    for (const alias of ALIASES[field]) {
      const exact = normalized.indexOf(alias)
      if (exact >= 0) return headers[exact]
    }
    for (const alias of ALIASES[field]) {
      if (alias.length < 2) continue
      const partial = normalized.findIndex((header) => header.includes(alias))
      if (partial >= 0) return headers[partial]
    }
    return ''
  }

  const mapping: BomMapping = {
    partNumber: pick('partNumber'),
    quantity: pick('quantity'),
    manufacturer: pick('manufacturer'),
    package: pick('package'),
    reference: pick('reference')
  }
  // 型号列不能跟数量列撞在一起
  if (mapping.quantity && mapping.quantity === mapping.partNumber) mapping.quantity = ''
  return mapping
}

/* ------------------------------ 粘贴文本解析 ------------------------------ */

/**
 * 直接粘贴的 BOM：从 Excel / 网页复制过来的内容通常是制表符或逗号分隔，
 * 也见过用空格对齐的纯文本。这里把三种都收敛成同一份 headers + rows，
 * 后面的列映射、打分、合并逻辑全部复用文件入口那一套。
 */
const MAX_PASTED_CHARS = 400_000

function splitCsv(line: string, delimiter: string): string[] {
  const cells: string[] = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        current += char
      }
      continue
    }
    if (char === '"') {
      quoted = true
    } else if (char === delimiter) {
      cells.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  cells.push(current.trim())
  return cells
}

/** 检测分隔符：整段多数行都含同一个符号才算数，否则当空格对齐处理 */
function detectDelimiter(lines: string[]): string | null {
  const sample = lines.slice(0, 30)
  if (!sample.length) return null
  const threshold = Math.max(2, Math.ceil(sample.length * 0.6))
  for (const candidate of ['\t', ',', ';']) {
    if (sample.filter((line) => line.includes(candidate)).length >= threshold) return candidate
  }
  return null
}

/** 空格对齐：优先按 2 个以上空白切，切不出多列再退回单个空格 */
function splitWhitespace(line: string): string[] {
  const wide = line.trim().split(/\s{2,}|\t+/)
  if (wide.length > 1) return wide
  return line.trim().split(/\s+/)
}

function defaultHeaders(width: number): string[] {
  if (width <= 1) return ['型号']
  if (width === 2) return ['型号', '数量']
  return ['型号', '数量', ...Array.from({ length: width - 2 }, (_, index) => `列${index + 3}`)]
}

/** 表头不能重名，否则映射下拉里选不准 */
function uniqueHeaders(headers: string[]): string[] {
  const seen = new Map<string, number>()
  return headers.map((header, index) => {
    const base = header.trim() || `列${index + 1}`
    const used = seen.get(base) ?? 0
    seen.set(base, used + 1)
    return used ? `${base} (${used + 1})` : base
  })
}

function looksLikeHeader(cells: string[]): boolean {
  if (guessMapping(cells).partNumber) return true
  return cells.some((cell) => /型号|料号|物料|数量|用量|位号|封装|厂商|品牌|part|qty|mpn|ref/i.test(cell))
}

interface ParsedText {
  headers: string[]
  rows: { row: number; cells: string[] }[]
}

function parsePastedText(text: string): ParsedText {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ')
  if (normalized.length > MAX_PASTED_CHARS) {
    throw new AppError('VALIDATION_FAILED', '粘贴的内容太长了，建议改用上传表格')
  }
  const entries = normalized
    .split('\n')
    .map((line, index) => ({ line: line.trim(), index }))
    .filter((entry) => entry.line.length > 0)
  if (!entries.length) throw new AppError('VALIDATION_FAILED', '粘贴框里还没有内容')

  const delimiter = detectDelimiter(entries.map((entry) => entry.line))
  const matrix = entries.map((entry) =>
    delimiter ? splitCsv(entry.line, delimiter) : splitWhitespace(entry.line)
  )
  const width = matrix.reduce((max, cells) => Math.max(max, cells.length), 0)
  if (!width) throw new AppError('VALIDATION_FAILED', '没有从粘贴内容里识别出列')

  const hasHeader = looksLikeHeader(matrix[0])
  const headers = uniqueHeaders(hasHeader ? matrix[0] : defaultHeaders(width))
  const bodyStart = hasHeader ? 1 : 0
  const rows = matrix.slice(bodyStart).map((cells, offset) => ({
    row: (entries[bodyStart + offset]?.index ?? bodyStart + offset) + 1,
    cells: Array.from({ length: width }, (_, index) => cells[index] ?? '')
  }))

  // 整行都在但型号列为空的行没有意义，提前剔掉，避免界面上显示一堆空行
  const usable = rows.filter((row) => row.cells.some((cell) => cell.length > 0))
  if (!usable.length) throw new AppError('VALIDATION_FAILED', '粘进来的只有表头，没有数据行')
  return { headers, rows: usable }
}

/* ------------------------------ 匹配打分 ------------------------------ */

function normalizePart(value: string): string {
  return value.toUpperCase().replace(/[\s\u00a0]+/g, '').replace(/[-_/]/g, '')
}

function normalizeMaker(value: string): string {
  return value
    .toUpperCase()
    .replace(/\(.*?\)|（.*?）/g, '')
    .replace(/[\s._-]+/g, '')
}

function scorePart(bomPart: string, stockPart: string): number {
  const a = normalizePart(bomPart)
  const b = normalizePart(stockPart)
  if (!a || !b) return 0
  if (a === b) return 100
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (long.startsWith(short) && long.length - short.length <= 3) return 82
  if (short.length >= 5 && long.includes(short)) return 64
  return 0
}

function loadStock(): StockRow[] {
  return getDb()
    .prepare(
      `SELECT id, part_number, manufacturer, ifnull(package, '') AS package, quantity, unit,
              unit_price, location_full_code
       FROM components WHERE status = 'active'`
    )
    .all() as StockRow[]
}

function toCandidate(row: StockRow, score: number): BomCandidate {
  return {
    componentId: row.id,
    partNumber: row.part_number,
    manufacturer: row.manufacturer ?? '',
    package: row.package,
    quantity: row.quantity,
    unit: row.unit,
    unitPrice: row.unit_price,
    locationCode: row.location_full_code,
    score
  }
}

function rankFor(
  partNumber: string,
  manufacturer: string,
  pkg: string,
  stock: StockRow[]
): BomCandidate[] {
  const maker = normalizeMaker(manufacturer)
  const packageText = normalizePart(pkg)
  const scored: BomCandidate[] = []

  for (const row of stock) {
    let score = scorePart(partNumber, row.part_number)
    if (!score) continue
    const rowMaker = normalizeMaker(row.manufacturer ?? '')
    if (maker && rowMaker) {
      score += maker === rowMaker || rowMaker.includes(maker) ? 6 : -10
    }
    const rowPackage = normalizePart(row.package ?? '')
    if (packageText && rowPackage) {
      score += rowPackage === packageText ? 8 : -12
    }
    if (score >= 60) scored.push(toCandidate(row, score))
  }

  return scored.sort((a, b) => b.score - a.score || b.quantity - a.quantity)
}

/* ------------------------------ 结果汇总 ------------------------------ */

interface RawLine {
  row: number
  partNumber: string
  manufacturer: string
  package: string
  reference: string
  required: number
}

function parseQuantity(text: string): number {
  const cleaned = text.replace(/[,\s]/g, '')
  if (!cleaned) return 0
  // 1K / 2.2k 这类写法在 BOM 里很常见
  const kilo = /^([\d.]+)k$/i.exec(cleaned)
  if (kilo) return Math.round(Number(kilo[1]) * 1000)
  const value = Number(cleaned)
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
}

function readLines(
  rows: { row: number; cells: string[] }[],
  headers: string[],
  mapping: BomMapping
): RawLine[] {
  const at = (cells: string[], header: string): string => {
    if (!header) return ''
    const index = headers.indexOf(header)
    return index >= 0 ? (cells[index] ?? '').trim() : ''
  }

  const lines: RawLine[] = []
  for (const item of rows) {
    const partNumber = at(item.cells, mapping.partNumber)
    if (!partNumber) continue
    lines.push({
      row: item.row,
      partNumber,
      manufacturer: at(item.cells, mapping.manufacturer),
      package: at(item.cells, mapping.package),
      reference: at(item.cells, mapping.reference),
      required: parseQuantity(at(item.cells, mapping.quantity))
    })
  }
  return mergeRaw(lines)
}

/**
 * 同型号 + 同厂商 + 同封装的重复行合并累加，位号拼接。
 * 文件解析与外部传入的结构化行都走这里，保证两条入口的算法完全一致。
 */
function mergeRaw(lines: RawLine[]): RawLine[] {
  const merged = new Map<string, RawLine>()
  for (const line of lines) {
    const partNumber = line.partNumber.trim()
    if (!partNumber) continue
    const key = `${normalizePart(partNumber)}|${normalizeMaker(line.manufacturer)}|${normalizePart(line.package)}`
    const existing = merged.get(key)
    if (existing) {
      existing.required += line.required
      const reference = line.reference.trim()
      if (reference && !existing.reference.includes(reference)) {
        existing.reference = existing.reference ? `${existing.reference} ${reference}` : reference
      }
      continue
    }
    merged.set(key, {
      row: line.row,
      partNumber,
      manufacturer: line.manufacturer.trim(),
      package: line.package.trim(),
      reference: line.reference.trim(),
      required: line.required
    })
  }
  return [...merged.values()]
}

/** 逐行比对库存并汇总，文件入口与外部接口共用 */
function evaluateAll(rawLines: RawLine[], fileName: string): BomCheckResult {
  const stock = loadStock()
  const lines = rawLines.map((line) => evaluate(line, stock))
  const count = (state: BomLineState): number => lines.filter((line) => line.state === state).length

  return {
    fileName,
    total: lines.length,
    okCount: count('ok'),
    shortCount: count('short'),
    missingCount: count('missing'),
    ambiguousCount: count('ambiguous'),
    lines
  }
}

function evaluate(line: RawLine, stock: StockRow[]): BomLine {
  const candidates = rankFor(line.partNumber, line.manufacturer, line.package, stock)
  const best = candidates[0]

  if (!best) {
    return {
      ...line,
      available: 0,
      shortage: line.required,
      state: 'missing',
      unit: '个',
      componentId: null,
      matchedPart: null,
      locationCode: null,
      candidates: []
    }
  }

  const bestKey = normalizePart(best.partNumber)
  const samePart = candidates.filter((item) => normalizePart(item.partNumber) === bestKey)
  const available = samePart.reduce((sum, item) => sum + item.quantity, 0)
  const shortage = Math.max(0, line.required - available)

  // 同型号分布在多个封装/厂商，而 BOM 又没写封装 —— 这种情况别自作主张
  const distinctPackages = new Set(samePart.map((item) => normalizePart(item.package ?? '')))
  const ambiguous = samePart.length > 1 && !line.package && distinctPackages.size > 1

  let state: BomLineState = shortage > 0 ? 'short' : 'ok'
  if (ambiguous) state = 'ambiguous'

  return {
    ...line,
    available,
    shortage,
    state,
    unit: best.unit,
    componentId: best.componentId,
    matchedPart: best.partNumber,
    locationCode: best.locationCode,
    candidates: candidates.slice(0, 6)
  }
}

/* ------------------------------ AI 建议 ------------------------------ */

function localAlternatives(line: BomRecommendPayload['lines'][number], stock: StockRow[]): BomAlternative[] {
  const base = normalizePart(line.partNumber)
  const pkg = normalizePart(line.package)
  const results: { score: number; alt: BomAlternative }[] = []

  for (const row of stock) {
    const rowPart = normalizePart(row.part_number)
    if (!rowPart || rowPart === base) continue
    if (row.quantity <= 0) continue
    const rowPackage = normalizePart(row.package ?? '')
    const samePackage = Boolean(pkg && rowPackage && pkg === rowPackage)
    // 同封装、且型号前缀有交集，才有资格当替代
    let prefix = 0
    while (prefix < base.length && prefix < rowPart.length && base[prefix] === rowPart[prefix]) prefix += 1
    if (!samePackage && prefix < 6) continue
    results.push({
      score: (samePackage ? 40 : 0) + prefix,
      alt: {
        name: row.part_number,
        kind: 'inventory',
        note: `${row.manufacturer || '未填厂商'} · ${row.package || '未填封装'} · ${row.location_full_code || '未分配位置'}`,
        stock: row.quantity,
        price: row.unit_price
      }
    })
  }

  return results
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((item) => item.alt)
}

function stripJson(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const body = fenced ? fenced[1] : text
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  return start >= 0 && end > start ? body.slice(start, end + 1) : body.trim()
}

function readSuggestions(text: string): BomSuggestion[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJson(text))
  } catch {
    return []
  }
  const rows = (parsed as { items?: unknown }).items
  if (!Array.isArray(rows)) return []

  const out: BomSuggestion[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const record = row as Record<string, unknown>
    const partNumber = String(record.partNumber ?? '').trim()
    if (!partNumber) continue
    const rawAlternatives = Array.isArray(record.alternatives) ? record.alternatives : []
    const alternatives: BomAlternative[] = []
    for (const item of rawAlternatives.slice(0, 4)) {
      if (!item || typeof item !== 'object') continue
      const alt = item as Record<string, unknown>
      const name = String(alt.name ?? '').trim()
      if (!name) continue
      alternatives.push({
        name,
        kind: alt.kind === 'external' ? 'external' : 'inventory',
        note: String(alt.note ?? '').trim(),
        stock: typeof alt.stock === 'number' ? alt.stock : null,
        price: typeof alt.price === 'number' ? alt.price : null
      })
    }
    out.push({
      partNumber,
      suggestion: String(record.suggestion ?? '').trim(),
      alternatives
    })
  }
  return out
}

function aiReady(): { protocol: 'openai' | 'anthropic'; baseUrl: string; apiKey: string; model: string } | null {
  const config = loadConfig()
  const preset = findProvider(config.providerId)
  if (!config.baseUrl.trim() || !config.model.trim()) return null
  const apiKey = readApiKey()
  if (!apiKey && !preset.local) return null
  return { protocol: preset.protocol, baseUrl: config.baseUrl, apiKey, model: config.model }
}

const SYSTEM_PROMPT = [
  '你是资深硬件工程师兼采购，熟悉电阻、电容、电感、二极管、三极管、MOS、MCU、电源与接口芯片的选型与替代。',
  '用户会给你一份 BOM 里缺料的条目，以及本地库存里可能相关的候选。',
  '请针对每一条给出：一句结论（能不能用库内存货顶上、还是要买），以及最多 3 条替代方案。',
  '替代方案必须参数等价或更好：封装能焊上、电压/电流/精度/温漂/速度满足或高于原型号；不确定就写清需要确认什么，不要编造型号。',
  '只返回 JSON，不要解释文字，结构如下：',
  '{"items":[{"partNumber":"原型号","suggestion":"一句话结论","alternatives":[{"name":"替代型号或做法","kind":"inventory|external","note":"为什么可以替代、需要注意什么","stock":123,"price":0.5}]}]}',
  'kind 填 inventory 表示本地库存里已经有，external 表示需要采购。stock/price 不知道就填 null。'
].join('\n')

/* -------------------------------- 对外 -------------------------------- */

export const bomService = {
  async parse(filePath: string): Promise<BomSheetPreview> {
    let parsed
    try {
      parsed = await parseSheet(filePath)
    } catch (err) {
      throw new AppError(
        'VALIDATION_FAILED',
        err instanceof Error ? err.message : '无法读取这个 BOM 文件'
      )
    }
    if (!parsed.rows.length) throw new AppError('VALIDATION_FAILED', '这个文件里没有数据行')
    return {
      filePath,
      fileName: basename(filePath),
      headers: parsed.headers,
      rows: parsed.rows.slice(0, MAX_PREVIEW_ROWS),
      totalRows: parsed.rows.length,
      guess: guessMapping(parsed.headers)
    }
  },

  /**
   * 粘贴文本入口：不落盘、不弹框，直接把粘贴的表格当 BOM 用。
   * 与文件入口共用列识别与打分逻辑，只是数据来源不同。
   */
  parseText(text: string): BomSheetPreview {
    const parsed = parsePastedText(String(text ?? ''))
    return {
      filePath: null,
      fileName: '粘贴的 BOM',
      headers: parsed.headers,
      rows: parsed.rows.slice(0, MAX_PREVIEW_ROWS),
      totalRows: parsed.rows.length,
      guess: guessMapping(parsed.headers)
    }
  },

  async check(filePath: string, mapping: BomMapping): Promise<BomCheckResult> {
    if (!mapping.partNumber) throw new AppError('VALIDATION_FAILED', '请先指定哪一列是型号')
    const parsed = await parseSheet(filePath)
    const rawLines = readLines(parsed.rows, parsed.headers, mapping)
    if (!rawLines.length) throw new AppError('VALIDATION_FAILED', '按当前列映射没有读到任何型号')
    return evaluateAll(rawLines, basename(filePath))
  },

  checkText(text: string, mapping: BomMapping): BomCheckResult {
    if (!mapping.partNumber) throw new AppError('VALIDATION_FAILED', '请先指定哪一列是型号')
    const parsed = parsePastedText(String(text ?? ''))
    const rawLines = readLines(parsed.rows, parsed.headers, mapping)
    if (!rawLines.length) throw new AppError('VALIDATION_FAILED', '按当前列映射没有读到任何型号')
    return evaluateAll(rawLines, '粘贴的 BOM')
  },

  /**
   * 直接核验结构化 BOM 行，不需要本地 Excel。
   * 外部 AI 客户端把识别到的料表整段推过来即可。
   */
  checkLines(input: BomLineInput[], fileName = '内联 BOM'): BomCheckResult {
    const raw: RawLine[] = input.map((line, index) => {
      const quantity = Number(line.quantity ?? 0)
      return {
        row: Number.isFinite(line.row) ? Number(line.row) : index + 1,
        partNumber: String(line.partNumber ?? '').trim(),
        manufacturer: String(line.manufacturer ?? '').trim(),
        package: String(line.package ?? '').trim(),
        reference: String(line.reference ?? '').trim(),
        required: Number.isFinite(quantity) ? Math.max(0, Math.round(quantity)) : 0
      }
    })
    const merged = mergeRaw(raw)
    if (!merged.length) throw new AppError('VALIDATION_FAILED', '没有读到任何型号')
    return evaluateAll(merged, fileName)
  },

  async recommend(payload: BomRecommendPayload): Promise<BomRecommendResult> {
    const lines = payload.lines.filter((line) => line.partNumber.trim())
    if (!lines.length) throw new AppError('VALIDATION_FAILED', '没有需要建议的缺料条目')

    const stock = loadStock()
    const enriched = lines.map((line) => ({
      line,
      local: localAlternatives(line, stock)
    }))

    const fallback = (note: string | null): BomRecommendResult => ({
      usedAi: false,
      note,
      items: enriched.map(({ line, local }) => ({
        partNumber: line.partNumber,
        suggestion:
          local.length > 0
            ? `库里没有直接可用的同型号，先看这几条相近物料是否够用；不够再按原型号采购。`
            : '本地库存没有相近替代，建议按原型号补货，或找原厂/代理商确认可替换型号。',
        alternatives: local
      }))
    })

    const ai = aiReady()
    if (!ai) {
      return fallback('还没配置 AI 模型，以下只按本地库存给出候选。到「设置 → AI 助手」填好即可获得更完整的替代建议。')
    }

    const brief = {
      缺料清单: enriched.map(({ line, local }) => ({
        型号: line.partNumber,
        厂商: line.manufacturer || null,
        封装: line.package || null,
        需求: line.required,
        缺口: line.shortage,
        库内候选: local.map((item) => ({
          型号: item.name,
          库存: item.stock,
          说明: item.note
        }))
      }))
    }

    try {
      const text = await completeText({
        protocol: ai.protocol,
        baseUrl: ai.baseUrl,
        apiKey: ai.apiKey,
        model: ai.model,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: JSON.stringify(brief) }],
        maxTokens: 2048,
        temperature: 0.2,
        timeoutMs: 70000
      })

      const parsed = readSuggestions(text)
      if (!parsed.length) {
        return fallback('模型这次没有返回可解析的结果，下面先按本地库存给出候选，可以再试一次。')
      }

      // 模型可能漏项或改写型号，按原顺序补齐，保证界面上每条缺料都有位置
      const byPart = new Map<string, BomSuggestion>()
      for (const item of parsed) byPart.set(normalizePart(item.partNumber), item)

      const items = enriched.map(({ line, local }) => {
        const hit = byPart.get(normalizePart(line.partNumber))
        if (!hit) {
          return {
            partNumber: line.partNumber,
            suggestion: '模型没有给出这一条的结论，先参考右侧候选。',
            alternatives: local
          }
        }
        // 模型建议的库内存货补上真实库存数，避免它报错
        const merged = hit.alternatives.map((alt) => {
          const real = local.find((item) => normalizePart(item.name) === normalizePart(alt.name))
          return real ? { ...alt, stock: real.stock, price: real.price ?? alt.price } : alt
        })
        return {
          partNumber: line.partNumber,
          suggestion: hit.suggestion || '参考替代方案。',
          alternatives: merged.length ? merged : local
        }
      })

      return { usedAi: true, note: null, items }
    } catch (err) {
      const message = err instanceof AppError ? err.message : '调用模型失败'
      return fallback(`${message}。以下先按本地库存给出候选。`)
    }
  }
}
