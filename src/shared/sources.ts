/**
 * 商城资料（立创商城）的共享类型。
 *
 * 数据全部从主进程发起请求、落库缓存，渲染进程只拿归一化后的结果；
 * 图片与数据手册只存外链，不把二进制塞进数据库。
 */

export type SourceId = 'lcsc'

/** 数据源展示名，界面与日志共用一份，避免两处写死 */
export const SOURCE_LABELS: Record<SourceId, string> = {
  lcsc: '立创商城'
}

/** 检索未命中时给用户的兜底入口（国内站立创商城） */
export const SOURCE_SEARCH_URLS: Record<SourceId, string> = {
  lcsc: 'https://so.szlcsc.com/global.html?k='
}

/** 检索结果里的一个候选商品 */
export interface SourceCandidate {
  /** 立创商品编号，如 C1525 */
  productCode: string
  model: string
  brand: string
  /** 规格/封装描述，如 LQFP-48(7x7) */
  spec: string | null
  /** 商品页地址（带 slug 的可读链接） */
  productUrl: string
  /** 商品图直链，可能为空 */
  imageUrl: string | null
  /** 数据手册查看页 */
  datasheetUrl: string | null
  /** 数据手册 PDF 直链，可能为空 */
  datasheetPdfUrl: string | null
  stock: number | null
  price: number | null
  moq: number | null
  currency: string
  /** 匹配度 0-100，越高越可信 */
  score: number
}

/** 落库后的商城资料视图 */
export interface ComponentSourceView {
  componentId: string
  source: SourceId
  sourceLabel: string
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
  fetchedAt: string
  /** 超过缓存天数即为 true，界面提示可刷新 */
  stale: boolean
  /** 同一次检索里的其它候选，供「换一个」使用 */
  candidates: SourceCandidate[]
}

export type SourceLookupState =
  | 'ok'
  | 'miss'
  | 'ambiguous'
  | 'disabled'
  | 'no-keyword'
  | 'error'

export interface SourceLookupResult {
  state: SourceLookupState
  source: ComponentSourceView | null
  candidates: SourceCandidate[]
  /** 失败或降级时的可读说明 */
  message?: string
}

export interface SourceDownloadResult {
  path: string
  fileName: string
  bytes: number
  /** 是否复用已有附件，避免重复下载 */
  reused: boolean
}

export interface SourceSettingsView {
  enabled: boolean
  autoLookup: boolean
  cacheDays: number
}

/** 检索的匹配阈值：低于它不自动落库，交给用户手动挑 */
export const SOURCE_MATCH_THRESHOLD = 70
