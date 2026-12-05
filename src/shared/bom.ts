/** BOM 库存核验：把 BOM 表逐行跟本地库存对齐，算出缺什么、缺多少 */

export interface BomMapping {
  /** 表头文字；空字符串表示这一列没有 */
  partNumber: string
  quantity: string
  manufacturer: string
  package: string
  reference: string
}

export interface BomSheetPreview {
  /** 上传文件时有值；粘贴文本解析出来的为 null */
  filePath: string | null
  fileName: string
  headers: string[]
  /** 预览前若干行，界面上给用户确认列对不对 */
  rows: { row: number; cells: string[] }[]
  totalRows: number
  guess: BomMapping
}

export type BomLineState = 'ok' | 'short' | 'missing' | 'ambiguous'

export interface BomCandidate {
  componentId: string
  partNumber: string
  manufacturer: string
  package: string | null
  quantity: number
  unit: string
  unitPrice: number | null
  locationCode: string | null
  /** 内部打分，仅用于排序 */
  score: number
}

export interface BomLine {
  /** 在文件里的行号，方便回表核对 */
  row: number
  partNumber: string
  manufacturer: string
  package: string
  reference: string
  required: number
  available: number
  shortage: number
  state: BomLineState
  unit: string
  componentId: string | null
  matchedPart: string | null
  locationCode: string | null
  candidates: BomCandidate[]
}

/** 结构化 BOM 行，供外部 AI 直接推送，不依赖本地文件 */
export interface BomLineInput {
  partNumber: string
  quantity: number
  manufacturer?: string
  package?: string
  reference?: string
  /** 原表行号，方便回表核对（选填） */
  row?: number
}

export interface BomCheckResult {
  fileName: string
  total: number
  okCount: number
  shortCount: number
  missingCount: number
  ambiguousCount: number
  lines: BomLine[]
}

export interface BomAlternative {
  name: string
  /** inventory：库里现成的；external：需要采购或确认的 */
  kind: 'inventory' | 'external'
  note: string
  stock: number | null
  price: number | null
}

export interface BomSuggestion {
  partNumber: string
  suggestion: string
  alternatives: BomAlternative[]
}

export interface BomRecommendResult {
  usedAi: boolean
  /** 没走 AI 时的说明，比如没配置模型 */
  note: string | null
  items: BomSuggestion[]
}

export interface BomRecommendPayload {
  lines: {
    partNumber: string
    manufacturer: string
    package: string
    required: number
    shortage: number
  }[]
}
