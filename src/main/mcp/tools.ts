import { ZodError } from 'zod'
import { componentsService } from '../modules/components/service'
import { movementsService } from '../modules/movements/service'
import { suppliersService } from '../modules/suppliers/service'
import { locationsService } from '../modules/locations/service'
import { bomService } from '../modules/bom/service'
import { sourcesService } from '../modules/sources/service'
import { cacheService } from '../modules/cache/service'
import { componentsRepo } from '../modules/components/repository'
import { suppliersRepo } from '../modules/suppliers/repository'
import { AppError } from '../errors'
import type { BomLineInput, BomLine } from '@shared/bom'
import type { CacheKey } from '@shared/cache'
import type { Component, Movement, Supplier } from '@shared/types'
import {
  ALL_CATEGORIES,
  PACKAGINGS,
  UNITS,
  MOVEMENT_LABELS,
  KIND_META,
  KIND_OPTIONS,
  ITEM_KINDS,
  normalizeKind
} from '@shared/constants'
import {
  errorResult,
  textResult,
  type ToolDefinition,
  type ToolResult
} from './protocol'

/** 一次工具调用可用的上下文 */
export interface ToolContext {
  /** 客户端标识，例如 workbuddy / codex / doubao，内置助手用 assistant */
  client: string
  /** 流水里的来源通道：外部 AI 客户端走 mcp，内置助手走 ai */
  channel?: 'mcp' | 'ai'
}

/** 记录到流水 operator 字段的来源标签 */
export function operatorTag(ctx: ToolContext): string {
  const name = (ctx.client || 'mcp').replace(/[^\w.-]/g, '').slice(0, 24)
  return `${ctx.channel ?? 'mcp'}:${name || 'unknown'}`
}

function humanizeError(err: unknown): ToolResult {
  if (err instanceof ZodError) {
    const detail = err.issues
      .map((i) => `${i.path.join('.') || '参数'}: ${i.message}`)
      .join('；')
    return errorResult(`参数校验失败 —— ${detail}`, 'VALIDATION_FAILED')
  }
  if (err instanceof AppError) {
    return errorResult(err.message, err.code)
  }
  if (err instanceof Error) {
    return errorResult(err.message, 'INTERNAL_ERROR')
  }
  return errorResult('未知错误', 'INTERNAL_ERROR')
}

/** 把内部记录裁成对模型友好的精简对象，避免一次吐回几十个字段 */
function briefComponent(c: Component) {
  return {
    id: c.id,
    kind: KIND_META[c.kind].label,
    partNumber: c.partNumber,
    manufacturer: c.manufacturer || null,
    category: c.category,
    package: c.package,
    /** 误差范围，例如 ±1% / ±20ppm */
    tolerance: c.tolerance,
    quantity: c.quantity,
    unit: c.unit,
    safetyStock: c.safetyStock,
    location: c.locationFullCode,
    supplier: c.supplierName,
    imageUrl: c.imageUrl,
    unitPrice: c.unitPrice,
    lowStock: c.quantity <= c.safetyStock,
    status: c.status
  }
}

function briefMovement(m: Movement) {
  return {
    id: m.id,
    type: MOVEMENT_LABELS[m.type] ?? m.type,
    partNumber: m.partNumber,
    change: m.quantity,
    before: m.beforeQty,
    after: m.afterQty,
    operator: m.operator,
    note: m.note,
    at: m.occurredAt
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const BOM_STATE_LABELS: Record<string, string> = {
  ok: '齐套',
  short: '库存不够',
  missing: '库存里没有',
  ambiguous: '同型号多封装待确认'
}

function briefBomLine(line: BomLine) {
  return {
    row: line.row,
    partNumber: line.partNumber,
    manufacturer: line.manufacturer || null,
    package: line.package || null,
    reference: line.reference || null,
    required: line.required,
    available: line.available,
    shortage: line.shortage,
    unit: line.unit,
    state: line.state,
    stateLabel: BOM_STATE_LABELS[line.state] ?? line.state,
    matchedPart: line.matchedPart,
    componentId: line.componentId,
    location: line.locationCode,
    candidates: line.candidates.slice(0, 3).map((item) => ({
      partNumber: item.partNumber,
      manufacturer: item.manufacturer || null,
      package: item.package,
      quantity: item.quantity,
      location: item.locationCode,
      unitPrice: item.unitPrice
    }))
  }
}

/**
 * 按 id 或型号定位元器件。
 * AI 客户端通常只知道型号，所以这里必须支持按型号模糊命中。
 */
function resolveComponent(args: {
  componentId?: string
  partNumber?: string
  manufacturer?: string
}): Component | null {
  if (args.componentId) {
    const byId = componentsRepo.get(args.componentId)
    if (byId) return byId
  }
  const part = (args.partNumber ?? '').trim()
  if (!part) return null

  const exact = findAnyByPart(part, args.manufacturer)
  if (exact) return exact

  // 型号可能带大小写差异或前后缀，退化为检索：优先在在用物料里找
  const lower = part.toLowerCase()
  const candidates = componentsRepo.list({ q: part, pageSize: 30, status: 'all' })
  const active = candidates.items.filter((c) => c.status === 'active')
  const pool = active.length ? active : candidates.items
  return pool.find((c) => c.partNumber.toLowerCase().startsWith(lower)) ?? pool[0] ?? null
}

function requireComponent(args: {
  componentId?: string
  partNumber?: string
  manufacturer?: string
}): Component {
  const found = resolveComponent(args)
  if (!found) {
    throw new AppError(
      'COMPONENT_NOT_FOUND',
      `找不到元器件${args.partNumber ? `「${args.partNumber}」` : ''}，请先用 add_stock 建档或确认型号`
    )
  }
  if (found.status !== 'active') {
    throw new AppError(
      'COMPONENT_NOT_FOUND',
      `元器件「${found.partNumber}」已归档，请先用 archive_component（restore=true）恢复`
    )
  }
  return found
}

/**
 * 精确查找型号，包含已归档记录。
 * 入库时必须能看到归档物料，否则会撞上"型号已存在"的重复校验。
 */
function findAnyByPart(partNumber: string, manufacturer?: string): Component | null {
  const maker = (manufacturer ?? '').trim()
  if (maker) {
    const exact = componentsRepo.findByPart(partNumber, maker)
    if (exact) return exact
  }
  const lower = partNumber.toLowerCase()
  const page = componentsRepo.list({ q: partNumber, status: 'all', pageSize: 30 })
  return page.items.find((c) => c.partNumber.toLowerCase() === lower) ?? null
}

function resolveSupplier(name?: string, id?: string): Supplier | null {  if (id) {
    const byId = suppliersRepo.get(id)
    if (byId) return byId
  }
  const key = (name ?? '').trim()
  if (!key) return null
  const direct = suppliersRepo.findByName(key)
  if (direct) return direct
  const list = suppliersRepo.list({ q: key, pageSize: 10 })
  return list.items[0] ?? null
}

/** 档案类字段：入库时顺手补齐，不影响数量 */
const PROFILE_KEYS = [
  'manufacturer',
  'category',
  'package',
  'description',
  'tolerance',
  'dateCode',
  'packaging',
  'unitPrice',
  'moq',
  'msl',
  'rohs',
  'tags',
  'note',
  'imageUrl'
] as const

function hasProfileFields(args: Record<string, unknown>): boolean {
  return PROFILE_KEYS.some((key) => {
    const value = args[key]
    return value !== undefined && value !== null && value !== ''
  })
}

function profilePatch(args: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const key of PROFILE_KEYS) {
    const value = args[key]
    if (value === undefined || value === null || value === '') continue
    patch[key] = value
  }
  return patch
}

const str = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'string',
  description,
  ...extra
})
const num = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'number',
  description,
  ...extra
})

/* ------------------------------------------------------------------ */
/* 工具定义                                                            */
/* ------------------------------------------------------------------ */

export const TOOLS: ToolDefinition[] = [
  {
    name: 'add_stock',
    title: '入库（自动建档）',
    description:
      '把物料加入库存（电子元器件 / 开发板 / 电子模块 / 五金 / 耗材 / 工具 / 余料，用 kind 指定大类）。' +
      '若该型号尚不存在会自动建档，因此这是"快速添加库存"的首选工具。返回操作后的库存数量。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('元器件型号，例如 STM32F103C8T6'),
        quantity: num('入库数量，必须大于 0'),
        kind: str('物料大类（选填，默认电子元器件）', {
          enum: KIND_OPTIONS.map((item) => item.label)
        }),
        manufacturer: str('厂商，例如 ST（选填，但同名型号需要靠它区分）'),
        locationCode: str('存放位置编码，例如 A-01-03。位置不存在时会自动创建（选填）'),
        unit: str('单位，默认"个"', { enum: UNITS }),
        unitPrice: num('单价（选填）'),
        category: str('分类（选填）', { enum: ALL_CATEGORIES }),
        package: str('封装，例如 LQFP-48（选填）'),
        tolerance: str('误差范围 / 容差，例如 ±1%、±10%、±20ppm（选填）'),
        description: str('物料描述（选填）'),
        supplierName: str('供应商名称（选填）'),
        note: str('备注（选填）'),
        dateCode: str('生产批次 / 年份周次，例如 2418（选填）'),
        packaging: str('包装形式（选填）', { enum: PACKAGINGS }),
        moq: num('最小起订量（选填）'),
        msl: num('湿敏等级 1-6（选填）'),
        rohs: { type: 'boolean', description: '是否无铅 / 符合 RoHS（选填）' },
        tags: str('标签，逗号分隔（选填）'),
        imageUrl: str('商品照片外链，需以 http(s) 开头（选填）')
      },
      required: ['partNumber', 'quantity']
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'remove_stock',
    title: '出库',
    description: '从库存中扣减数量。库存不足时会报错并告知当前可用数量，不会产生负库存。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('元器件型号'),
        componentId: str('元器件 id（与 partNumber 二选一，优先使用）'),
        quantity: num('出库数量，必须大于 0'),
        projectRef: str('领用项目 / 工单号（选填）'),
        note: str('备注（选填）')
      },
      required: ['quantity']
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
  },
  {
    name: 'set_stock',
    title: '盘点',
    description: '直接把库存数量改为指定值（用于盘点纠偏）。与当前库存相同时会报错提示无需调整。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('元器件型号'),
        componentId: str('元器件 id（与 partNumber 二选一，优先使用）'),
        quantity: num('盘点后的实际数量'),
        note: str('盘点说明（选填）')
      },
      required: ['quantity']
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  },
  {
    name: 'bulk_add_stock',
    title: '批量入库',
    description:
      '一次提交多条入库记录，适合把一份到货清单整批录入。每条记录独立成败，返回逐条结果。',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '入库条目列表',
          items: {
            type: 'object',
            properties: {
              partNumber: str('型号'),
              quantity: num('数量'),
              manufacturer: str('厂商（选填）'),
              locationCode: str('位置编码（选填）'),
              unit: str('单位（选填）'),
              unitPrice: num('单价（选填）'),
              package: str('封装（选填）'),
              tolerance: str('误差范围 / 容差（选填）'),
              note: str('备注（选填）')
            },
            required: ['partNumber', 'quantity']
          }
        },
        supplierName: str('统一供应商名称（选填，会被每条记录继承）'),
        kind: str('统一大类（选填，会被每条记录继承）', {
          enum: KIND_OPTIONS.map((item) => item.label)
        }),
        note: str('整批备注（选填）')
      },
      required: ['items']
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'search_components',
    title: '搜索物料',
    description:
      '按关键词/大类/分类/厂商/位置等条件检索库存。关键词会同时匹配型号、厂商、描述和标签。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: str('搜索关键词（选填）'),
        kind: str('按大类过滤（选填）', {
          enum: KIND_OPTIONS.map((item) => item.label)
        }),
        manufacturer: str('按厂商过滤（选填）'),
        category: str('按分类过滤（选填）', { enum: ALL_CATEGORIES }),
        locationCode: str('按位置编码过滤（选填）'),
        lowStockOnly: { type: 'boolean', description: '只看低于安全库存的（选填）' },
        includeArchived: { type: 'boolean', description: '是否包含已归档物料（选填，默认否）' },
        limit: num('返回条数，默认 20，最大 100')
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'get_component',
    title: '元器件详情',
    description:
      '获取单个元器件的完整信息（含误差范围、批次、湿敏等级等），并附带最近的出入库流水。' +
      '若之前检索过立创商城，还会带上缓存的商品编码、实时价格与数据手册链接（不联网，要刷新请用 get_component_sources）。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('型号'),
        componentId: str('元器件 id（优先）'),
        manufacturer: str('厂商，用于同名型号消歧（选填）'),
        movementLimit: num('附带流水条数，默认 10'),
        includeSource: { type: 'boolean', description: '是否附带商城资料缓存（选填，默认是）' }
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'list_low_stock',
    title: '低库存清单',
    description: '列出库存低于（或等于）安全库存的物料，按缺口从大到小排序，可按大类过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: num('返回条数，默认 20'),
        kind: str('只看某个大类（选填）', {
          enum: KIND_OPTIONS.map((item) => item.label)
        })
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'list_movements',
    title: '出入库流水',
    description: '查询最近的出入库/盘点记录，可按型号或操作来源（界面操作 / AI 操作）过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('只看某个型号（选填）'),
        type: { type: 'string', enum: ['in', 'out', 'adjust', 'init'], description: '按类型过滤（选填）' },
        source: {
          type: 'string',
          enum: ['all', 'local', 'ai'],
          description: 'local=界面操作，ai=AI 操作，默认 all'
        },
        limit: num('返回条数，默认 20，最大 100')
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'list_suppliers',
    title: '供应商列表',
    description: '列出供应商，可按名称/联系人关键词检索。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: str('关键词（选填）'),
        limit: num('返回条数，默认 30')
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'add_supplier',
    title: '新建供应商',
    description: '新增一家供应商档案。名称重复时会报错。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('供应商名称'),
        shortName: str('简称（选填）'),
        contactName: str('联系人（选填）'),
        phone: str('电话（选填）'),
        email: str('邮箱（选填）'),
        address: str('地址（选填）'),
        paymentTerms: str('账期，例如 月结 30 天（选填）'),
        note: str('备注（选填）')
      },
      required: ['name']
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: 'list_locations',
    title: '库位列表',
    description: '列出全部库位编码、名称、类型与备注，可用于确认物料该放哪里。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'get_stats',
    title: '库存概览',
    description:
      '返回 SKU 数、总数量、低库存数量、今日流水笔数等汇总指标，并按大类（元器件/开发板/模块/五金/耗材/工具/余料）分解。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'archive_component',
    title: '归档 / 恢复元器件',
    description:
      '归档不再使用的元器件（不删除数据，可随时恢复）。归档后默认不出现在检索结果中。把 restore 设为 true 可恢复。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('元器件型号'),
        componentId: str('元器件 id（优先）'),
        manufacturer: str('厂商，用于同名型号消歧（选填）'),
        restore: { type: 'boolean', description: '传 true 表示恢复归档（默认 false，即归档）' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  },
  {
    name: 'update_component',
    title: '修改元器件信息',
    description:
      '修改元器件档案字段（型号、厂商、分类、封装、准确容差、位置、安全库存、单价等）。不用于调整数量，改数量请用 set_stock / add_stock / remove_stock。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('要修改的元器件型号'),
        componentId: str('元器件 id（优先）'),
        setPartNumber: str('新的型号（选填）'),
        kind: str('调整到另一个大类（选填）', {
          enum: KIND_OPTIONS.map((item) => item.label)
        }),
        manufacturer: str('新厂商（选填）'),
        category: str('新分类（选填）', { enum: ALL_CATEGORIES }),
        package: str('新封装（选填）'),
        tolerance: str('新误差范围 / 容差，例如 ±1%（选填）'),
        description: str('新描述（选填）'),
        locationCode: str('新位置编码（选填）'),
        safetyStock: num('新安全库存（选填）'),
        unitPrice: num('新单价（选填）'),
        unit: str('新单位（选填）', { enum: UNITS }),
        dateCode: str('新批次（选填）'),
        packaging: str('包装形式（选填）', { enum: PACKAGINGS }),
        moq: num('最小起订量（选填）'),
        msl: num('湿敏等级 1-6（选填）'),
        rohs: { type: 'boolean', description: '是否无铅 / 符合 RoHS（选填）' },
        tags: str('标签，逗号分隔（选填）'),
        note: str('备注（选填）'),
        imageUrl: str('商品照片外链，需以 http(s) 开头（选填）')
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: 'check_bom',
    title: 'BOM 库存核验',
    description:
      '把一份 BOM 逐行跟本地库存比对，告诉你这一版能不能马上投产、缺哪几颗料、各缺多少。' +
      '每行返回状态：ok=齐套 / short=库存不够 / missing=库存里没有 / ambiguous=同型号多封装待确认，' +
      '并附命中物料、库位、单价和最多 3 个相近候选。' +
      '直接把识别到的 BOM 行传给 lines 即可（推荐）；若 BOM 在本机，也可以传 filePath 由程序自动识别表头。' +
      '同一"型号+厂商+封装"的重复行会自动合并累加。',
    inputSchema: {
      type: 'object',
      properties: {
        lines: {
          type: 'array',
          description: 'BOM 行列表',
          items: {
            type: 'object',
            properties: {
              partNumber: str('型号 / 料号'),
              quantity: num('单机用量或需求总数，必须大于 0'),
              manufacturer: str('厂商（选填，同名型号靠它消歧）'),
              package: str('封装（选填，同型号多封装时务必填）'),
              reference: str('位号（选填，用于回表核对）')
            },
            required: ['partNumber', 'quantity']
          }
        },
        filePath: str('本机 BOM 文件路径（.xlsx/.xls/.csv）。传了它就不需要 lines（选填）'),
        fileName: str('结果里显示的文件名（选填）'),
        onlyProblems: {
          type: 'boolean',
          description: '只返回缺料 / 无此料 / 待确认的行，长 BOM 时建议开启（选填，默认 false）'
        }
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'recommend_alternatives',
    title: '缺料替代方案',
    description:
      '针对 BOM 里缺料或无此料的条目，结合本地库存和已配置的 AI 模型给出可替代型号建议，' +
      '每条含一句结论 + 最多 3 个替代方案（标明是库内现货还是需要采购、注意事项）。' +
      '这是 BOM 核验后的第二步：先用 check_bom 找出缺口，再把缺口行传进来。' +
      '会调用模型，可能耗时数十秒；没配置模型时自动降级为本地相近物料候选，并在 note 里说明原因。',
    inputSchema: {
      type: 'object',
      properties: {
        lines: {
          type: 'array',
          description: '需要替代建议的缺料条目',
          items: {
            type: 'object',
            properties: {
              partNumber: str('原型号'),
              manufacturer: str('厂商（选填）'),
              package: str('封装（选填，决定能不能直接焊上）'),
              required: num('BOM 需求数量'),
              shortage: num('缺口数量')
            },
            required: ['partNumber']
          }
        }
      },
      required: ['lines']
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'get_component_sources',
    title: '商城资料（立创商城）',
    description:
      '查物料在国内立创商城的商品资料：商品编号（C 开头）、中文品牌、规格、实时价格、国内库存、' +
      '商品图与数据手册 PDF 直链。默认只读本地缓存（很快）；refresh=true 会重新联网检索。' +
      '型号能沾边但不确定时返回 state=ambiguous 与候选列表，让用户拍板，不自动绑定。' +
      'downloadDatasheet=true 会把 PDF 存到本机数据目录并返回路径。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('型号'),
        componentId: str('元器件 id（优先）'),
        manufacturer: str('厂商，用于同名型号消歧（选填）'),
        refresh: { type: 'boolean', description: '强制联网重新检索（选填，默认读缓存）' },
        downloadDatasheet: { type: 'boolean', description: '顺带下载数据手册到本地（选填）' }
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'list_catalog',
    title: '可选值字典',
    description:
      '返回本程序支持的物料大类、每个大类的分类/单位/包装形式/字段叫法，以及流水类型与状态取值。' +
      '不确定 kind、category、unit 该填什么时先调这个，避免因为枚举值猜错而报参数错误。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'create_location',
    title: '新建库位',
    description:
      '新建一个库位（房间 / 货架 / 层 / 盒）。编码重复会报错。父级用 parentCode 指定，' +
      '例如父级为 A-01、自身编码 03，最终库位编码为 A-01-03。',
    inputSchema: {
      type: 'object',
      properties: {
        code: str('库位编码，例如 03'),
        name: str('库位名称（选填）'),
        parentCode: str('父级库位完整编码，例如 A-01（选填，填了会自动拼成 A-01-03）'),
        kind: {
          type: 'string',
          enum: ['room', 'rack', 'layer', 'box'],
          description: '层级类型：房间/货架/层/盒，默认 box'
        },
        capacity: num('容量（选填）'),
        note: str('备注（选填）')
      },
      required: ['code']
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'update_supplier',
    title: '修改供应商',
    description: '按名称或 id 修改供应商档案（联系人、电话、账期、等级等）。只传要改的字段。',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('要修改的供应商名称'),
        supplierId: str('供应商 id（优先）'),
        setName: str('新的名称（选填）'),
        shortName: str('简称（选填）'),
        contactName: str('联系人（选填）'),
        phone: str('电话（选填）'),
        email: str('邮箱（选填）'),
        address: str('地址（选填）'),
        website: str('网址（选填）'),
        paymentTerms: str('账期（选填）'),
        level: num('等级 1-5（选填）'),
        tags: str('标签，逗号分隔（选填）'),
        note: str('备注（选填）')
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: 'delete_component',
    title: '彻底删除物料',
    description:
      '永久删除一条物料及其出入库流水，不可恢复。仅用于录错的脏数据；正常停用请用 archive_component。' +
      '首次调用（不带 confirm）只返回将要连带删除的流水与附件数量，确认无误后再带 confirm=true 调用。',
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: str('型号'),
        componentId: str('元器件 id（优先）'),
        manufacturer: str('厂商，用于同名型号消歧（选填）'),
        confirm: { type: 'boolean', description: '确认删除，必须显式传 true 才真正执行' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  },
  {
    name: 'cache_overview',
    title: '缓存占用',
    description:
      '查看可清理的缓存占用：商城资料快照、已下载的数据手册、AI 对话记录、运行日志，各自条数与字节数。' +
      '注意这里不含物料、供应商、流水等业务数据。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'clear_cache',
    title: '清理缓存',
    description:
      '按类别清理缓存，keys 可多选：sources=商城资料快照、datasheets=已下载的数据手册、ai=AI 对话记录、logs=运行日志。' +
      '只删缓存不动库存数据；ai 类清掉后历史会话不可恢复。返回释放的字节数与清理后的占用。',
    inputSchema: {
      type: 'object',
      properties: {
        keys: {
          type: 'array',
          description: '要清理的类别',
          items: { type: 'string', enum: ['sources', 'datasheets', 'ai', 'logs'] }
        }
      },
      required: ['keys']
    },
    annotations: { readOnlyHint: false, destructiveHint: true }
  }
]

/* ------------------------------------------------------------------ */
/* 工具实现                                                            */
/* ------------------------------------------------------------------ */

type Handler = (
  args: Record<string, unknown>,
  ctx: ToolContext
) => ToolResult | Promise<ToolResult>

const handlerMap: Record<string, Handler> = {
  add_stock(args, ctx) {
    const partNumber = String(args.partNumber ?? '').trim()
    const quantity = Number(args.quantity ?? 0)
    if (!partNumber) return errorResult('缺少 partNumber', 'VALIDATION_FAILED')
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return errorResult('quantity 必须是大于 0 的数字', 'VALIDATION_FAILED')
    }

    const manufacturer = String(args.manufacturer ?? '').trim()
    const existing = findAnyByPart(partNumber, manufacturer)

    const supplier = resolveSupplier(
      args.supplierName ? String(args.supplierName) : undefined
    )

    let component: Component
    let created = false
    let reactivated = false

    if (existing) {
      if (existing.status !== 'active') {
        // 收到了已归档的料，说明重新启用了它
        componentsService.restore(existing.id)
        reactivated = true
      }
      component = componentsRepo.get(existing.id)!
    } else {
      component = componentsService.create({
        kind: args.kind ? normalizeKind(args.kind) : undefined,
        partNumber,
        manufacturer,
        category: args.category ? String(args.category) : null,
        package: args.package ? String(args.package) : null,
        description: args.description ? String(args.description) : null,
        tolerance: args.tolerance ? String(args.tolerance) : null,
        dateCode: args.dateCode ? String(args.dateCode) : null,
        packaging: args.packaging ? String(args.packaging) : null,
        quantity: 0,
        unit: args.unit ? String(args.unit) : '个',
        safetyStock: 0,
        unitPrice: args.unitPrice === undefined ? null : Number(args.unitPrice),
        moq: args.moq === undefined ? 0 : Number(args.moq),
        msl: args.msl === undefined ? null : Number(args.msl),
        rohs: typeof args.rohs === 'boolean' ? args.rohs : null,
        tags: args.tags ? String(args.tags) : null,
        locationCode: args.locationCode ? String(args.locationCode) : null,
        supplierId: supplier?.id ?? null,
        note: args.note ? String(args.note) : null,
        imageUrl: args.imageUrl ? String(args.imageUrl) : null
      })
      created = true
    }

    // 已存在的料补齐新字段：容差、包装、批次这类信息第三方常常后补
    if (!created && hasProfileFields(args)) {
      const patch = profilePatch(args)
      if (Object.keys(patch).length) {
        try {
          componentsService.update(component.id, patch)
        } catch {
          /* 补字段失败不影响入库本身 */
        }
      }
    }

    const result = movementsService.create({
      componentId: component.id,
      type: 'in',
      quantity,
      unitPrice: args.unitPrice === undefined ? null : Number(args.unitPrice),
      supplierId: supplier?.id ?? null,
      operator: operatorTag(ctx),
      note: args.note ? String(args.note) : null
    })

    const after = componentsRepo.get(component.id)!

    return textResult({
      ok: true,
      created,
      reactivated,
      component: briefComponent(after),
      change: `+${quantity}`,
      before: result.quantity - quantity,
      after: result.quantity,
      message: created
        ? `已新建物料 ${after.partNumber} 并入库 ${quantity} ${after.unit}`
        : reactivated
          ? `${after.partNumber} 原为归档状态，已恢复并入库 ${quantity} ${after.unit}，现有 ${result.quantity} ${after.unit}`
          : `${after.partNumber} 入库 ${quantity} ${after.unit}，现有 ${result.quantity} ${after.unit}`
    })
  },

  remove_stock(args, ctx) {
    const quantity = Number(args.quantity ?? 0)
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return errorResult('quantity 必须是大于 0 的数字', 'VALIDATION_FAILED')
    }
    const component = requireComponent({
      componentId: args.componentId ? String(args.componentId) : undefined,
      partNumber: args.partNumber ? String(args.partNumber) : undefined
    })

    const result = movementsService.create({
      componentId: component.id,
      type: 'out',
      quantity,
      projectRef: args.projectRef ? String(args.projectRef) : null,
      operator: operatorTag(ctx),
      note: args.note ? String(args.note) : null
    })

    return textResult({
      ok: true,
      partNumber: component.partNumber,
      change: `-${quantity}`,
      before: result.quantity + quantity,
      after: result.quantity,
      message: `${component.partNumber} 出库 ${quantity} ${component.unit}，剩余 ${result.quantity} ${component.unit}`
    })
  },

  set_stock(args, ctx) {
    const quantity = Number(args.quantity ?? NaN)
    if (!Number.isFinite(quantity) || quantity < 0) {
      return errorResult('quantity 必须是不小于 0 的数字', 'VALIDATION_FAILED')
    }
    const component = requireComponent({
      componentId: args.componentId ? String(args.componentId) : undefined,
      partNumber: args.partNumber ? String(args.partNumber) : undefined
    })

    const result = movementsService.create({
      componentId: component.id,
      type: 'adjust',
      quantity,
      operator: operatorTag(ctx),
      note: args.note ? String(args.note) : 'AI 盘点调整'
    })

    return textResult({
      ok: true,
      partNumber: component.partNumber,
      before: component.quantity,
      after: result.quantity,
      message: `${component.partNumber} 盘点：${component.quantity} → ${result.quantity} ${component.unit}`
    })
  },

  async bulk_add_stock(args, ctx) {
    const items = Array.isArray(args.items) ? args.items : []
    if (!items.length) return errorResult('items 不能为空', 'VALIDATION_FAILED')
    if (items.length > 200) return errorResult('单次最多 200 条', 'VALIDATION_FAILED')

    const supplierName = args.supplierName ? String(args.supplierName) : undefined
    const batchKind = args.kind ? String(args.kind) : undefined
    const batchNote = args.note ? String(args.note) : undefined

    const results: Array<Record<string, unknown>> = []
    let okCount = 0

    for (const raw of items) {
      const item = (raw ?? {}) as Record<string, unknown>
      try {
        const r = await handlerMap.add_stock(
          {
            ...item,
            supplierName: item.supplierName ?? supplierName,
            kind: item.kind ?? batchKind,
            note: item.note ?? batchNote
          },
          ctx
        )
        results.push({
          partNumber: item.partNumber,
          ok: !r.isError,
          detail: r.structuredContent?.message ?? r.content[0]?.text ?? ''
        })
        if (!r.isError) okCount += 1
      } catch (err) {
        const failed = humanizeError(err)
        results.push({
          partNumber: item.partNumber,
          ok: false,
          detail: failed.content[0]?.text ?? '失败'
        })
      }
    }

    return textResult({
      ok: true,
      total: items.length,
      succeeded: okCount,
      failed: items.length - okCount,
      results
    })
  },

  search_components(args) {
    const limit = Math.min(Math.max(Number(args.limit ?? 20) || 20, 1), 100)
    const page = componentsRepo.list({
      q: args.keyword ? String(args.keyword) : undefined,
      kind: args.kind ? normalizeKind(args.kind) : undefined,
      manufacturer: args.manufacturer ? String(args.manufacturer) : undefined,
      category: args.category ? String(args.category) : undefined,
      locationCode: args.locationCode ? String(args.locationCode) : undefined,
      lowStock: args.lowStockOnly ? true : undefined,
      status: args.includeArchived ? 'all' : 'active',
      pageSize: limit,
      page: 1
    })

    return textResult({
      total: page.total,
      returned: page.items.length,
      items: page.items.map(briefComponent)
    })
  },

  get_component(args) {
    const component = requireComponent({
      componentId: args.componentId ? String(args.componentId) : undefined,
      partNumber: args.partNumber ? String(args.partNumber) : undefined,
      manufacturer: args.manufacturer ? String(args.manufacturer) : undefined
    })
    const limit = Math.min(Math.max(Number(args.movementLimit ?? 10) || 10, 0), 50)
    const movements =
      limit > 0 ? movementsService.forComponent(component.id, limit).map(briefMovement) : []

    let source: Record<string, unknown> | null = null
    if (args.includeSource !== false) {
      const cached = sourcesService.get(component.id)
      if (cached) {
        source = {
          source: cached.sourceLabel,
          productCode: cached.productCode,
          model: cached.model,
          brand: cached.brand,
          spec: cached.spec,
          stock: cached.stock,
          price: cached.price,
          currency: cached.currency,
          productUrl: cached.productUrl,
          imageUrl: cached.imageUrl,
          datasheetUrl: cached.datasheetUrl,
          fetchedAt: cached.fetchedAt,
          stale: cached.stale
        }
      }
    }

    return textResult({
      ...component,
      lowStock: component.quantity <= component.safetyStock,
      recentMovements: movements,
      source
    })
  },

  list_low_stock(args) {
    const limit = Math.min(Math.max(Number(args.limit ?? 20) || 20, 1), 100)
    const kind = args.kind ? normalizeKind(args.kind) : undefined
    const items = componentsService.lowStock(limit, kind)
    return textResult({
      count: items.length,
      kind: kind ? KIND_META[kind].label : null,
      items: items.map((c) => ({
        ...briefComponent(c),
        shortage: Math.max(c.safetyStock - c.quantity, 0)
      }))
    })
  },

  list_movements(args) {
    const limit = Math.min(Math.max(Number(args.limit ?? 20) || 20, 1), 100)
    let componentId: string | undefined

    if (args.partNumber) {
      const found = resolveComponent({ partNumber: String(args.partNumber) })
      if (!found) {
        return textResult({ total: 0, items: [], note: '未找到该型号' })
      }
      componentId = found.id
    }

    const page = movementsService.list({
      componentId,
      type: args.type ? String(args.type) : undefined,
      source: (args.source as 'all' | 'local' | 'ai' | undefined) ?? 'all',
      pageSize: limit,
      page: 1
    })

    return textResult({
      total: page.total,
      returned: page.items.length,
      items: page.items.map(briefMovement)
    })
  },

  list_suppliers(args) {
    const limit = Math.min(Math.max(Number(args.limit ?? 30) || 30, 1), 100)
    const page = suppliersService.list({
      q: args.keyword ? String(args.keyword) : undefined,
      pageSize: limit,
      page: 1
    })
    return textResult({
      total: page.total,
      items: page.items.map((s) => ({
        id: s.id,
        name: s.name,
        shortName: s.shortName,
        contact: s.contactName,
        phone: s.phone,
        email: s.email,
        paymentTerms: s.paymentTerms,
        level: s.level,
        componentCount: s.componentCount,
        totalQuantity: s.totalQuantity
      }))
    })
  },

  add_supplier(args) {
    const supplier = suppliersService.create({
      name: String(args.name ?? '').trim(),
      shortName: args.shortName ?? null,
      contactName: args.contactName ?? null,
      phone: args.phone ?? null,
      email: args.email ?? null,
      address: args.address ?? null,
      paymentTerms: args.paymentTerms ?? null,
      note: args.note ?? null
    })
    return textResult({ ok: true, supplier, message: `已新增供应商「${supplier.name}」` })
  },

  list_locations() {
    const flat = locationsService.flat()
    return textResult({
      count: flat.length,
      items: flat
        .map((l) => ({
          code: l.fullCode,
          name: l.name,
          kind: l.kind,
          note: l.note ?? undefined
        }))
        .sort((a, b) => a.code.localeCompare(b.code))
    })
  },

  get_stats() {
    const base = componentsService.stats()
    const byKind = componentsRepo
      .statsByKind()
      .map((row) => ({
        kind: KIND_META[row.kind as keyof typeof KIND_META]?.label ?? row.kind,
        skuCount: row.skuCount,
        totalQuantity: row.totalQuantity,
        lowStockCount: row.lowStockCount
      }))
      .sort((a, b) => b.skuCount - a.skuCount)
    return textResult({
      skuCount: base.skuCount,
      totalQuantity: base.totalQuantity,
      lowStockCount: base.lowStockCount,
      movementsToday: base.movementsToday,
      supplierCount: base.supplierCount,
      locationCount: base.locationCount,
      byKind
    })
  },

  archive_component(args) {
    // 这里用 resolveComponent 而不是 requireComponent：归档中的物料也要能再次归档/恢复，
    // 否则这个操作就不满足幂等。
    const component = resolveComponent({
      componentId: args.componentId ? String(args.componentId) : undefined,
      partNumber: args.partNumber ? String(args.partNumber) : undefined,
      manufacturer: args.manufacturer ? String(args.manufacturer) : undefined
    })

    if (!component) {
      throw new AppError(
        'COMPONENT_NOT_FOUND',
        `找不到元器件${args.partNumber ? `「${args.partNumber}」` : ''}`
      )
    }

    const restore = args.restore === true
    const target = restore ? 'active' : 'archived'
    const unchanged = component.status === target

    if (!unchanged) {
      if (restore) componentsService.restore(component.id)
      else componentsService.archive(component.id)
    }

    return textResult({
      ok: true,
      partNumber: component.partNumber,
      status: target,
      unchanged,
      message: unchanged
        ? `${component.partNumber} 已经是${restore ? '在用' : '归档'}状态，无需变更`
        : restore
          ? `已恢复 ${component.partNumber}`
          : `已归档 ${component.partNumber}（数据保留，可恢复）`
    })
  },

  update_component(args) {
    const component = requireComponent({
      componentId: args.componentId ? String(args.componentId) : undefined,
      partNumber: args.partNumber ? String(args.partNumber) : undefined
    })

    const patch: Record<string, unknown> = {}
    const passthrough = [
      'manufacturer',
      'category',
      'package',
      'description',
      'tolerance',
      'dateCode',
      'locationCode',
      'safetyStock',
      'unitPrice',
      'unit',
      'moq',
      'msl',
      'rohs',
      'packaging',
      'tags',
      'note',
      'imageUrl'
    ]
    for (const key of passthrough) {
      if (args[key] !== undefined && args[key] !== null) patch[key] = args[key]
    }
    if (args.setPartNumber !== undefined) patch.partNumber = args.setPartNumber
    if (args.kind !== undefined) patch.kind = normalizeKind(args.kind)

    if (!Object.keys(patch).length) {
      return errorResult('没有需要修改的字段', 'VALIDATION_FAILED')
    }

    const updated = componentsService.update(component.id, patch)
    return textResult({
      ok: true,
      component: briefComponent(updated),
      message: `已更新 ${updated.partNumber}`
    })
  },

  async check_bom(args) {
    const filePath = args.filePath ? String(args.filePath).trim() : ''
    let result

    if (filePath) {
      const preview = await bomService.parse(filePath)
      if (!preview.guess.partNumber) {
        return errorResult(
          '这个文件里没识别出型号列，请改用 lines 直接传结构化 BOM 行',
          'VALIDATION_FAILED'
        )
      }
      result = await bomService.check(filePath, preview.guess)
    } else {
      const raw = Array.isArray(args.lines) ? args.lines : []
      if (!raw.length) {
        return errorResult('请提供 lines 数组，或用 filePath 指定本机 BOM 文件', 'VALIDATION_FAILED')
      }
      if (raw.length > 2000) return errorResult('单次最多 2000 行，请拆分后再试', 'VALIDATION_FAILED')

      const lines: BomLineInput[] = raw.map((item) => {
        const row = (item ?? {}) as Record<string, unknown>
        return {
          partNumber: String(row.partNumber ?? '').trim(),
          quantity: Number(row.quantity ?? 0),
          manufacturer: row.manufacturer ? String(row.manufacturer) : undefined,
          package: row.package ? String(row.package) : undefined,
          reference: row.reference ? String(row.reference) : undefined
        }
      })
      result = bomService.checkLines(lines, args.fileName ? String(args.fileName) : '内联 BOM')
    }

    const onlyProblems = args.onlyProblems === true
    const shown = onlyProblems ? result.lines.filter((line) => line.state !== 'ok') : result.lines

    return textResult({
      fileName: result.fileName,
      total: result.total,
      okCount: result.okCount,
      shortCount: result.shortCount,
      missingCount: result.missingCount,
      ambiguousCount: result.ambiguousCount,
      /** 待确认也算没通过：同型号多封装时必须人工拍板 */
      readyToBuild:
        result.shortCount === 0 && result.missingCount === 0 && result.ambiguousCount === 0,
      returned: shown.length,
      lines: shown.map(briefBomLine)
    })
  },

  async recommend_alternatives(args) {
    const raw = Array.isArray(args.lines) ? args.lines : []
    if (!raw.length) return errorResult('lines 不能为空', 'VALIDATION_FAILED')
    if (raw.length > 30) {
      return errorResult('单次最多 30 条，请先只挑最关键的缺口', 'VALIDATION_FAILED')
    }

    const lines = raw
      .map((item) => {
        const row = (item ?? {}) as Record<string, unknown>
        return {
          partNumber: String(row.partNumber ?? '').trim(),
          manufacturer: String(row.manufacturer ?? '').trim(),
          package: String(row.package ?? '').trim(),
          required: Number(row.required ?? 0) || 0,
          shortage: Number(row.shortage ?? 0) || 0
        }
      })
      .filter((line) => line.partNumber)
    if (!lines.length) return errorResult('没有有效的型号', 'VALIDATION_FAILED')

    const result = await bomService.recommend({ lines })
    return textResult(result)
  },

  async get_component_sources(args) {
    const component = requireComponent({
      componentId: args.componentId ? String(args.componentId) : undefined,
      partNumber: args.partNumber ? String(args.partNumber) : undefined,
      manufacturer: args.manufacturer ? String(args.manufacturer) : undefined
    })

    const result = await sourcesService.lookup(component.id, { force: args.refresh === true })

    let download: Record<string, unknown> | null = null
    if (args.downloadDatasheet === true && result.source?.datasheetPdfUrl) {
      try {
        const saved = await sourcesService.downloadDatasheet(component.id)
        download = {
          ok: true,
          path: saved.path,
          fileName: saved.fileName,
          bytes: saved.bytes,
          reused: saved.reused
        }
      } catch (err) {
        download = { ok: false, message: err instanceof Error ? err.message : '下载失败' }
      }
    }

    return textResult({
      partNumber: component.partNumber,
      state: result.state,
      message: result.message ?? null,
      source: result.source
        ? {
            source: result.source.sourceLabel,
            productCode: result.source.productCode,
            model: result.source.model,
            brand: result.source.brand,
            spec: result.source.spec,
            stock: result.source.stock,
            price: result.source.price,
            currency: result.source.currency,
            productUrl: result.source.productUrl,
            imageUrl: result.source.imageUrl,
            datasheetUrl: result.source.datasheetUrl,
            datasheetPdfUrl: result.source.datasheetPdfUrl,
            matchedBy: result.source.matchedBy,
            fetchedAt: result.source.fetchedAt,
            stale: result.source.stale
          }
        : null,
      candidates: result.candidates.slice(0, 5).map((item) => ({
        productCode: item.productCode,
        model: item.model,
        brand: item.brand,
        spec: item.spec,
        stock: item.stock,
        price: item.price,
        productUrl: item.productUrl,
        datasheetPdfUrl: item.datasheetPdfUrl,
        score: item.score
      })),
      download
    })
  },

  list_catalog() {
    return textResult({
      kinds: ITEM_KINDS.map((kind) => ({
        key: kind,
        label: KIND_META[kind].label,
        specLabel: KIND_META[kind].specLabel,
        makerLabel: KIND_META[kind].makerLabel,
        packageLabel: KIND_META[kind].packageLabel,
        categories: KIND_META[kind].categories,
        units: KIND_META[kind].units,
        packagings: KIND_META[kind].packagings,
        defaultUnit: KIND_META[kind].defaultUnit
      })),
      units: UNITS,
      categories: ALL_CATEGORIES,
      packagings: PACKAGINGS,
      movementTypes: Object.entries(MOVEMENT_LABELS).map(([key, label]) => ({ key, label })),
      statuses: [
        { key: 'active', label: '在用' },
        { key: 'archived', label: '归档（用 archive_component 传 restore=true 恢复）' }
      ],
      locationKinds: [
        { key: 'room', label: '房间' },
        { key: 'rack', label: '货架' },
        { key: 'layer', label: '层' },
        { key: 'box', label: '盒' }
      ],
      bomStates: Object.entries(BOM_STATE_LABELS).map(([key, label]) => ({ key, label }))
    })
  },

  create_location(args) {
    const code = String(args.code ?? '').trim()
    if (!code) return errorResult('缺少 code', 'VALIDATION_FAILED')

    let parentId: string | null = null
    const parentCode = String(args.parentCode ?? '').trim()
    if (parentCode) {
      const parent = locationsService.flat().find((item) => item.fullCode === parentCode)
      if (!parent) return errorResult(`父级库位「${parentCode}」不存在`, 'VALIDATION_FAILED')
      parentId = parent.id
    }

    const created = locationsService.create({
      code,
      name: args.name ? String(args.name) : null,
      parentId,
      kind: args.kind ? String(args.kind) : 'box',
      capacity: args.capacity === undefined ? 0 : Number(args.capacity),
      note: args.note ? String(args.note) : null
    })

    return textResult({
      ok: true,
      location: { id: created.id, code: created.fullCode, name: created.name, kind: created.kind },
      message: `已新建库位 ${created.fullCode}`
    })
  },

  update_supplier(args) {
    const supplier = resolveSupplier(
      args.name ? String(args.name) : undefined,
      args.supplierId ? String(args.supplierId) : undefined
    )
    if (!supplier) {
      return errorResult('找不到该供应商，请先用 list_suppliers 确认名称', 'SUPPLIER_NOT_FOUND')
    }

    const map: Record<string, string> = {
      setName: 'name',
      shortName: 'shortName',
      contactName: 'contactName',
      phone: 'phone',
      email: 'email',
      address: 'address',
      website: 'website',
      paymentTerms: 'paymentTerms',
      level: 'level',
      tags: 'tags',
      note: 'note'
    }
    const patch: Record<string, unknown> = {}
    for (const [from, to] of Object.entries(map)) {
      if (args[from] !== undefined && args[from] !== null) patch[to] = args[from]
    }
    if (!Object.keys(patch).length) return errorResult('没有需要修改的字段', 'VALIDATION_FAILED')

    const updated = suppliersService.update(supplier.id, patch)
    return textResult({
      ok: true,
      supplier: updated,
      message: `已更新供应商「${updated.name}」`
    })
  },

  delete_component(args) {
    const component = requireComponent({
      componentId: args.componentId ? String(args.componentId) : undefined,
      partNumber: args.partNumber ? String(args.partNumber) : undefined,
      manufacturer: args.manufacturer ? String(args.manufacturer) : undefined
    })
    const impact = componentsService.removalImpact(component.id)

    // 两段式：先报影响，确认后才真删，避免模型顺手删库
    if (args.confirm !== true) {
      return textResult({
        ok: false,
        needConfirm: true,
        partNumber: impact.partNumber,
        quantity: impact.quantity,
        movements: impact.movements,
        attachments: impact.attachments,
        message:
          `将永久删除 ${impact.partNumber}（现有 ${impact.quantity}），` +
          `连带 ${impact.movements} 条流水与 ${impact.attachments} 个附件。` +
          '确认无误后请带 confirm=true 再调用一次。'
      })
    }

    const removed = componentsService.remove(component.id)
    return textResult({
      ok: true,
      partNumber: removed.partNumber,
      removedMovements: removed.movements,
      removedAttachments: removed.attachments,
      message: `已永久删除 ${removed.partNumber}`
    })
  },

  cache_overview() {
    const overview = cacheService.overview()
    return textResult({
      totalBytes: overview.totalBytes,
      totalLabel: formatBytes(overview.totalBytes),
      scannedAt: overview.scannedAt,
      items: overview.items.map((item) => ({
        key: item.key,
        label: item.label,
        description: item.description,
        count: item.count,
        countLabel: item.countLabel,
        bytes: item.bytes,
        sizeLabel: formatBytes(item.bytes)
      }))
    })
  },

  clear_cache(args) {
    const allowed: CacheKey[] = ['sources', 'datasheets', 'ai', 'logs']
    const raw = Array.isArray(args.keys) ? args.keys : []
    const keys = raw
      .map((key) => String(key))
      .filter((key): key is CacheKey => allowed.includes(key as CacheKey))
    if (!keys.length) {
      return errorResult(`keys 必须是 ${allowed.join(' / ')} 中的一个或多个`, 'VALIDATION_FAILED')
    }

    const result = cacheService.clear(keys)
    return textResult({
      ok: true,
      cleared: keys,
      freedBytes: result.freedBytes,
      totalBytes: result.overview.totalBytes,
      message: `已清理 ${keys.join('、')}，释放 ${formatBytes(result.freedBytes)}`
    })
  }
}

/** 执行一次工具调用。部分工具（BOM 替代建议、商城检索）会联网或调模型，因此统一返回 Promise。 */
export async function callTool(
  name: string,
  args: Record<string, unknown> | undefined,
  ctx: ToolContext
): Promise<ToolResult> {
  const handler = handlerMap[name]
  if (!handler) {
    return errorResult(`未知工具：${name}`, 'METHOD_NOT_FOUND')
  }
  try {
    return await handler(args ?? {}, ctx)
  } catch (err) {
    return humanizeError(err)
  }
}

export function listTools(): ToolDefinition[] {
  return TOOLS
}
