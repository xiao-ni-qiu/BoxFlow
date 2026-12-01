import { app } from 'electron'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getDataDir, getDb } from '../../db'
import { nowIso } from '../../ids'
import { rememberConversation } from '../ai/store'
import type { CacheClearResult, CacheItem, CacheKey, CacheOverview } from '@shared/cache'

function dirUsage(dir: string): { bytes: number; files: number } {
  let bytes = 0
  let files = 0
  if (!existsSync(dir)) return { bytes, files }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = dirUsage(full)
      bytes += sub.bytes
      files += sub.files
      continue
    }
    try {
      bytes += statSync(full).size
      files += 1
    } catch {
      /* 文件刚好被删掉，跳过 */
    }
  }
  return { bytes, files }
}

function scalar(sql: string, params: unknown[] = []): number {
  try {
    const row = getDb().prepare(sql).get(...params) as Record<string, unknown> | undefined
    const value = row ? Object.values(row)[0] : 0
    return Number(value ?? 0)
  } catch {
    return 0
  }
}

function datasheetDir(): string {
  return join(getDataDir(), 'files', 'datasheets')
}

function logDir(): string {
  return join(app.getPath('userData'), 'logs')
}

function collect(): CacheOverview {
  const sourceRows = scalar('SELECT COUNT(*) FROM component_sources')
  const datasheetRows = scalar("SELECT COUNT(*) FROM attachments WHERE kind = 'datasheet'")
  const datasheetBytes = scalar("SELECT ifnull(SUM(size), 0) FROM attachments WHERE kind = 'datasheet'")
  // 数据库里没登记的孤儿文件也占地方，按目录实际占用一并算进来
  const orphanBytes = existsSync(datasheetDir())
    ? Math.max(0, dirUsage(datasheetDir()).bytes - datasheetBytes)
    : 0

  const messageRows = scalar('SELECT COUNT(*) FROM ai_messages')
  const conversationRows = scalar('SELECT COUNT(*) FROM ai_conversations')
  const aiBytes = scalar('SELECT ifnull(SUM(length(content)), 0) FROM ai_messages')

  const logs = dirUsage(logDir())

  const items: CacheItem[] = [
    {
      key: 'sources',
      label: '商城资料缓存',
      description: '立创商城的商品图链接、价格与库存快照；清掉后打开详情会重新检索',
      count: sourceRows,
      countLabel: '条记录',
      bytes: 0
    },
    {
      key: 'datasheets',
      label: '已下载的数据手册',
      description: '为离线查看保存到数据目录的 PDF 及其附件记录',
      count: datasheetRows,
      countLabel: '个文件',
      bytes: datasheetBytes + orphanBytes
    },
    {
      key: 'ai',
      label: 'AI 对话记录',
      description: 'AI 助手的历史会话与消息；清掉后不可恢复',
      count: messageRows + conversationRows,
      countLabel: '条消息',
      bytes: aiBytes
    },
    {
      key: 'logs',
      label: '运行日志',
      description: '启动与异常日志，排查问题时才有用',
      count: logs.files,
      countLabel: '个文件',
      bytes: logs.bytes
    }
  ]

  return {
    items,
    totalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
    scannedAt: nowIso()
  }
}

function clearDatasheets(): void {
  const db = getDb()
  const rows = db
    .prepare("SELECT file_path FROM attachments WHERE kind = 'datasheet'")
    .all() as { file_path: string }[]
  for (const row of rows) {
    try {
      rmSync(row.file_path, { force: true })
    } catch {
      /* 文件被占用时留着，记录仍然删掉，下次打开详情会重新下载 */
    }
  }
  db.exec("DELETE FROM attachments WHERE kind = 'datasheet'")

  const dir = datasheetDir()
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      try {
        rmSync(join(dir, entry.name), { force: true })
      } catch {
        /* 占用中的文件下次再说 */
      }
    }
  }
}

function clearLogs(): void {
  const dir = logDir()
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    try {
      rmSync(join(dir, entry.name), { force: true })
    } catch {
      /* 正在写的日志文件可能短暂占用 */
    }
  }
}

export const cacheService = {
  overview(): CacheOverview {
    return collect()
  },

  clear(keys: CacheKey[]): CacheClearResult {
    const before = collect()
    const wanted = new Set(keys)
    const db = getDb()

    if (wanted.has('sources') || wanted.has('ai')) {
      const run = db.transaction(() => {
        if (wanted.has('sources')) db.exec('DELETE FROM component_sources')
        if (wanted.has('ai')) {
          db.exec('DELETE FROM ai_messages')
          db.exec('DELETE FROM ai_conversations')
        }
      })
      run()
      if (wanted.has('ai')) rememberConversation(null)
    }

    if (wanted.has('datasheets')) clearDatasheets()
    if (wanted.has('logs')) clearLogs()

    const after = collect()
    return {
      freedBytes: Math.max(0, before.totalBytes - after.totalBytes),
      overview: after
    }
  }
}
