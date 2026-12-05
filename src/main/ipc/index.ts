import { ipcMain, dialog, shell, BrowserWindow, app } from 'electron'
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '@shared/ipc'
import { AI_PROVIDERS } from '@shared/ai'
import { normalizeKind } from '@shared/constants'
import { componentsService } from '../modules/components/service'
import { suppliersService } from '../modules/suppliers/service'
import { movementsService } from '../modules/movements/service'
import { locationsService } from '../modules/locations/service'
import { AppError, serializeError } from '../errors'
import { backupDatabase, closeDatabase, databaseSize, getDataDir, initDatabase, getDb } from '../db'
import { loadSettings, saveSettings } from '../settings'
import { assertSettingsPatch, assertWebdavPatch } from './validate'
import { mcpStatus, restartMcp } from '../mcp'
import * as ai from '../modules/ai/service'
import { sourcesService } from '../modules/sources/service'
import { cacheService } from '../modules/cache/service'
import { bomService } from '../modules/bom/service'
import type { CacheKey } from '@shared/cache'
import * as webdav from '../modules/backup/service'
import { randomBytes } from 'node:crypto'
import {
  exportEntity,
  exportTemplate,
  pickImportFile,
  previewImport,
  remapPreview,
  runImport
} from './transfer'

type Handler = (payload: unknown) => unknown | Promise<unknown>

function handle(channel: string, fn: Handler): void {
  ipcMain.handle(channel, async (_event, payload: unknown) => {
    try {
      const data = await fn(payload)
      return { ok: true, data }
    } catch (err) {
      return { ok: false, error: serializeError(err) }
    }
  })
}

function asObject(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
}

export function registerIpcHandlers(getWindow: () => BrowserWindow | null): void {
  handle(IPC.componentsList, (p) => componentsService.list(asObject(p) as never))
  handle(IPC.componentsGet, (p) => componentsService.get(String(asObject(p).id)))
  handle(IPC.componentsCreate, (p) => componentsService.create(p))
  handle(IPC.componentsUpdate, (p) => {
    const { id, patch } = asObject(p) as { id: string; patch: unknown }
    return componentsService.update(id, patch)
  })
  handle(IPC.componentsArchive, (p) => {
    componentsService.archive(String(asObject(p).id))
    return true
  })
  handle(IPC.componentsRestore, (p) => {
    componentsService.restore(String(asObject(p).id))
    return true
  })
  handle(IPC.componentsRemovalImpact, (p) =>
    componentsService.removalImpact(String(asObject(p).id))
  )
  handle(IPC.componentsDelete, (p) => componentsService.remove(String(asObject(p).id)))
  handle(IPC.componentsFacets, (p) => {
    const { kind } = asObject(p) as { kind?: string }
    return componentsService.facets(kind ? normalizeKind(kind) : undefined)
  })
  handle(IPC.componentsMovements, (p) => {
    const { id, limit } = asObject(p) as { id: string; limit?: number }
    return componentsService.movements(id, limit ?? 20)
  })

  handle(IPC.suppliersList, (p) => suppliersService.list(asObject(p) as never))
  handle(IPC.suppliersGet, (p) => suppliersService.get(String(asObject(p).id)))
  handle(IPC.suppliersCreate, (p) => suppliersService.create(p))
  handle(IPC.suppliersUpdate, (p) => {
    const { id, patch } = asObject(p) as { id: string; patch: unknown }
    return suppliersService.update(id, patch)
  })
  handle(IPC.suppliersArchive, (p) => {
    suppliersService.archive(String(asObject(p).id))
    return true
  })

  handle(IPC.movementsCreate, (p) => movementsService.create(p))
  handle(IPC.movementsList, (p) => movementsService.list(asObject(p) as never))

  handle(IPC.locationsTree, () => locationsService.tree())
  handle(IPC.locationsCreate, (p) => locationsService.create(p))
  handle(IPC.locationsUpdate, (p) => locationsService.update(p))
  handle(IPC.locationsDelete, (p) => locationsService.remove(p))

  handle(IPC.stats, () => ({
    ...componentsService.stats(),
    lowStock: componentsService.lowStock(8),
    suppliers: suppliersService.allActive().slice(0, 6)
  }))

  handle(IPC.transferExport, (p) => exportEntity(getWindow, asObject(p) as never))
  handle(IPC.transferTemplate, (p) => exportTemplate(getWindow, asObject(p) as never))
  handle(IPC.transferPickFile, () => pickImportFile(getWindow))
  handle(IPC.transferPreview, (p) => previewImport(asObject(p) as never))
  handle(IPC.transferRemap, (p) => remapPreview(asObject(p) as never))
  handle(IPC.transferRun, (p) => runImport(asObject(p) as never))

  handle(IPC.mcpStatus, () => mcpStatus())
  handle(IPC.mcpRestart, async () => restartMcp())

  handle(IPC.mcpRotateToken, async () => {
    saveSettings({ mcpToken: randomBytes(24).toString('hex') })
    return restartMcp()
  })

  handle(IPC.aiConfig, () => ai.aiService.config())
  handle(IPC.aiSaveConfig, (p) => ai.aiService.saveConfig(asObject(p) as never))
  handle(IPC.aiTest, () => ai.aiService.test())
  handle(IPC.aiListModels, (p) => ai.aiService.listModels(asObject(p) as never))
  handle(IPC.aiConversations, () => ai.aiService.conversations())
  handle(IPC.aiLatest, () => ai.aiService.latestConversation())
  handle(IPC.aiMessages, (p) => ai.aiService.messages(String(asObject(p).conversationId)))
  handle(IPC.aiNewConversation, () => ai.aiService.newConversation())
  handle(IPC.aiDeleteConversation, (p) =>
    ai.aiService.deleteConversation(String(asObject(p).id))
  )
  handle(IPC.aiSend, (p) => ai.aiService.send(asObject(p) as never, getWindow()))
  handle(IPC.aiAbort, () => ai.aiService.abort())
  handle(IPC.aiConfirm, (p) =>
    ai.aiService.resolveConfirm(String(asObject(p).callId), Boolean(asObject(p).approved))
  )
  handle(IPC.aiPickReport, async () => {
    const win = getWindow()
    const options = {
      title: '选择物料报表',
      properties: ['openFile' as const],
      filters: [{ name: '表格', extensions: ['xlsx', 'xlsm', 'csv'] }]
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) return null
    return ai.readReport(result.filePaths[0])
  })
  handle(IPC.aiOpenKeyUrl, async (p) => {
    // 只允许跳转到预设里登记过的 Key 申请页面，避免变成任意链接打开器
    const url = String(asObject(p).url ?? '')
    const allowed = AI_PROVIDERS.some((provider) => provider.keyUrl && provider.keyUrl === url)
    if (!allowed) throw new AppError('VALIDATION_FAILED', '不允许打开该地址')
    await shell.openExternal(url)
    return true
  })

  handle(IPC.sourcesGet, (p) => sourcesService.get(String(asObject(p).componentId)))
  handle(IPC.sourcesLookup, (p) => {
    const { componentId, force } = asObject(p) as { componentId: string; force?: boolean }
    return sourcesService.lookup(String(componentId), { force: Boolean(force) })
  })
  handle(IPC.sourcesChoose, (p) => {
    const { componentId, productCode } = asObject(p) as {
      componentId: string
      productCode: string
    }
    return sourcesService.choose(String(componentId), String(productCode))
  })
  handle(IPC.sourcesClear, (p) => sourcesService.clear(String(asObject(p).componentId)))
  handle(IPC.sourcesDownload, (p) =>
    sourcesService.downloadDatasheet(String(asObject(p).componentId))
  )
  handle(IPC.sourcesOpen, (p) => {
    const { componentId, target } = asObject(p) as {
      componentId: string
      target?: 'product' | 'datasheet'
    }
    return sourcesService.open(String(componentId), target === 'product' ? 'product' : 'datasheet')
  })
  handle(IPC.sourcesOpenUrl, (p) => sourcesService.openUrl(String(asObject(p).url ?? '')))

  handle(IPC.settingsGet, () => loadSettings())
  handle(IPC.settingsUpdate, async (p) => {
    const patch = assertSettingsPatch(asObject(p))
    const current = loadSettings()

    if (patch.dataDir && patch.dataDir !== current.dataDir) {
      const targetDir = patch.dataDir
      mkdirSync(targetDir, { recursive: true })
      const targetDb = join(targetDir, 'inventory.db')
      if (!existsSync(targetDb)) {
        const sourceDb = join(getDataDir(), 'inventory.db')
        if (existsSync(sourceDb)) {
          getDb().pragma('wal_checkpoint(TRUNCATE)')
          closeDatabase()
          cpSync(sourceDb, targetDb)
          const filesDir = join(getDataDir(), 'files')
          if (existsSync(filesDir)) cpSync(filesDir, join(targetDir, 'files'), { recursive: true })
        } else {
          closeDatabase()
        }
        initDatabase(targetDir)
      } else {
        closeDatabase()
        initDatabase(targetDir)
      }
    }

    const next = saveSettings(patch)

    // 端口 / 令牌 / 开关变更需要重建监听
    if (patch.mcpPort !== undefined || patch.mcpEnabled !== undefined) {
      await restartMcp()
    }

    return next
  })

  handle(IPC.settingsPickDataDir, async () => {
    const win = getWindow()
    const result = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: '选择数据存放目录' })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择数据存放目录' })
    if (result.canceled || !result.filePaths.length) return null
    return result.filePaths[0]
  })

  handle(IPC.settingsOpenDataDir, async () => {
    await shell.openPath(getDataDir())
    return true
  })

  handle(IPC.settingsBackupNow, async () => {
    const target = await backupDatabase(join(getDataDir(), 'backups'))
    return { path: target }
  })

  handle(IPC.settingsResetDemo, () => {
    const db = getDb()
    const run = db.transaction(() => {
      db.exec('DELETE FROM stock_movements; DELETE FROM attachments; DELETE FROM components;')
      db.exec('DELETE FROM suppliers; DELETE FROM storage_locations;')
    })
    run()
    return true
  })

  handle(IPC.bomPickFile, async () => {
    const win = getWindow()
    const options = {
      title: '选择 BOM 文件',
      properties: ['openFile' as const],
      filters: [{ name: 'BOM 表格', extensions: ['xlsx', 'xlsm', 'csv'] }]
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) return null
    return bomService.parse(result.filePaths[0])
  })
  handle(IPC.bomParseText, (p) => {
    const text = String(asObject(p).text ?? '')
    return bomService.parseText(text)
  })
  handle(IPC.bomCheck, (p) => {
    const { filePath, mapping } = asObject(p) as {
      filePath?: string
      mapping?: Record<string, string>
    }
    if (!filePath) throw new AppError('VALIDATION_FAILED', '还没有选择 BOM 文件')
    const source = mapping ?? {}
    return bomService.check(filePath, {
      partNumber: String(source.partNumber ?? ''),
      quantity: String(source.quantity ?? ''),
      manufacturer: String(source.manufacturer ?? ''),
      package: String(source.package ?? ''),
      reference: String(source.reference ?? '')
    })
  })
  handle(IPC.bomCheckText, (p) => {
    const raw = asObject(p)
    const source = asObject(raw.mapping ?? {})
    return bomService.checkText(String(raw.text ?? ''), {
      partNumber: String(source.partNumber ?? ''),
      quantity: String(source.quantity ?? ''),
      manufacturer: String(source.manufacturer ?? ''),
      package: String(source.package ?? ''),
      reference: String(source.reference ?? '')
    })
  })
  handle(IPC.bomRecommend, (p) => {
    const raw = asObject(p).lines
    const lines = Array.isArray(raw)
      ? raw.map((item) => {
          const row = asObject(item)
          return {
            partNumber: String(row.partNumber ?? '').trim(),
            manufacturer: String(row.manufacturer ?? ''),
            package: String(row.package ?? ''),
            required: Number(row.required ?? 0) || 0,
            shortage: Number(row.shortage ?? 0) || 0
          }
        })
      : []
    return bomService.recommend({ lines })
  })

  handle(IPC.cacheOverview, () => cacheService.overview())
  handle(IPC.cacheClear, (p) => {
    const allowed: CacheKey[] = ['sources', 'datasheets', 'ai', 'logs']
    const raw = asObject(p).keys
    const keys = Array.isArray(raw)
      ? raw.filter((key): key is CacheKey => allowed.includes(key as CacheKey))
      : []
    if (!keys.length) throw new AppError('VALIDATION_FAILED', '没有选择要清理的项')
    return cacheService.clear(keys)
  })

  handle(IPC.webdavStatus, () => webdav.status())
  handle(IPC.webdavSave, (p) => webdav.save(assertWebdavPatch(asObject(p))))
  handle(IPC.webdavTest, () => webdav.test())
  handle(IPC.webdavBackup, () => webdav.backupNow())
  handle(IPC.webdavList, () => webdav.listRemote())
  handle(IPC.webdavRestore, (p) => webdav.restore(String(asObject(p).name ?? '')))

  handle(IPC.appInfo, () => {
    const db = getDb()
    const countOf = (table: string): number => {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number } | undefined
        return Number(row?.n ?? 0)
      } catch {
        return 0
      }
    }
    return {
      name: 'BoxFlow',
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      v8: process.versions.v8,
      platform: `${process.platform} ${process.arch}`,
      packaged: app.isPackaged,
      dataDir: getDataDir(),
      userData: app.getPath('userData'),
      dbBytes: databaseSize(),
      counts: {
        components: countOf('components'),
        suppliers: countOf('suppliers'),
        movements: countOf('stock_movements'),
        locations: countOf('storage_locations')
      }
    }
  })

  handle(IPC.appOpenExternal, async (p) => {
    const url = String(asObject(p).url ?? '')
    // 只放行项目自己的两个站点，避免 IPC 变成任意 URL 打开器
    if (!/^https:\/\/(github\.com|www\.jianguoyun\.com)\//i.test(url)) {
      throw new AppError('VALIDATION_FAILED', '不允许打开该地址')
    }
    await shell.openExternal(url)
    return true
  })

  handle(IPC.windowMinimize, () => {
    getWindow()?.minimize()
    return true
  })
  handle(IPC.windowMaximize, () => {
    const win = getWindow()
    if (!win) return false
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return win.isMaximized()
  })
  handle(IPC.windowClose, () => {
    getWindow()?.close()
    return true
  })
}
