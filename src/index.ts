import path from 'node:path'
import { Context, Schema } from 'koishi'

const STATUS_ONLINE = 1
import { SqliteDatabase } from './db/sqlite'
import { runMigrations } from './db/migrations'
import { IridiumRepository } from './db/repository'
import { OneBotClient } from './onebot/client'
import { normalizeMsgId, normalizeTimestamp, parseOneBotMessage } from './onebot/parser'
import { attachOneBotTap } from './onebot/tap'
import { JobQueue } from './jobs/queue'
import {
  createPhase1JobHandlers,
  type InsertForwardNodeInput,
  type WorkerRepository,
} from './jobs/workers'
import {
  RetentionCleaner,
  resolveGroupPolicy,
  type EvictableMediaAsset,
  type RetentionRepository,
} from './retention/cleaner'
import {
  AsyncSemaphore,
  prepareVisionFrames,
  processImageForStorage,
} from './media/transcode'
import { createMediaIngestHandler, shouldEnqueueMediaIngest, type MediaIngestPayload } from './media/ingest'
import { RpmLimiter } from './media/rate-limit'
import { VisionAnalyzer, createVisionSummaryHandler } from './media/vision'
import { AsrTranscriber, createAsrTranscribeHandler } from './media/asr'
import { IridiumService } from './service'
import type {
  OneBotEmojiLikeNotice,
  OneBotEssenceNotice,
  OneBotGroupAdminNotice,
  OneBotGroupBanNotice,
  OneBotGroupCardNotice,
  OneBotGroupMemberNotice,
  OneBotGroupUploadNotice,
  OneBotMessageEvent,
  OneBotNoticeEvent,
  OneBotNotifyNotice,
  OneBotRecallNotice,
} from './onebot/types'
import {
  DEFAULT_CONFIG,
  type IridiumConfig,
  type MediaAssetRecord,
  type StoredSegment,
} from './types'

export const name = 'iridium'

export const Config: Schema<IridiumConfig> = Schema.object({
  scope: Schema.union([
    Schema.const('all').description('采集机器人所在全部群（配合黑名单排除）'),
    Schema.const('whitelist').description('仅采集白名单群号'),
  ]).default(DEFAULT_CONFIG.scope).description('群聊采集范围'),
  blacklist: Schema.array(Schema.string()).default(DEFAULT_CONFIG.blacklist).description('黑名单群号（scope=all 时生效）'),
  whitelist: Schema.array(Schema.string()).default(DEFAULT_CONFIG.whitelist).description('白名单群号（scope=whitelist 时生效）'),
  groupOverrides: Schema.dict(
    Schema.object({
      enabled: Schema.boolean().description('是否采集该群'),
      maxDays: Schema.natural().description('该群保留天数（0=永久）'),
      cleanupMode: Schema.union(['media_only', 'all']).description('该群到期清理模式'),
    }),
  ).default({}).description('单群独立策略覆盖') as Schema<IridiumConfig['groupOverrides']>,
  dbPath: Schema.string().default(DEFAULT_CONFIG.dbPath).description('独立 SQLite 数据库路径'),
  mediaDir: Schema.string().default(DEFAULT_CONFIG.mediaDir).description('独立媒体归档目录'),
  maxDays: Schema.natural().default(DEFAULT_CONFIG.maxDays).description('默认保留天数（0 表示永久保留）'),
  cleanupMode: Schema.union([
    Schema.const('media_only').description('仅清理过期聊天媒体文件，保留文本与摘要'),
    Schema.const('all').description('连同过期文本消息一并删除'),
  ]).default(DEFAULT_CONFIG.cleanupMode).description('默认到期清理模式'),
  maxSizeMB: Schema.natural().default(DEFAULT_CONFIG.maxSizeMB).description('总空间上限（MB，超限仅淘汰最旧聊天媒体，绝不删文本）'),
  cleanupIntervalHours: Schema.number().min(0.5).default(DEFAULT_CONFIG.cleanupIntervalHours).description('定期清理间隔（小时）'),
  backfillOnStart: Schema.boolean().default(DEFAULT_CONFIG.backfillOnStart).description('启动/重连时补拉最近缺失群消息'),
  backfillLimit: Schema.natural().min(10).max(500).default(DEFAULT_CONFIG.backfillLimit).description('单群单次补拉消息上限'),
  maxForwardDepth: Schema.natural().min(1).max(10).default(DEFAULT_CONFIG.maxForwardDepth).description('嵌套合并转发最大展开深度'),
  avatarCheckIntervalHours: Schema.number().min(1).default(DEFAULT_CONFIG.avatarCheckIntervalHours).description('同一用户/群头像检测节流间隔（小时）'),
  analyzeBotMedia: Schema.boolean().default(DEFAULT_CONFIG.analyzeBotMedia).description('是否对 Bot 自身发送的图片/语音触发 AI 分析（默认关闭防自回环）'),
  maxJsonCardBytes: Schema.natural().min(1024).default(DEFAULT_CONFIG.maxJsonCardBytes).description('JSON 分享卡片原样保留字节上限（超出仅存核心字段）'),
  jobConcurrency: Schema.natural().min(1).max(8).default(DEFAULT_CONFIG.jobConcurrency).description('后台异步任务并发数'),
  media: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.media.enabled).description('启用媒体下载与归档'),
    staticMaxSide: Schema.natural().min(256).default(DEFAULT_CONFIG.media.staticMaxSide).description('静态图最大边长（px）'),
    webpQuality: Schema.natural().min(30).max(100).default(DEFAULT_CONFIG.media.webpQuality).description('静态图 WebP 压缩质量'),
    skipTranscodeUnderKB: Schema.natural().default(DEFAULT_CONFIG.media.skipTranscodeUnderKB).description('小 JPG/WebP 免转码阈值（KB）'),
    gifPassThroughMaxKB: Schema.natural().default(DEFAULT_CONFIG.media.gifPassThroughMaxKB).description('GIF 原样直存阈值（KB）'),
    avatarMaxSide: Schema.natural().min(64).default(DEFAULT_CONFIG.media.avatarMaxSide).description('历史头像最大边长（px）'),
    avatarWebpQuality: Schema.natural().min(30).max(100).default(DEFAULT_CONFIG.media.avatarWebpQuality).description('历史头像 WebP 压缩质量'),
    downloadVoice: Schema.boolean().default(DEFAULT_CONFIG.media.downloadVoice).description('是否下载语音原文件'),
    maxVoiceMB: Schema.number().min(0.5).default(DEFAULT_CONFIG.media.maxVoiceMB).description('单条语音下载上限（MB）'),
    downloadVideo: Schema.boolean().default(DEFAULT_CONFIG.media.downloadVideo).description('是否下载视频原文件（默认关闭）'),
    maxVideoMB: Schema.number().min(1).default(DEFAULT_CONFIG.media.maxVideoMB).description('单个视频下载上限（MB）'),
    downloadFiles: Schema.boolean().default(DEFAULT_CONFIG.media.downloadFiles).description('是否下载群文件（默认关闭）'),
    maxFileMB: Schema.number().min(1).default(DEFAULT_CONFIG.media.maxFileMB).description('单个群文件下载上限（MB）'),
    fileExtWhitelist: Schema.array(Schema.string()).default(DEFAULT_CONFIG.media.fileExtWhitelist).description('群文件自动归档后缀白名单'),
    maxDownloadBytes: Schema.natural().default(DEFAULT_CONFIG.media.maxDownloadBytes).description('单文件下载字节硬上限'),
    downloadTimeoutMs: Schema.natural().min(1000).default(DEFAULT_CONFIG.media.downloadTimeoutMs ?? 30_000).description('媒体下载超时（ms）'),
    allowPrivateUrls: Schema.boolean().default(DEFAULT_CONFIG.media.allowPrivateUrls ?? false).description('是否允许下载内网/回环地址媒体（默认关闭防 SSRF）'),
  }).description('媒体下载与分级转码配置'),
  vision: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.vision.enabled).description('启用 OpenAI 兼容视觉模型摘要'),
    baseUrl: Schema.string().default(DEFAULT_CONFIG.vision.baseUrl).description('视觉模型 API Base URL（如 https://api.example.com/v1）'),
    apiKey: Schema.string().role('secret').default(DEFAULT_CONFIG.vision.apiKey).description('视觉模型 API Key'),
    model: Schema.string().default(DEFAULT_CONFIG.vision.model).description('视觉模型名称'),
    triggerMode: Schema.union([
      Schema.const('all').description('去重后全量图片/表情自动生成摘要'),
      Schema.const('non_sticker').description('仅普通图片自动生成摘要（跳过表情包/动图）'),
      Schema.const('on_demand').description('仅在上层插件按需调用或淘汰兜底时生成'),
    ]).default(DEFAULT_CONFIG.vision.triggerMode).description('视觉摘要触发策略'),
    rpmLimit: Schema.natural().default(DEFAULT_CONFIG.vision.rpmLimit).description('每分钟请求上限（0=不限流）'),
    maxImageSide: Schema.natural().min(256).default(DEFAULT_CONFIG.vision.maxImageSide).description('送入视觉模型的图片最大边长（px）'),
    timeoutMs: Schema.natural().min(1000).default(DEFAULT_CONFIG.vision.timeoutMs).description('视觉模型请求超时（ms）'),
    prompt: Schema.string().default(DEFAULT_CONFIG.vision.prompt).description('视觉摘要提示词'),
  }).description('视觉模型摘要配置'),
  asr: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.asr.enabled).description('启用云端 OpenAI 兼容 ASR 语音转文字'),
    baseUrl: Schema.string().default(DEFAULT_CONFIG.asr.baseUrl).description('ASR API Base URL'),
    apiKey: Schema.string().role('secret').default(DEFAULT_CONFIG.asr.apiKey).description('ASR API Key'),
    model: Schema.string().default(DEFAULT_CONFIG.asr.model).description('ASR 模型名称'),
    rpmLimit: Schema.natural().default(DEFAULT_CONFIG.asr.rpmLimit).description('每分钟请求上限（0=不限流）'),
    timeoutMs: Schema.natural().min(1000).default(DEFAULT_CONFIG.asr.timeoutMs).description('ASR 请求超时（ms）'),
  }).description('云端语音转文字配置（可选）'),
  analyzeBeforeEvict: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.analyzeBeforeEvict.enabled).description('淘汰聊天媒体文件前先补跑缺失的 AI 摘要/转写'),
    timeoutMs: Schema.natural().min(1000).default(DEFAULT_CONFIG.analyzeBeforeEvict.timeoutMs).description('单个文件淘汰前分析超时（ms）'),
    maxPerCleanup: Schema.natural().min(1).default(DEFAULT_CONFIG.analyzeBeforeEvict.maxPerCleanup).description('单次清理最多补跑分析数量'),
  }).description('淘汰前 AI 分析兜底（可选）'),
})

function resolvePath(ctx: Context, rawPath: string): string {
  if (rawPath === ':memory:' || path.isAbsolute(rawPath)) return rawPath
  return path.resolve(ctx.baseDir || process.cwd(), rawPath)
}

function toEvictable(asset: MediaAssetRecord): EvictableMediaAsset {
  return {
    sha256: asset.sha256,
    category: asset.category,
    kind: asset.kind,
    local_path: asset.local_path,
    size_bytes: asset.size_bytes,
    last_used_at: asset.last_used_at,
    vision_status: asset.vision_status,
    asr_status: asset.asr_status,
  }
}

export function apply(ctx: Context, rawConfig: Partial<IridiumConfig> = {}): void {
  const config: IridiumConfig = {
    ...DEFAULT_CONFIG,
    ...rawConfig,
    media: { ...DEFAULT_CONFIG.media, ...rawConfig.media },
    vision: { ...DEFAULT_CONFIG.vision, ...rawConfig.vision },
    asr: { ...DEFAULT_CONFIG.asr, ...rawConfig.asr },
    analyzeBeforeEvict: { ...DEFAULT_CONFIG.analyzeBeforeEvict, ...rawConfig.analyzeBeforeEvict },
  }
  const logger = ctx.logger('iridium')
  const dbPath = resolvePath(ctx, config.dbPath)
  const mediaDir = resolvePath(ctx, config.mediaDir)

  const db = new SqliteDatabase(dbPath)
  runMigrations(db)
  const repo = new IridiumRepository(db)
  const recoveredStates = repo.recoverStaleStates()
  if (recoveredStates.evicting || recoveredStates.visionPending || recoveredStates.asrPending) {
    logger.info(
      'recovered stale media states: evicting=%d vision_pending=%d asr_pending=%d',
      recoveredStates.evicting,
      recoveredStates.visionPending,
      recoveredStates.asrPending,
    )
  }

  logger.info('database initialized (%s) at %s', db.driverName, dbPath)

  const clientsBySelfId = new Map<string, OneBotClient>()
  const backfillCooldown = new Map<string, number>()
  const avatarEnqueueThrottle = new Map<string, number>()
  const avatarCooldownMs = Math.max(0, config.avatarCheckIntervalHours * 3_600_000)
  const sharpSemaphore = new AsyncSemaphore(1)
  const visionLimiter = new RpmLimiter(config.vision.rpmLimit)
  const asrLimiter = new RpmLimiter(config.asr.rpmLimit)

  const visionAnalyzer = new VisionAnalyzer({
    config: config.vision,
    repo,
    mediaDir,
    limiter: visionLimiter,
    prepareFrames: (data, maxSide, opts) =>
      prepareVisionFrames(data, maxSide, {
        semaphore: sharpSemaphore,
        contentType: opts?.contentType,
      }),
    logger,
  })

  const asrTranscriber = new AsrTranscriber({
    config: config.asr,
    repo,
    mediaDir,
    limiter: asrLimiter,
    logger,
  })

  function getOrCreateClient(bot: unknown): OneBotClient | null {
    if (!bot || typeof bot !== 'object') return null
    const botLike = bot as { selfId?: string | number; internal?: { _request?: unknown } }
    if (!botLike.internal || typeof botLike.internal._request !== 'function') return null
    const client = new OneBotClient(
      botLike as {
        selfId?: string | number
        internal: { _request: (a: string, p?: Record<string, unknown>) => Promise<unknown> }
      },
    )
    if (botLike.selfId !== undefined) {
      clientsBySelfId.set(String(botLike.selfId), client)
    }
    return client
  }

  function getClientBySelfId(selfId: string): OneBotClient | null {
    const cached = clientsBySelfId.get(selfId)
    if (cached) return cached
    for (const bot of ctx.bots) {
      if (bot.platform === 'onebot' && String(bot.selfId) === selfId) {
        return getOrCreateClient(bot)
      }
    }
    return null
  }

  function isGuildEnabled(guildId: string): boolean {
    return resolveGroupPolicy(config, guildId).enabled
  }

  let queue!: JobQueue

  function createWorkerRepoAdapter(): WorkerRepository {
    return {
      insertForwardNodes(rootMsgSeq: number, nodes: InsertForwardNodeInput[]): number {
        const rootMsg = repo.resolveRef({ seq: rootMsgSeq })
        const result = repo.insertForwardNodes(
          rootMsgSeq,
          nodes.map((node) => {
            let parsedSegments: StoredSegment[] = node.segments ?? []
            if (parsedSegments.length === 0 && node.segmentsJson) {
              try {
                const candidate = JSON.parse(node.segmentsJson)
                if (Array.isArray(candidate)) parsedSegments = candidate
              } catch {
                parsedSegments = []
              }
            }
            return {
              parentIndex: node.parentNodeIndex,
              forwardId: node.forwardId,
              depth: node.depth,
              nodeIndex: node.nodeIndex,
              senderId: node.senderId,
              senderName: node.senderName,
              replyToMsgId: node.replyToMsgId,
              segments: parsedSegments,
              plainText: node.plainText,
              timestamp: node.timestamp,
              mentions: node.mentions,
              links: node.links,
              mediaPlaceholders: node.mediaPlaceholders?.map((m) => ({
                segIndex: m.segIndex,
                idx: m.idx,
                sourceUrl: m.sourceUrl,
                fileName: m.fileName,
                sizeBytes: m.sizeBytes,
                subType: m.subType,
                summaryHint: m.summaryHint,
              })),
            }
          }),
        )

        if (config.media.enabled && result.mediaPlaceholderIds.length > 0 && rootMsg) {
          let offset = 0
          for (let i = 0; i < nodes.length; i++) {
            const placeholders = nodes[i].mediaPlaceholders ?? []
            const forwardNodeId = result.nodeIds[i] ?? null
            for (const m of placeholders) {
              const mediaRefId = result.mediaPlaceholderIds[offset++]
              if (mediaRefId === undefined) continue
              const payload: MediaIngestPayload = {
                mediaRefId,
                guildId: rootMsg.guild_id,
                msgSeq: null,
                forwardNodeId,
                kind: m.kind,
                sourceUrl: m.sourceUrl,
                fileName: m.fileName,
                sizeBytes: m.sizeBytes,
                subType: m.subType,
                isBot: Boolean(rootMsg.is_bot),
                selfId: rootMsg.self_id,
                timestamp: nodes[i].timestamp,
              }
              if (shouldEnqueueMediaIngest(payload, config.media)) {
                queue.enqueue('media_ingest', payload, { priority: 6 })
              }
            }
          }
        }

        return result.nodeIds.length
      },
      updateReplySnapshot: (msgSeq, snapshot) => repo.updateReplySnapshot(msgSeq, snapshot),
      getMediaAsset: (sha256) => repo.getMediaAsset(sha256),
      upsertMediaAsset: (asset) =>
        repo.upsertMediaAsset({
          sha256: asset.sha256,
          category: asset.category,
          kind: asset.kind,
          mime: asset.mime,
          localPath: asset.localPath,
          fileStatus: asset.fileStatus,
          sizeBytes: asset.sizeBytes,
          width: asset.width,
          height: asset.height,
          createdAt: asset.now,
          lastUsedAt: asset.now,
        }),
      upsertAvatarHistory: (entityType, entityId, sha256, timestamp) =>
        repo.upsertAvatarHistory(entityType, entityId, sha256, timestamp),
    }
  }

  function createRetentionRepoAdapter(): RetentionRepository {
    return {
      listGuildIds: () => {
        const rows = db
          .prepare('SELECT DISTINCT guild_id FROM messages')
          .all<{ guild_id: string }>()
        return rows.map((r) => r.guild_id)
      },
      findExpiredChatMedia: (guildId, cutoffMs) =>
        repo.findExpiredChatMediaForGuild(guildId, cutoffMs).map(toEvictable),
      deleteExpiredMessages: (guildId, cutoffMs) => {
        let deletedMessages = 0
        while (true) {
          const seqs = repo.getExpiredGuildMessages(guildId, cutoffMs, 500).map((r) => r.seq)
          if (seqs.length === 0) break
          deletedMessages += repo.deleteMessagesBySeq(seqs)
        }
        // Return orphans without deleting DB rows yet; cleaner unlinks files first then calls deleteOrphanAsset
        const orphans = repo.findOrphanChatMedia()
        const orphanMedia: EvictableMediaAsset[] = orphans.map((o) => ({
          sha256: o.sha256,
          category: 'chat',
          local_path: o.local_path,
          size_bytes: 0,
          last_used_at: 0,
        }))
        return { deletedMessages, orphanMedia }
      },
      deleteOrphanAsset: (sha256) => repo.deleteMediaAssetBySha(sha256),
      listOldestStoredChatMedia: (limit) => repo.getChatMediaForQuota(limit).map(toEvictable),
      markMediaEvicting: (sha256) => {
        if (sha256) repo.markMediaEvicting(sha256)
      },
      evictMediaAssetIfStatus: (sha256, expectedStatus) =>
        sha256 ? repo.evictMediaAssetIfStatus(sha256, expectedStatus) : false,
      markMediaEvicted: (sha256) => {
        if (sha256) repo.evictMediaAsset(sha256)
      },
      pruneJobs: (doneCutoffMs, failedCutoffMs) => repo.pruneJobs(doneCutoffMs, failedCutoffMs),
    }
  }

  function ingestOneBotMessage(
    selfId: string,
    raw: OneBotMessageEvent,
    isBotOverride?: boolean,
  ): void {
    const guildId = raw.group_id !== undefined ? String(raw.group_id) : ''
    if (!guildId || !isGuildEnabled(guildId)) return

    const msgId = normalizeMsgId(raw.message_id)
    if (!msgId) return

    const userId = String(raw.user_id ?? raw.sender?.user_id ?? '')
    const isBot =
      isBotOverride !== undefined
        ? isBotOverride
        : raw.post_type === 'message_sent' || (Boolean(selfId) && userId === selfId)
    const timestamp = normalizeTimestamp(raw.time)
    const messageSeq =
      raw.message_seq !== undefined && raw.message_seq !== null && Number.isFinite(Number(raw.message_seq))
        ? Number(raw.message_seq)
        : null

    const parsed = parseOneBotMessage(raw.message ?? raw.raw_message ?? [], {
      maxJsonCardBytes: config.maxJsonCardBytes,
    })

    const replyTarget = parsed.replyToMsgId
      ? repo.resolveRef({ guildId, msgId: parsed.replyToMsgId })
      : null

    const result = repo.ingestMessage({
      guildId,
      msgId,
      messageSeq,
      channelId: guildId,
      selfId,
      userId,
      timestamp,
      segments: parsed.segments,
      plainText: parsed.plainText,
      replyToMsgId: parsed.replyToMsgId,
      replyToUserId: replyTarget?.user_id ?? null,
      hasMedia: parsed.flags.hasMedia,
      hasLink: parsed.flags.hasLink,
      hasForward: parsed.flags.hasForward,
      hasFile: parsed.flags.hasFile,
      isBot,
      mentions: parsed.mentions,
      links: parsed.links,
      mediaPlaceholders: parsed.mediaPlaceholders.map((m) => ({
        segIndex: m.segIndex,
        idx: m.idx,
        sourceUrl: m.sourceUrl,
        fileName: m.fileName,
        sizeBytes: m.sizeBytes,
        subType: m.subType,
        summaryHint: m.summaryHint,
      })),
      senderIdentity: userId
        ? {
            guildId,
            userId,
            nickname: raw.sender?.nickname ?? '',
            card: raw.sender?.card ?? '',
            role: raw.sender?.role ?? '',
            title: raw.sender?.title ?? '',
          }
        : undefined,
      guildName: raw.group_name ?? null,
    })

    if (!result.inserted) return

    const saved = repo.resolveRef({ seq: result.seq })
    if (saved) {
      ctx.emit('iridium/message', saved)
    }

    // Enqueue atomic media_ingest jobs (pre-filtered by policy & downloadable URL)
    if (config.media.enabled) {
      for (let i = 0; i < parsed.mediaPlaceholders.length; i++) {
        const m = parsed.mediaPlaceholders[i]
        const mediaRefId = result.mediaPlaceholderIds[i]
        if (mediaRefId === undefined) continue
        const payload: MediaIngestPayload = {
          mediaRefId,
          guildId,
          msgSeq: result.seq,
          forwardNodeId: null,
          kind: m.kind,
          sourceUrl: m.sourceUrl,
          fileName: m.fileName,
          sizeBytes: m.sizeBytes,
          subType: m.subType,
          isBot,
          selfId,
          timestamp,
        }
        if (shouldEnqueueMediaIngest(payload, config.media)) {
          queue.enqueue('media_ingest', payload, { priority: 12 })
        }
      }
    }

    // Enqueue async cold-path jobs
    for (const forwardId of parsed.forwardIds) {
      queue.enqueue(
        'forward_expand',
        { rootMsgSeq: result.seq, guildId, msgId, selfId, forwardId },
        { priority: 10, dedupe: true },
      )
    }

    if (parsed.replyToMsgId && !replyTarget) {
      queue.enqueue(
        'reply_backfill',
        { msgSeq: result.seq, guildId, replyToMsgId: parsed.replyToMsgId, selfId },
        { priority: 8, dedupe: true },
      )
    }

    const nowMs = Date.now()
    if (avatarEnqueueThrottle.size > 2000 && avatarCooldownMs > 0) {
      for (const [k, seenAt] of avatarEnqueueThrottle) {
        if (nowMs - seenAt >= avatarCooldownMs) avatarEnqueueThrottle.delete(k)
      }
    }
    if (userId) {
      const userKey = `user:${userId}`
      const lastUserCheck = avatarEnqueueThrottle.get(userKey)
      if (avatarCooldownMs <= 0 || lastUserCheck === undefined || nowMs - lastUserCheck >= avatarCooldownMs) {
        avatarEnqueueThrottle.set(userKey, nowMs)
        queue.enqueue(
          'avatar_check',
          { entityType: 'user', entityId: userId },
          { priority: 1, dedupe: true },
        )
      }
    }
    const guildKey = `guild:${guildId}`
    const lastGuildCheck = avatarEnqueueThrottle.get(guildKey)
    if (avatarCooldownMs <= 0 || lastGuildCheck === undefined || nowMs - lastGuildCheck >= avatarCooldownMs) {
      avatarEnqueueThrottle.set(guildKey, nowMs)
      queue.enqueue(
        'avatar_check',
        { entityType: 'guild', entityId: guildId },
        { priority: 1, dedupe: true },
      )
    }
  }

  function handleNotice(bot: unknown, notice: OneBotNoticeEvent): void {
    const guildId = notice.group_id !== undefined ? String(notice.group_id) : ''
    if (!guildId || !isGuildEnabled(guildId)) return

    const selfId = String(
      (notice as { self_id?: string | number }).self_id ??
        (bot as { selfId?: string | number })?.selfId ??
        '',
    )
    const timestamp = normalizeTimestamp((notice as { time?: number }).time)

    switch (notice.notice_type) {
      case 'group_msg_emoji_like': {
        const ev = notice as OneBotEmojiLikeNotice
        const msgId = normalizeMsgId(ev.message_id)
        const userId = String(ev.operator_id ?? ev.user_id ?? '')
        const action: 'add' | 'remove' =
          ev.sub_type === 'remove' || ev.is_add === false ? 'remove' : 'add'
        // Strictly store local messages.seq (never OneBot per-group message_seq)
        const msgSeq = repo.resolveRef({ guildId, msgId })?.seq ?? null

        const likes = Array.isArray(ev.likes) ? ev.likes : []
        for (const item of likes) {
          const emojiId = String(item.emoji_id)
          const count =
            typeof item.count === 'number' && Number.isFinite(item.count)
              ? item.count
              : null
          repo.recordReaction({
            guildId,
            msgId,
            msgSeq,
            emojiId,
            userId,
            action,
            count,
            timestamp,
          })
          ctx.emit('iridium/reaction-changed', {
            guildId,
            msgId,
            msgSeq,
            emojiId,
            userId,
            action,
            count,
            timestamp,
          })
        }
        break
      }

      case 'group_recall': {
        const ev = notice as OneBotRecallNotice
        const msgId = normalizeMsgId(ev.message_id)
        const recalledBy = String(ev.operator_id ?? ev.user_id ?? '')
        const msgSeq = repo.markRecalled(guildId, msgId, recalledBy, timestamp)
        const groupEv = repo.insertGroupEvent({
          guildId,
          type: 'group_recall',
          operatorId: recalledBy,
          targetId: String(ev.user_id ?? ''),
          payload: { msgId, msgSeq, selfId },
          timestamp,
        })
        ctx.emit('iridium/message-recalled', {
          guildId,
          msgId,
          msgSeq,
          recalledBy,
          recalledAt: timestamp,
        })
        ctx.emit('iridium/group-event', groupEv)
        break
      }

      case 'group_ban': {
        const ev = notice as OneBotGroupBanNotice
        const groupEv = repo.insertGroupEvent({
          guildId,
          type: ev.sub_type === 'lift_ban' ? 'group_unban' : 'group_ban',
          operatorId: String(ev.operator_id ?? ''),
          targetId: String(ev.user_id ?? ''),
          payload: { duration: ev.duration, subType: ev.sub_type },
          timestamp,
        })
        ctx.emit('iridium/group-event', groupEv)
        break
      }

      case 'group_increase':
      case 'group_decrease': {
        const ev = notice as OneBotGroupMemberNotice
        const groupEv = repo.insertGroupEvent({
          guildId,
          type: ev.notice_type,
          operatorId: ev.operator_id !== undefined ? String(ev.operator_id) : null,
          targetId: String(ev.user_id ?? ''),
          payload: { subType: ev.sub_type },
          timestamp,
        })
        ctx.emit('iridium/group-event', groupEv)
        break
      }

      case 'group_admin': {
        const ev = notice as OneBotGroupAdminNotice
        const groupEv = repo.insertGroupEvent({
          guildId,
          type: 'group_admin',
          operatorId: null,
          targetId: String(ev.user_id ?? ''),
          payload: { subType: ev.sub_type },
          timestamp,
        })
        ctx.emit('iridium/group-event', groupEv)
        break
      }

      case 'group_card': {
        const ev = notice as OneBotGroupCardNotice
        const groupEv = repo.insertGroupEvent({
          guildId,
          type: 'group_card',
          operatorId: null,
          targetId: String(ev.user_id ?? ''),
          payload: { cardNew: ev.card_new, cardOld: ev.card_old },
          timestamp,
        })
        ctx.emit('iridium/group-event', groupEv)
        break
      }

      case 'essence': {
        const ev = notice as OneBotEssenceNotice
        const groupEv = repo.insertGroupEvent({
          guildId,
          type: ev.sub_type === 'delete' ? 'essence_remove' : 'essence_add',
          operatorId: ev.operator_id !== undefined ? String(ev.operator_id) : null,
          targetId: String(ev.sender_id ?? ev.user_id ?? ''),
          payload: {
            msgId: normalizeMsgId(ev.message_id),
            messageSeq: ev.message_seq ?? null,
          },
          timestamp,
        })
        ctx.emit('iridium/group-event', groupEv)
        break
      }

      case 'notify': {
        const ev = notice as OneBotNotifyNotice
        const groupEv = repo.insertGroupEvent({
          guildId,
          type: `notify_${ev.sub_type}`,
          operatorId: ev.user_id !== undefined ? String(ev.user_id) : null,
          targetId: ev.target_id !== undefined ? String(ev.target_id) : null,
          payload: { title: ev.title, honorType: ev.honor_type },
          timestamp,
        })
        ctx.emit('iridium/group-event', groupEv)
        break
      }

      case 'group_upload': {
        const ev = notice as OneBotGroupUploadNotice
        const groupEv = repo.insertGroupEvent({
          guildId,
          type: 'group_upload',
          operatorId: String(ev.user_id ?? ''),
          targetId: null,
          payload: ev.file ?? {},
          timestamp,
        })
        ctx.emit('iridium/group-event', groupEv)
        break
      }

      default:
        break
    }
  }

  const phase1Handlers = createPhase1JobHandlers({
    repo: createWorkerRepoAdapter(),
    getClient: getClientBySelfId,
    parseMessage: (message, opts) => {
      const p = parseOneBotMessage(message, {
        maxJsonCardBytes: opts?.maxJsonCardBytes ?? config.maxJsonCardBytes,
      })
      return {
        segments: p.segments,
        plainText: p.plainText,
        replyToMsgId: p.replyToMsgId,
        forwardIds: p.forwardIds,
        mentions: p.mentions,
        links: p.links,
        mediaPlaceholders: p.mediaPlaceholders,
      }
    },
    mediaDir,
    maxForwardDepth: config.maxForwardDepth,
    avatarCheckIntervalHours: config.avatarCheckIntervalHours,
    maxJsonCardBytes: config.maxJsonCardBytes,
    processAvatarImage: (data, contentType) =>
      processImageForStorage(data, 'avatar', config.media, {
        semaphore: sharpSemaphore,
        contentType,
      }),
    emitForwardReady: (ev) => ctx.emit('iridium/forward-ready', ev),
    emitMediaReady: (ev) => ctx.emit('iridium/media-ready', ev),
    ingestOneBotMessage: (selfId, msg, isBot) => ingestOneBotMessage(selfId, msg, isBot),
    logger,
  })

  const mediaIngestHandler = createMediaIngestHandler({
    config: {
      mediaDir,
      media: config.media,
      vision: { enabled: config.vision.enabled, triggerMode: config.vision.triggerMode },
      asr: { enabled: config.asr.enabled },
      analyzeBotMedia: config.analyzeBotMedia,
    },
    repo: {
      getMediaAsset: (sha256) => repo.getMediaAsset(sha256),
      upsertMediaAsset: (asset) =>
        repo.upsertMediaAsset({
          sha256: asset.sha256,
          category: asset.category,
          kind: asset.kind,
          mime: asset.mime,
          localPath: asset.localPath,
          fileStatus: asset.fileStatus,
          sizeBytes: asset.sizeBytes,
          width: asset.width,
          height: asset.height,
          createdAt: asset.now,
          lastUsedAt: asset.now,
        }),
      linkMessageMedia: (mediaRefId, sha256, clearSourceUrl) =>
        repo.linkMessageMedia(mediaRefId, sha256, clearSourceUrl),
      markMessageMediaFailed: (mediaRefId) => repo.markMessageMediaFailed(mediaRefId),
    },
    getClient: (selfId) => {
      const client = getClientBySelfId(selfId)
      if (!client) return null
      return {
        getRecord: async (file, outFormat) => {
          const res = await client.getRecord(file, outFormat)
          if (res && typeof res === 'object') {
            return res as { url?: string; file?: string }
          }
          return null
        },
      }
    },
    enqueueJob: (type, payload, opts) => {
      queue.enqueue(type, payload, opts)
    },
    emitMediaReady: (ev) => ctx.emit('iridium/media-ready', ev),
    semaphore: sharpSemaphore,
    logger,
  })

  queue = new JobQueue({
    db,
    concurrency: config.jobConcurrency,
    handlers: {
      ...phase1Handlers,
      media_ingest: mediaIngestHandler,
      vision_summary: createVisionSummaryHandler(visionAnalyzer),
      asr_transcribe: createAsrTranscribeHandler(asrTranscriber),
    },
    logger,
  })

  const cleaner = new RetentionCleaner({
    config: {
      scope: config.scope,
      blacklist: config.blacklist,
      whitelist: config.whitelist,
      groupOverrides: config.groupOverrides,
      dbPath,
      mediaDir,
      maxDays: config.maxDays,
      cleanupMode: config.cleanupMode,
      maxSizeMB: config.maxSizeMB,
      analyzeBeforeEvict: config.analyzeBeforeEvict,
    },
    db,
    repo: createRetentionRepoAdapter(),
    preEvictAnalyze: async (asset, signal) => {
      if (asset.kind === 'audio' && config.asr.enabled) {
        await asrTranscriber.transcribeAsset(asset.sha256, { signal })
      } else if (
        (asset.kind === 'image' || asset.kind === 'sticker' || asset.kind === 'animated') &&
        config.vision.enabled
      ) {
        await visionAnalyzer.analyzeAsset(asset.sha256, { signal })
      }
    },
    emitQuotaWarning: (ev) => {
      logger.warn(
        'quota exceeded after cleanup: total=%.1fMB limit=%dMB evicted=%d',
        ev.totalBytes / 1024 / 1024,
        config.maxSizeMB,
        ev.evictedCount,
      )
      ctx.emit('iridium/quota-warning', ev)
    },
    logger,
  })

  // Register ctx.iridium service properly via Cordis plugin class mounting
  ctx.plugin(IridiumService, {
    db,
    repo,
    cleaner,
    mediaDir,
    ensureVisionSummary: (sha256: string) => visionAnalyzer.analyzeAsset(sha256),
    ensureTranscript: (sha256: string) => asrTranscriber.transcribeAsset(sha256),
  })

  async function backfillForBot(bot: unknown): Promise<void> {
    if (!config.backfillOnStart) return
    const client = getOrCreateClient(bot)
    if (!client) return
    const selfId = String((bot as { selfId?: string | number }).selfId ?? '')
    try {
      const groups = await client.getGroupList()
      const now = Date.now()
      for (const group of groups) {
        const gid = String((group as { group_id?: string | number }).group_id ?? '')
        if (!gid || !isGuildEnabled(gid)) continue
        const lastRun = backfillCooldown.get(gid) ?? 0
        if (now - lastRun < 60_000) continue
        backfillCooldown.set(gid, now)

        try {
          const cursor = repo.getMaxMessageSeq(gid)
          const { messages } = await client.getGroupMsgHistory(gid, {
            count: config.backfillLimit,
          })
          let ingested = 0
          for (const msg of messages) {
            const mSeq =
              msg.message_seq !== undefined && msg.message_seq !== null
                ? Number(msg.message_seq)
                : null
            if (cursor !== null && mSeq !== null && mSeq <= cursor) continue
            ingestOneBotMessage(selfId, { ...msg, group_id: msg.group_id ?? gid })
            ingested++
          }
          if (ingested > 0) {
            logger.debug('backfilled %d messages for group %s', ingested, gid)
          }
        } catch (err) {
          logger.warn('backfill failed for group %s: %s', gid, err)
        }
      }
    } catch (err) {
      logger.warn('getGroupList failed during backfill: %s', err)
    }
  }

  // Attach non-invasive OneBot raw WS tap + ctx.on('send') hook
  const disposeTap = attachOneBotTap(
    ctx,
    {
      onNotice: handleNotice,
      onRawMessage: (bot, raw) => {
        getOrCreateClient(bot)
        const selfId = String(
          raw.self_id ?? (bot as { selfId?: string | number })?.selfId ?? '',
        )
        ingestOneBotMessage(selfId, raw)
      },
      onBotSent: (bot, guildId, msgId) => {
        if (!isGuildEnabled(guildId)) return
        getOrCreateClient(bot)
        const selfId = String((bot as { selfId?: string | number })?.selfId ?? '')
        queue.enqueue('send_backfill', { guildId, msgId, selfId }, { priority: 9, delayMs: 300, dedupe: true })
      },
    },
    logger,
  )

  // Recover crashed jobs and start background queue
  queue.recoverRunning()
  queue.start()

  // Periodic backfill on reconnect / ready
  ctx.on('ready', () => {
    for (const bot of ctx.bots) {
      if (bot.platform === 'onebot') {
        void backfillForBot(bot)
      }
    }
  })

  ctx.on('bot-status-updated', (bot) => {
    if (bot.platform === 'onebot' && bot.status === STATUS_ONLINE) {
      void backfillForBot(bot)
    }
  })

  // Periodic retention cleanup
  const cleanupMs = Math.max(30 * 60_000, config.cleanupIntervalHours * 3_600_000)
  const cleanupTimer = ctx.setInterval(() => {
    void cleaner.runOnce().catch((err) => logger.warn('scheduled cleanup failed: %s', err))
  }, cleanupMs)

  // Periodic passive WAL checkpoint (every 15 min)
  const checkpointTimer = ctx.setInterval(() => {
    try {
      db.checkpoint('PASSIVE')
    } catch (err) {
      logger.debug('periodic WAL checkpoint error: %s', err)
    }
  }, 15 * 60_000)

  // HMR-safe graceful shutdown
  ctx.on('dispose', async () => {
    disposeTap()
    cleanupTimer()
    checkpointTimer()
    visionLimiter.dispose()
    asrLimiter.dispose()
    visionAnalyzer.dispose()
    asrTranscriber.dispose()
    await Promise.all([cleaner.stop(5000), queue.stop(5000)])
    try {
      db.checkpoint('TRUNCATE')
    } catch (err) {
      logger.warn('final WAL checkpoint failed: %s', err)
    }
    db.close()
    logger.info('disposed cleanly')
  })
}

export * from './types'
export * from './onebot/types'
export { SqliteDatabase } from './db/sqlite'
export { runMigrations, LATEST_SCHEMA_VERSION } from './db/migrations'
export { IridiumRepository } from './db/repository'
export { IridiumService } from './service'
export { JobQueue, PermanentJobError, isPermanentError } from './jobs/queue'
export { RetentionCleaner, resolveGroupPolicy } from './retention/cleaner'
export { parseOneBotMessage, normalizeMsgId, normalizeTimestamp, extractDomain } from './onebot/parser'
export { OneBotClient, OneBotApiError, unwrapResponse } from './onebot/client'
export {
  AsyncSemaphore,
  detectMediaFormat,
  processImageForStorage,
  prepareVisionFrames,
} from './media/transcode'
export {
  createMediaIngestHandler,
  shouldEnqueueVision,
  shouldEnqueueAsr,
} from './media/ingest'
export { RpmLimiter } from './media/rate-limit'
export { VisionAnalyzer, stripThinkingBlocks, createVisionSummaryHandler } from './media/vision'
export {
  AsrTranscriber,
  isSilkBuffer,
  pcm16ToWav,
  decodeAudioForAsr,
  createAsrTranscribeHandler,
} from './media/asr'
