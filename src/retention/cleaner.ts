import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { JobQueueLogger } from '../jobs/queue'
import type {
  AnalyzeBeforeEvictConfig,
  AnalysisStatus,
  CleanupMode,
  CleanupResult,
  IridiumConfig,
  MediaCategory,
  MediaKind,
  QuotaWarningEvent,
} from '../types'

const DAY_MS = 86_400_000
const EVICTION_BATCH_SIZE = 50

export type RetentionPolicyConfig = Pick<
  IridiumConfig,
  'scope' | 'blacklist' | 'whitelist' | 'groupOverrides' | 'maxDays' | 'cleanupMode'
>

export interface ResolvedGroupPolicy {
  enabled: boolean
  maxDays: number
  cleanupMode: CleanupMode
}

export interface EvictableMediaAsset {
  sha256: string
  category?: MediaCategory
  kind?: MediaKind
  local_path: string | null
  size_bytes: number | null
  last_used_at: number
  vision_status?: AnalysisStatus
  asr_status?: AnalysisStatus
}

export interface RetentionDatabase {
  incrementalVacuum(pages?: number): void
  checkpoint(mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'): void
}

export interface RetentionRepository {
  listGuildIds(): string[]
  findExpiredChatMedia(guildId: string, cutoffMs: number): EvictableMediaAsset[]
  deleteExpiredMessages(
    guildId: string,
    cutoffMs: number,
  ): { deletedMessages: number; orphanMedia: EvictableMediaAsset[] }
  listOldestStoredChatMedia(limit: number): EvictableMediaAsset[]
  markMediaEvicting?(sha256: string): void
  evictMediaAssetIfStatus?(sha256: string, expectedStatus: 'stored' | 'evicting'): boolean
  markMediaEvicted(sha256: string): void
  deleteOrphanAsset?(sha256: string): void
  pruneJobs?(doneCutoffMs: number, failedCutoffMs: number): number
}

export interface RetentionCleanerOptions {
  config: Pick<
    IridiumConfig,
    'scope' | 'blacklist' | 'whitelist' | 'groupOverrides' | 'maxDays' | 'cleanupMode' | 'maxSizeMB' | 'dbPath' | 'mediaDir'
  > & {
    analyzeBeforeEvict?: AnalyzeBeforeEvictConfig
  }
  db: RetentionDatabase
  repo: RetentionRepository
  preEvictAnalyze?: (asset: EvictableMediaAsset, signal: AbortSignal) => Promise<void>
  emitQuotaWarning?(event: QuotaWarningEvent): void
  logger?: JobQueueLogger
}

export function resolveGroupPolicy(config: RetentionPolicyConfig, guildId: string): ResolvedGroupPolicy {
  const baseEnabled =
    config.scope === 'whitelist'
      ? config.whitelist.includes(guildId)
      : !config.blacklist.includes(guildId)

  const override = config.groupOverrides?.[guildId]
  return {
    enabled: override?.enabled ?? baseEnabled,
    maxDays: override?.maxDays ?? config.maxDays,
    cleanupMode: override?.cleanupMode ?? config.cleanupMode,
  }
}

export function getDatabaseTotalBytes(dbPath: string): number {
  let total = 0
  for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const stat = fs.statSync(filePath)
      if (stat.isFile()) {
        total += stat.size
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
    }
  }
  return total
}

export function getDirectoryBytes(dirPath: string): number {
  let total = 0
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    throw err
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      total += getDirectoryBytes(fullPath)
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(fullPath).size
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err
        }
      }
    }
  }
  return total
}

export async function getDirectoryBytesAsync(dirPath: string): Promise<number> {
  let total = 0
  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    throw err
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      total += await getDirectoryBytesAsync(fullPath)
    } else if (entry.isFile()) {
      try {
        total += (await fsp.stat(fullPath)).size
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err
        }
      }
    }
  }
  return total
}

async function safeUnlink(
  filePath: string | null,
  mediaDir: string,
  logger?: JobQueueLogger,
): Promise<number> {
  if (!filePath) return 0
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(mediaDir, filePath)
  let size = 0
  try {
    const stat = await fsp.stat(resolved)
    size = stat.size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    logger?.warn?.(`Failed to stat media file before eviction (${resolved}): ${String(err)}`)
  }

  try {
    await fsp.unlink(resolved)
    return size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    logger?.warn?.(`Failed to delete media file (${resolved}): ${String(err)}`)
    return 0
  }
}

export class RetentionCleaner {
  private readonly config: RetentionCleanerOptions['config']
  private readonly db: RetentionDatabase
  private readonly repo: RetentionRepository
  private readonly preEvictAnalyze?: (asset: EvictableMediaAsset, signal: AbortSignal) => Promise<void>
  private readonly emitQuotaWarning?: (event: QuotaWarningEvent) => void
  private readonly logger?: JobQueueLogger
  private runningPromise: Promise<CleanupResult> | null = null
  private stopController = new AbortController()

  constructor(options: RetentionCleanerOptions) {
    this.config = options.config
    this.db = options.db
    this.repo = options.repo
    this.preEvictAnalyze = options.preEvictAnalyze
    this.emitQuotaWarning = options.emitQuotaWarning
    this.logger = options.logger
  }

  private needsPreEvictAnalysis(asset: EvictableMediaAsset): boolean {
    if (!asset.sha256 || asset.category === 'avatar' || !asset.local_path) return false
    if (asset.kind === 'audio') return asset.asr_status !== 'done'
    if (asset.kind === 'image' || asset.kind === 'sticker' || asset.kind === 'animated' || asset.kind === undefined) {
      return asset.vision_status !== 'done'
    }
    return false
  }

  private async maybeAnalyzeBeforeEvict(
    asset: EvictableMediaAsset,
    counter: { count: number },
  ): Promise<boolean> {
    const cfg = this.config.analyzeBeforeEvict
    if (!cfg?.enabled || !this.preEvictAnalyze) return false
    if (counter.count >= cfg.maxPerCleanup) return false
    if (!this.needsPreEvictAnalysis(asset)) return false

    counter.count += 1
    this.repo.markMediaEvicting?.(asset.sha256)

    const controller = new AbortController()
    const timeoutMs = Math.max(100, cfg.timeoutMs)
    const timer = setTimeout(() => {
      controller.abort(new Error(`pre-evict analysis timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    try {
      await this.preEvictAnalyze(asset, controller.signal)
    } catch (err) {
      this.logger?.warn?.(`Pre-eviction analysis failed for ${asset.sha256}: ${String(err)}`)
    } finally {
      clearTimeout(timer)
    }
    return true
  }

  private async evictAssetSafely(
    asset: EvictableMediaAsset,
    preEvictCounter: { count: number },
  ): Promise<{ evicted: boolean; freedBytes: number }> {
    const markedEvicting = await this.maybeAnalyzeBeforeEvict(asset, preEvictCounter)
    if (this.repo.evictMediaAssetIfStatus) {
      if (!markedEvicting && this.repo.markMediaEvicting && asset.sha256) {
        this.repo.markMediaEvicting(asset.sha256)
      }
      const transitioned = asset.sha256
        ? this.repo.evictMediaAssetIfStatus(asset.sha256, 'evicting')
        : false
      if (!transitioned) {
        return { evicted: false, freedBytes: 0 }
      }
      const freedBytes = await safeUnlink(asset.local_path, this.config.mediaDir, this.logger)
      return { evicted: true, freedBytes }
    }

    const freedBytes = await safeUnlink(asset.local_path, this.config.mediaDir, this.logger)
    this.repo.markMediaEvicted(asset.sha256)
    return { evicted: true, freedBytes }
  }

  async stop(timeoutMs = 5000): Promise<void> {
    this.stopController.abort(new Error('RetentionCleaner stopping'))
    if (!this.runningPromise) return
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      this.runningPromise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs))
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  runOnce(now = Date.now()): Promise<CleanupResult> {
    if (this.runningPromise) {
      return this.runningPromise
    }
    this.stopController = new AbortController()
    this.runningPromise = this.executeRun(now).finally(() => {
      this.runningPromise = null
    })
    return this.runningPromise
  }

  private async executeRun(now: number): Promise<CleanupResult> {
    const { dbPath, mediaDir, maxSizeMB } = this.config
    const totalBytesBefore = getDatabaseTotalBytes(dbPath) + (await getDirectoryBytesAsync(mediaDir))
    const preEvictCounter = { count: 0 }

    let expiredMessagesDeleted = 0
    let expiredMediaEvicted = 0
    let quotaMediaEvicted = 0
    let freedInRun = 0

    // Step 1: Per-group maxDays expiration
    const guildIds = this.repo.listGuildIds()
    for (const guildId of guildIds) {
      const policy = resolveGroupPolicy(this.config, guildId)
      if (!policy.maxDays || policy.maxDays <= 0) continue

      const cutoff = now - policy.maxDays * DAY_MS

      if (policy.cleanupMode === 'media_only') {
        const assets = this.repo.findExpiredChatMedia(guildId, cutoff)
        for (const asset of assets) {
          if (asset.category === 'avatar') continue
          const res = await this.evictAssetSafely(asset, preEvictCounter)
          if (res.evicted) {
            expiredMediaEvicted += 1
            freedInRun += res.freedBytes
          }
        }
      } else {
        const { deletedMessages, orphanMedia } = this.repo.deleteExpiredMessages(guildId, cutoff)
        expiredMessagesDeleted += deletedMessages
        for (const asset of orphanMedia) {
          if (asset.category === 'avatar') continue
          const freed = await safeUnlink(asset.local_path, mediaDir, this.logger)
          if (asset.sha256) {
            if (this.repo.deleteOrphanAsset) {
              this.repo.deleteOrphanAsset(asset.sha256)
            } else {
              this.repo.markMediaEvicted(asset.sha256)
            }
          }
          expiredMediaEvicted += 1
          freedInRun += freed
        }
      }
    }

    // Step 2: Global maxSizeMB quota (evict oldest category='chat' media only; never delete text or avatars)
    const maxBytes = maxSizeMB > 0 ? maxSizeMB * 1024 * 1024 : 0
    let currentBytes = Math.max(0, totalBytesBefore - freedInRun)

    if (maxBytes > 0 && currentBytes > maxBytes) {
      const seen = new Set<string>()
      let fetchLimit = EVICTION_BATCH_SIZE
      while (currentBytes > maxBytes && !this.stopController.signal.aborted) {
        const batch = this.repo.listOldestStoredChatMedia(fetchLimit)
        const fresh = batch.filter((asset) => {
          if (seen.has(asset.sha256)) return false
          seen.add(asset.sha256)
          return true
        })
        if (fresh.length === 0) {
          if (batch.length < fetchLimit) break
          fetchLimit += EVICTION_BATCH_SIZE
          continue
        }

        for (const asset of fresh) {
          if (this.stopController.signal.aborted) break
          if (asset.category === 'avatar') continue
          const res = await this.evictAssetSafely(asset, preEvictCounter)
          if (res.evicted) {
            quotaMediaEvicted += 1
            currentBytes -= res.freedBytes
          }
          if (currentBytes <= maxBytes) break
        }
      }
    }

    // Step 3: Space reclamation & completed job pruning
    this.repo.pruneJobs?.(now - DAY_MS, now - 7 * DAY_MS)
    this.db.incrementalVacuum(200)
    try {
      this.db.checkpoint('TRUNCATE')
    } catch {
      this.db.checkpoint('PASSIVE')
    }

    const dbBytes = getDatabaseTotalBytes(dbPath)
    const mediaBytes = await getDirectoryBytesAsync(mediaDir)
    const totalBytesAfter = dbBytes + mediaBytes
    let quotaExceededAfterCleanup = false

    if (maxBytes > 0 && totalBytesAfter > maxBytes) {
      quotaExceededAfterCleanup = true
      const event: QuotaWarningEvent = {
        totalBytes: totalBytesAfter,
        maxBytes,
        dbBytes,
        mediaBytes,
        evictedCount: expiredMediaEvicted + quotaMediaEvicted,
      }
      this.logger?.warn?.(
        `Storage quota still exceeded after cleanup: ${totalBytesAfter} / ${maxBytes} bytes (db=${dbBytes}, media=${mediaBytes}, evicted=${event.evictedCount})`,
      )
      this.emitQuotaWarning?.(event)
    }

    return {
      expiredMessagesDeleted,
      expiredMediaEvicted,
      quotaMediaEvicted,
      totalBytesBefore,
      totalBytesAfter,
      dbBytes,
      mediaBytes,
      quotaExceededAfterCleanup,
    }
  }
}
