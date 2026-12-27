import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'koishi'
import type { SqliteDatabase } from './db/sqlite'
import type { IridiumRepository } from './db/repository'
import type { RetentionCleaner } from './retention/cleaner'
import type {
  AvatarHistoryRecord,
  CleanupResult,
  EnrichedMessage,
  ForwardTreeNode,
  GroupEventQuery,
  GroupEventRecord,
  GuildNameRecord,
  IridiumServiceApi,
  MediaAssetRecord,
  MemberIdentityRecord,
  MessageExpandOptions,
  MessageQuery,
  MessageRef,
  ReactionCountRecord,
  ReactionLogRecord,
} from './types'

export interface IridiumServiceDeps {
  db: SqliteDatabase
  repo: IridiumRepository
  cleaner: RetentionCleaner
  mediaDir: string
  ensureVisionSummary?: (sha256: string) => Promise<string | null>
  ensureTranscript?: (sha256: string) => Promise<string | null>
}

export class IridiumService extends Service implements IridiumServiceApi {
  private readonly deps: IridiumServiceDeps

  constructor(ctx: Context, deps: IridiumServiceDeps) {
    super(ctx, 'iridium', true)
    this.deps = deps
  }

  queryMessages(filter: MessageQuery): EnrichedMessage[] {
    return this.deps.repo.queryMessages(filter)
  }

  getContextWindow(
    ref: MessageRef,
    before = 10,
    after = 10,
    options?: { includeRecalled?: boolean; includeBot?: boolean; expand?: MessageExpandOptions },
  ): EnrichedMessage[] {
    return this.deps.repo.getContextWindow(ref, before, after, options)
  }

  getForwardTree(rootMsgSeq: number): ForwardTreeNode[] {
    return this.deps.repo.getForwardTree(rootMsgSeq)
  }

  getReplyChain(ref: MessageRef, maxDepth = 10): EnrichedMessage[] {
    return this.deps.repo.getReplyChain(ref, maxDepth)
  }

  getReactions(ref: MessageRef): { counts: ReactionCountRecord[]; log: ReactionLogRecord[] } {
    return this.deps.repo.getReactions(ref)
  }

  getGroupEvents(filter?: GroupEventQuery): GroupEventRecord[] {
    return this.deps.repo.getGroupEvents(filter)
  }

  resolveUserByName(guildId: string, query: string): MemberIdentityRecord[] {
    return this.deps.repo.resolveUserByName(guildId, query)
  }

  getMemberHistory(
    guildId: string,
    userId: string,
  ): { identities: MemberIdentityRecord[]; avatars: AvatarHistoryRecord[] } {
    return this.deps.repo.getMemberHistory(guildId, userId)
  }

  getGuildHistory(
    guildId: string,
  ): { names: GuildNameRecord[]; avatars: AvatarHistoryRecord[] } {
    return this.deps.repo.getGuildHistory(guildId)
  }

  getMediaAsset(sha256: string): MediaAssetRecord | null {
    return this.deps.repo.getMediaAsset(sha256)
  }

  async readMediaBuffer(sha256: string): Promise<Buffer | null> {
    const asset = this.deps.repo.getMediaAsset(sha256)
    if (!asset || asset.file_status !== 'stored' || !asset.local_path) {
      return null
    }
    const targetPath = path.isAbsolute(asset.local_path)
      ? asset.local_path
      : path.resolve(this.deps.mediaDir, asset.local_path)
    try {
      return await fs.readFile(targetPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  getMessagesAfterSeq(
    seq: number,
    limit = 100,
    options?: { includeRecalled?: boolean; includeBot?: boolean },
  ): EnrichedMessage[] {
    return this.deps.repo.getMessagesAfterSeq(seq, limit, options)
  }

  async ensureVisionSummary(sha256: string): Promise<string | null> {
    if (this.deps.ensureVisionSummary) {
      return this.deps.ensureVisionSummary(sha256)
    }
    const asset = this.deps.repo.getMediaAsset(sha256)
    return asset?.vision_summary ?? null
  }

  async ensureTranscript(sha256: string): Promise<string | null> {
    if (this.deps.ensureTranscript) {
      return this.deps.ensureTranscript(sha256)
    }
    const asset = this.deps.repo.getMediaAsset(sha256)
    return asset?.transcript_text ?? null
  }

  async backupDatabase(destPath: string): Promise<void> {
    await this.deps.db.backup(destPath)
  }

  async runCleanupNow(): Promise<CleanupResult> {
    return this.deps.cleaner.runOnce()
  }
}
