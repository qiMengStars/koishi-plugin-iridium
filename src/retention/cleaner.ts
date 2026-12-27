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
  markMediaEvicted(sha256: string): void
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

async function safeUnlink(filePath: string | null, logger?: JobQueueLogger): Promise<number> {
  if (!filePath) return 0
  let size = 0
  try {
    const stat = await fsp.stat(filePath)
    size = stat.size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    logger?.warn?.(`Failed to stat media file before eviction (${filePath}): ${String(err)}`)
  }

  try {
    await fsp.unlink(filePath)
    return size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    logger?.warn?.(`Failed to delete media file (${filePath}): ${String(err)}`)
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
  ): Promise<void> {
    const cfg = this.config.analyzeBeforeEvict
    if (!cfg?.enabled || !this.preEvictAnalyze) return
    if (counter.count >= cfg.maxPerCleanup) return
    if (!this.needsPreEvictAnalysis(asset)) return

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
  }

  async runOnce(now = Date.now()): Promise<CleanupResult> {
    const { dbPath, mediaDir, maxSizeMB } = this.config
    const totalBytesBefore = getDatabaseTotalBytes(dbPath) + getDirectoryBytes(mediaDir)
    const preEvictCounter = { count: 0 }

    let expiredMessagesDeleted = 0
    let expiredMediaEvicted = 0
    let quotaMediaEvicted = 0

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
          await this.maybeAnalyzeBeforeEvict(asset, preEvictCounter)
          await safeUnlink(asset.local_path, this.logger)
          this.repo.markMediaEvicted(asset.sha256)
          expiredMediaEvicted += 1
        }
      } else {
        const { deletedMessages, orphanMedia } = this.repo.deleteExpiredMessages(guildId, cutoff)
        expiredMessagesDeleted += deletedMessages
        for (const asset of orphanMedia) {
          if (asset.category === 'avatar') continue
          await this.maybeAnalyzeBeforeEvict(asset, preEvictCounter)
          await safeUnlink(asset.local_path, this.logger)
          this.repo.markMediaEvicted(asset.sha256)
          expiredMediaEvicted += 1
        }
      }
    }

    // Step 2: Global maxSizeMB quota (evict oldest category='chat' media only; never delete text or avatars)
    const maxBytes = maxSizeMB > 0 ? maxSizeMB * 1024 * 1024 : 0
    let currentBytes = getDatabaseTotalBytes(dbPath) + getDirectoryBytes(mediaDir)

    if (maxBytes > 0 && currentBytes > maxBytes) {
      const seen = new Set<string>()
      while (currentBytes > maxBytes) {
        const batch = this.repo.listOldestStoredChatMedia(EVICTION_BATCH_SIZE)
        const fresh = batch.filter((asset) => {
          if (seen.has(asset.sha256)) return false
          seen.add(asset.sha256)
          return true
        })
        if (fresh.length === 0) break

        for (const asset of fresh) {
          if (asset.category === 'avatar') continue
          await this.maybeAnalyzeBeforeEvict(asset, preEvictCounter)
          const freed = await safeUnlink(asset.local_path, this.logger)
          this.repo.markMediaEvicted(asset.sha256)
          quotaMediaEvicted += 1
          currentBytes -= freed
          if (currentBytes <= maxBytes) break
        }
      }
    }

    // Step 3: Space reclamation
    this.db.incrementalVacuum(200)
    this.db.checkpoint('PASSIVE')

    const dbBytes = getDatabaseTotalBytes(dbPath)
    const mediaBytes = getDirectoryBytes(mediaDir)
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
