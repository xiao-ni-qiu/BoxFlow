/**
 * 软件缓存（可以随时删掉、删了不影响库存数据的东西）。
 *
 * 注意跟「数据」区分：物料、供应商、流水、位置都不在清理范围内，
 * 这里只处理检索快照、下载件、对话记录和日志。
 */

export type CacheKey = 'sources' | 'datasheets' | 'ai' | 'logs'

export interface CacheItem {
  key: CacheKey
  label: string
  description: string
  /** 条数 / 文件数，配合 countLabel 显示 */
  count: number
  countLabel: string
  bytes: number
}

export interface CacheOverview {
  items: CacheItem[]
  totalBytes: number
  scannedAt: string
}

export interface CacheClearResult {
  freedBytes: number
  overview: CacheOverview
}
