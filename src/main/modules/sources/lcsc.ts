/**
 * 立创商城数据源。
 *
 * 走的是嘉立创下单页在用的元器件检索接口：无需鉴权，返回编号、型号、品牌、
 * 库存、价格阶梯、数据手册等字段。它不是官方文档承诺的开放接口，
 * 所以这里所有失败都必须可降级——查不到、超时、结构变了都只是「没匹配上」，
 * 不能把详情页拖垮。
 *
 * 图片与 PDF 直链不去用接口里那几个 OSS 签名地址（30 分钟过期），
 * 而是解析商品详情页拿到 assets.lcsc.com / datasheet.lcsc.com 的稳定地址。
 */
import type { SourceCandidate } from '@shared/sources'

const SEARCH_URL =
  'https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList'
const PRODUCT_URL = (code: string): string =>
  `https://www.lcsc.com/product-detail/${encodeURIComponent(code)}.html`
const VIEWER_URL = (code: string): string =>
  `https://www.lcsc.com/datasheet/${encodeURIComponent(code)}.pdf`

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const SEARCH_TIMEOUT_MS = 8000
const DETAIL_TIMEOUT_MS = 8000
const PAGE_LIMIT = 20

interface RawComponent {
  componentCode?: string
  componentModelEn?: string
  componentBrandEn?: string
  componentSpecificationEn?: string
  lcscGoodsUrl?: string
  componentImageUrl?: string
  dataManualUrl?: string
  dataManualOfficialLink?: string
  stockCount?: number
  initialPrice?: number
  minPurchaseNum?: number
}

interface SearchResponse {
  code?: number
  data?: { componentPageInfo?: { total?: number; list?: RawComponent[] } }
}

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json, text/html;q=0.9, */*;q=0.8',
        ...(init.headers ?? {})
      }
    })
  } finally {
    clearTimeout(timer)
  }
}

/** 型号归一：忽略大小写、空格、连字符、下划线等分隔符 */
export function normalizePart(value: string): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/**
 * 匹配打分。
 * 型号对不上直接判 0——宁可空着让用户手动挑，也不要挂一个错的手册上去。
 */
export function scoreCandidate(
  partNumber: string,
  manufacturer: string | null,
  pkg: string | null,
  candidate: { model: string; brand: string; spec: string | null }
): number {
  const wanted = normalizePart(partNumber)
  const found = normalizePart(candidate.model)
  if (!wanted || !found) return 0

  let score: number
  if (wanted === found) {
    score = 100
  } else if (found.startsWith(wanted) || wanted.startsWith(found)) {
    // 只差尾缀（如 STM32F103C8T6 与 STM32F103C8T6TR），差得越少越可信
    const gap = Math.abs(wanted.length - found.length)
    score = gap <= 2 ? 88 : 76
  } else if (found.includes(wanted) || wanted.includes(found)) {
    score = 66
  } else {
    return 0
  }

  const wantBrand = normalizePart(manufacturer ?? '')
  const foundBrand = normalizePart(candidate.brand)
  if (wantBrand && foundBrand) {
    if (wantBrand === foundBrand) score += 10
    else if (wantBrand.includes(foundBrand) || foundBrand.includes(wantBrand)) score += 5
    // 品牌明确不同通常是国产替代型号，压分避免顶掉原厂
    else score -= 15
  }

  const wantPkg = normalizePart(pkg ?? '')
  if (wantPkg && normalizePart(candidate.spec ?? '').includes(wantPkg)) score += 5

  return Math.max(0, Math.min(100, score))
}

function toCandidate(raw: RawComponent, score: number): SourceCandidate | null {
  const code = (raw.componentCode ?? '').trim()
  if (!code) return null
  const model = (raw.componentModelEn ?? '').trim()
  const stock = typeof raw.stockCount === 'number' ? raw.stockCount : null
  const price = typeof raw.initialPrice === 'number' ? raw.initialPrice : null
  return {
    productCode: code,
    model,
    brand: (raw.componentBrandEn ?? '').trim(),
    spec: (raw.componentSpecificationEn ?? '').trim() || null,
    productUrl: (raw.lcscGoodsUrl ?? '').trim() || PRODUCT_URL(code),
    // 接口里的图是签名地址，很快过期，这里只在上面的稳定地址补不上时兜底用
    imageUrl: null,
    datasheetUrl: (raw.dataManualUrl ?? raw.dataManualOfficialLink ?? '').trim() || VIEWER_URL(code),
    datasheetPdfUrl: null,
    stock,
    price,
    moq: typeof raw.minPurchaseNum === 'number' ? raw.minPurchaseNum : null,
    currency: 'CNY',
    score
  }
}

/** 按型号（必要时带厂商、封装参与打分）检索，按匹配度降序返回 */
export async function search(
  partNumber: string,
  context: { manufacturer: string | null; package: string | null }
): Promise<SourceCandidate[]> {
  const keyword = partNumber.trim()
  if (!keyword) return []

  const response = await request(
    SEARCH_URL,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keyword, currentPage: 1, pageSize: PAGE_LIMIT })
    },
    SEARCH_TIMEOUT_MS
  )
  if (!response.ok) throw new Error(`立创商城检索失败（HTTP ${response.status}）`)

  const payload = (await response.json()) as SearchResponse
  const list = payload?.data?.componentPageInfo?.list
  if (!Array.isArray(list)) return []

  const seen = new Set<string>()
  const out: SourceCandidate[] = []
  for (const raw of list) {
    const score = scoreCandidate(partNumber, context.manufacturer, context.package, {
      model: raw.componentModelEn ?? '',
      brand: raw.componentBrandEn ?? '',
      spec: raw.componentSpecificationEn ?? null
    })
    if (score <= 0) continue
    const candidate = toCandidate(raw, score)
    if (!candidate || seen.has(candidate.productCode)) continue
    seen.add(candidate.productCode)
    out.push(candidate)
  }

  return out.sort((a, b) => b.score - a.score)
}

/** 按编号直接取一个商品（用户手动指定时用，不再走检索） */
export async function byCode(
  code: string,
  context: { partNumber: string; manufacturer: string | null; package: string | null }
): Promise<SourceCandidate | null> {
  const cleaned = code.trim().toUpperCase()
  if (!/^C\d{3,}$/.test(cleaned)) return null

  const response = await request(
    SEARCH_URL,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keyword: cleaned, currentPage: 1, pageSize: 5 })
    },
    SEARCH_TIMEOUT_MS
  )
  if (!response.ok) throw new Error(`立创商城检索失败（HTTP ${response.status}）`)

  const payload = (await response.json()) as SearchResponse
  const hit = (payload?.data?.componentPageInfo?.list ?? []).find(
    (item) => (item.componentCode ?? '').toUpperCase() === cleaned
  )
  if (!hit) return null

  const score = scoreCandidate(context.partNumber, context.manufacturer, context.package, {
    model: hit.componentModelEn ?? '',
    brand: hit.componentBrandEn ?? '',
    spec: hit.componentSpecificationEn ?? null
  })
  const candidate = toCandidate(hit, score)
  if (!candidate) return null
  candidate.score = score
  return candidate
}

/**
 * 从商品详情页取稳定外链：
 * - 商品图：assets.lcsc.com/images/lcsc/900x900/…_front.jpg
 * - 数据手册：datasheet.lcsc.com/datasheet/pdf/<hash>.pdf（真 PDF，非查看页）
 *
 * 取不到就返回 null，调用方保留查看页链接兜底。
 */
export async function enrich(
  code: string
): Promise<{ imageUrl: string | null; datasheetPdfUrl: string | null }> {
  const empty = { imageUrl: null, datasheetPdfUrl: null }
  try {
    const response = await request(
      PRODUCT_URL(code),
      { method: 'GET', headers: { accept: 'text/html' } },
      DETAIL_TIMEOUT_MS
    )
    if (!response.ok) return empty
    const html = await response.text()

    const images = [...html.matchAll(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/g)].map(
      (match) => match[1]
    )
    const imageUrl =
      images.find((url) => /assets\.lcsc\.com\/images\//.test(url)) ?? images[0] ?? null

    const pdf = html.match(/https:\/\/datasheet\.lcsc\.com\/datasheet\/pdf\/[a-f0-9]{32}\.pdf/)

    return {
      imageUrl: imageUrl && /^https:\/\//.test(imageUrl) ? imageUrl : null,
      datasheetPdfUrl: pdf ? pdf[0] : null
    }
  } catch {
    return empty
  }
}

export const LCSC_PRODUCT_URL = PRODUCT_URL
export const LCSC_VIEWER_URL = VIEWER_URL
