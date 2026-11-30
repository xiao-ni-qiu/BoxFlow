/**
 * 立创商城（国内站）数据源。
 *
 * 走的是嘉立创 EDA 专业版在用的商城检索接口：无需鉴权，一次请求就能拿到
 * 编号、型号、品牌、封装、国内现货、人民币阶梯价、商品图与数据手册 PDF。
 * 它不是官方文档承诺的开放接口，所以这里所有失败都必须可降级——查不到、
 * 超时、结构变了都只是「没匹配上」，不能把详情页拖垮。
 *
 * 为什么不走 LCSC 国际站（jlcpcb.com / lcsc.com）：
 * 国际站是美元结算 + 海外仓，库存口径与国内现货能差几个数量级，价格也是美元，
 * 拿来给国内采购参考会误导。这里统一用国内站的 C 编号、人民币价与国内库存。
 *
 * 国内站的搜索页（so.szlcsc.com）有 WAF 挑战，不做绕过；商品页与图床
 * （item.szlcsc.com / alimg.szlcsc.com / atta.szlcsc.com）是直连的。
 */
import type { SourceCandidate } from '@shared/sources'

const SEARCH_URL = 'https://pro.lceda.cn/api/eda/product/search'
/** 商品页用数字 ID，C 编号直接拼会 404 */
const ITEM_URL = (id: number | string): string => `https://item.szlcsc.com/${id}.html`
/** 数据手册存的是站内相对路径，前缀固定在这个附件域名下 */
const ATTACHMENT_ORIGIN = 'https://atta.szlcsc.com'

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const SEARCH_TIMEOUT_MS = 8000
const PAGE_LIMIT = 20

interface RawPriceTier {
  startNumber?: number
  endNumber?: number | null
  price?: number
}

interface RawProduct {
  id?: number
  code?: string
  model?: string
  brandName?: string
  standard?: string
  catalogName?: string
  stockNumber?: string | number
  priceList?: RawPriceTier[]
  image?: string
  pdfFileUrl?: string
  isShowPrice?: boolean
}

interface SearchResponse {
  code?: number
  msg?: string | null
  result?: { productList?: RawProduct[]; total?: number }
}

async function request(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json, text/plain, */*'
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
 * 品牌归一：立创的品牌名是「ST(意法半导体)」这种「英文(中文)」格式，
 * 取括号前的部分做主干，同时保留中文用于包含匹配。
 */
function brandCore(value: string): { core: string; full: string } {
  const upper = (value ?? '').toUpperCase().replace(/（/g, '(')
  const core = upper.split('(')[0].replace(/[^A-Z0-9\u4e00-\u9fa5]/g, '')
  const full = upper.replace(/[^A-Z0-9\u4e00-\u9fa5]/g, '')
  return { core, full }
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

  const want = brandCore(manufacturer ?? '')
  const got = brandCore(candidate.brand)
  if (want.core && got.core) {
    if (want.core === got.core) score += 10
    else if (want.full.includes(got.core) || got.full.includes(want.core)) score += 5
    // 品牌明确不同通常是国产替代型号，压分避免顶掉原厂
    else score -= 15
  }

  const wantPkg = normalizePart(pkg ?? '')
  if (wantPkg && normalizePart(candidate.spec ?? '').includes(wantPkg)) score += 5

  return Math.max(0, Math.min(100, score))
}

function firstPrice(raw: RawProduct): number | null {
  const tiers = (raw.priceList ?? []).filter(
    (tier): tier is RawPriceTier & { price: number } => typeof tier.price === 'number'
  )
  if (tiers.length === 0) return null
  // 阶梯价按起订量升序，第一档就是单件价
  const sorted = [...tiers].sort((a, b) => (a.startNumber ?? 0) - (b.startNumber ?? 0))
  return sorted[0].price
}

function firstImage(raw: RawProduct): string | null {
  // 一个商品可能有多张图，接口用 '<$>' 分隔
  const first = (raw.image ?? '').split('<$>')[0].trim()
  return /^https:\/\//.test(first) ? first : null
}

function datasheetUrl(raw: RawProduct): string | null {
  const path = (raw.pdfFileUrl ?? '').trim()
  if (!path) return null
  if (/^https:\/\//.test(path)) return path
  return `${ATTACHMENT_ORIGIN}${path.startsWith('/') ? '' : '/'}${path}`
}

function toCandidate(raw: RawProduct, score: number): SourceCandidate | null {
  const code = (raw.code ?? '').trim().toUpperCase()
  if (!code) return null

  const stock = Number(raw.stockNumber)
  const pdf = datasheetUrl(raw)
  const id = typeof raw.id === 'number' ? raw.id : null

  return {
    productCode: code,
    model: (raw.model ?? '').trim(),
    brand: (raw.brandName ?? '').trim(),
    spec: (raw.standard ?? '').trim() || null,
    productUrl: id ? ITEM_URL(id) : `https://so.szlcsc.com/global.html?k=${encodeURIComponent(code)}`,
    imageUrl: firstImage(raw),
    datasheetUrl: pdf,
    datasheetPdfUrl: pdf,
    stock: Number.isFinite(stock) ? stock : null,
    price: firstPrice(raw),
    moq: raw.priceList?.[0]?.startNumber ?? null,
    currency: 'CNY',
    score
  }
}

async function fetchList(keyword: string, pageSize: number): Promise<RawProduct[]> {
  const url = `${SEARCH_URL}?keyword=${encodeURIComponent(keyword)}&page=1&pageSize=${pageSize}`
  const response = await request(url, SEARCH_TIMEOUT_MS)
  if (!response.ok) throw new Error(`立创商城检索失败（HTTP ${response.status}）`)

  const payload = (await response.json()) as SearchResponse
  const list = payload?.result?.productList
  if (!Array.isArray(list)) return []
  return list
}

/** 按型号（必要时带厂商、封装参与打分）检索，按匹配度降序返回 */
export async function search(
  partNumber: string,
  context: { manufacturer: string | null; package: string | null }
): Promise<SourceCandidate[]> {
  const keyword = partNumber.trim()
  if (!keyword) return []

  const list = await fetchList(keyword, PAGE_LIMIT)

  const seen = new Set<string>()
  const out: SourceCandidate[] = []
  for (const raw of list) {
    const score = scoreCandidate(partNumber, context.manufacturer, context.package, {
      model: raw.model ?? '',
      brand: raw.brandName ?? '',
      spec: raw.standard ?? null
    })
    if (score <= 0) continue
    const candidate = toCandidate(raw, score)
    if (!candidate || seen.has(candidate.productCode)) continue
    seen.add(candidate.productCode)
    out.push(candidate)
  }

  // 分数相同时，型号与物料完全一致的那个排前面：
  // 带尾缀的衍生型号（STM32F103C8T6TR）拿到同样的加分后不能顶掉本体
  const wanted = normalizePart(partNumber)
  const exact = (candidate: SourceCandidate): number =>
    normalizePart(candidate.model) === wanted ? 1 : 0
  return out.sort((a, b) => b.score - a.score || exact(b) - exact(a))
}

/** 按编号直接取一个商品（用户手动指定时用，不再走检索） */
export async function byCode(
  code: string,
  context: { partNumber: string; manufacturer: string | null; package: string | null }
): Promise<SourceCandidate | null> {
  const cleaned = code.trim().toUpperCase()
  if (!/^C\d{3,}$/.test(cleaned)) return null

  const list = await fetchList(cleaned, 5)
  const hit = list.find((item) => (item.code ?? '').trim().toUpperCase() === cleaned)
  if (!hit) return null

  const score = scoreCandidate(context.partNumber, context.manufacturer, context.package, {
    model: hit.model ?? '',
    brand: hit.brandName ?? '',
    spec: hit.standard ?? null
  })
  const candidate = toCandidate(hit, score)
  if (!candidate) return null
  candidate.score = score
  return candidate
}
