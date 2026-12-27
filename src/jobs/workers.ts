import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { OneBotForwardNode, OneBotMessageEvent, OneBotSegment } from '../onebot/types'
import type {
  ForwardReadyEvent,
  JobType,
  MediaAssetRecord,
  MediaCategory,
  MediaFileStatus,
  MediaKind,
  MediaReadyEvent,
  ReplySnapshot,
  StoredSegment,
} from '../types'
import { PermanentJobError, type JobHandler, type JobQueueLogger } from './queue'
import { combineAbortSignals } from '../utils/runtime'

export interface ForwardExpandPayload {
  rootMsgSeq: number
  guildId: string
  msgId: string
  selfId: string
  forwardId: string
}

export interface ReplyBackfillPayload {
  msgSeq: number
  guildId: string
  replyToMsgId: string
  selfId: string
}

export interface SendBackfillPayload {
  guildId: string
  msgId: string
  selfId: string
}

export interface AvatarCheckPayload {
  entityType: 'user' | 'guild'
  entityId: string
  timestamp: number
}

export interface ParsedForwardMediaPlaceholder {
  segIndex: number
  idx: number
  sourceUrl: string | null
  fileName: string | null
  sizeBytes: number | null
  subType: string | null
  summaryHint: string | null
  kind: 'image' | 'sticker' | 'animated' | 'audio' | 'video' | 'file'
}

export interface ParsedForwardLink {
  url: string
  domain: string
  title: string | null
  desc: string | null
  kind: 'url' | 'json' | 'xml'
}

export interface ParsedMessageResult {
  segments: StoredSegment[]
  plainText: string
  replyToMsgId?: string | null
  replyToUserId?: string | null
  forwardIds?: string[]
  mentions?: string[]
  links?: ParsedForwardLink[]
  mediaPlaceholders?: ParsedForwardMediaPlaceholder[]
}

export interface InsertForwardNodeInput {
  rootMsgSeq: number
  parentNodeIndex: number | null
  forwardId: string
  depth: number
  nodeIndex: number
  senderId: string
  senderName: string
  replyToMsgId: string | null
  segmentsJson: string
  plainText: string
  timestamp: number
  segments?: StoredSegment[]
  mentions?: string[]
  links?: ParsedForwardLink[]
  mediaPlaceholders?: ParsedForwardMediaPlaceholder[]
}

export interface UpsertMediaAssetInput {
  sha256: string
  category: MediaCategory
  kind: MediaKind
  mime: string | null
  localPath: string | null
  fileStatus: MediaFileStatus
  sizeBytes: number | null
  width?: number | null
  height?: number | null
  now?: number
}

export interface WorkerClient {
  getForwardMsg(forwardId: string): Promise<OneBotForwardNode[]>
  getMsg(messageId: string | number): Promise<OneBotMessageEvent | null>
}

export interface WorkerRepository {
  insertForwardNodes(rootMsgSeq: number, nodes: InsertForwardNodeInput[]): number | void
  updateReplySnapshot(msgSeq: number, snapshot: ReplySnapshot): void
  getMediaAsset(sha256: string): MediaAssetRecord | null
  upsertMediaAsset(asset: UpsertMediaAssetInput): void
  upsertAvatarHistory(entityType: 'user' | 'guild', entityId: string, sha256: string, timestamp: number): void
}

export interface WorkerDeps {
  repo: WorkerRepository
  getClient(selfId: string): WorkerClient | null | undefined
  parseMessage(
    message: OneBotSegment[] | string,
    options?: { maxJsonCardBytes?: number },
  ): ParsedMessageResult
  mediaDir: string
  maxForwardDepth?: number
  avatarCheckIntervalHours?: number
  maxJsonCardBytes?: number
  fetchFn?: typeof globalThis.fetch
  processAvatarImage?: (
    data: Buffer,
    contentType?: string | null,
  ) => Promise<{ buffer: Buffer; ext: string; mime: string; width?: number | null; height?: number | null }>
  emitForwardReady?(event: ForwardReadyEvent): void
  emitMediaReady?(event: MediaReadyEvent): void
  ingestOneBotMessage?(selfId: string, msg: OneBotMessageEvent, isBot: boolean): unknown
  logger?: JobQueueLogger
  now?: () => number
}

export function getShardedMediaPath(mediaDir: string, sha256: string, ext: string): string {
  if (!/^[0-9a-f]{4,64}$/.test(sha256)) {
    throw new Error(`Invalid lowercase hex sha256: "${sha256}"`)
  }
  const normalizedExt = ext.replace(/^\.+/, '').toLowerCase()
  if (!normalizedExt || !/^[a-z0-9]+$/.test(normalizedExt)) {
    throw new Error(`Invalid media file extension: "${ext}"`)
  }
  return path.join(mediaDir, sha256.slice(0, 2), sha256.slice(2, 4), `${sha256}.${normalizedExt}`)
}

export async function atomicWriteFile(targetPath: string, data: Buffer): Promise<void> {
  const dir = path.dirname(targetPath)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  try {
    await fs.writeFile(tmpPath, data)
    await fs.rename(tmpPath, targetPath)
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

function normalizeTimestampMs(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return fallback
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
}

function detectImageFormat(data: Buffer, contentType?: string | null): { ext: string; mime: string } {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' }
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' }
  }
  if (data.length >= 4 && data.subarray(0, 4).toString('ascii') === 'GIF8') {
    return { ext: 'gif', mime: 'image/gif' }
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' }
  }

  const normalized = contentType?.split(';')[0]?.trim().toLowerCase()
  switch (normalized) {
    case 'image/png':
      return { ext: 'png', mime: 'image/png' }
    case 'image/gif':
      return { ext: 'gif', mime: 'image/gif' }
    case 'image/webp':
      return { ext: 'webp', mime: 'image/webp' }
    case 'image/jpeg':
    case 'image/jpg':
      return { ext: 'jpg', mime: 'image/jpeg' }
    default:
      return { ext: 'jpg', mime: normalized || 'image/jpeg' }
  }
}

interface NormalizedForwardNode {
  senderId: string
  senderName: string
  content: OneBotSegment[] | string
  time?: number
}

function normalizeForwardNode(node: OneBotForwardNode): NormalizedForwardNode {
  if (node.type === 'node' && node.data) {
    const d = node.data
    return {
      senderId: String(d.uin ?? d.user_id ?? node.sender?.user_id ?? node.user_id ?? ''),
      senderName: String(d.name ?? d.nickname ?? node.sender?.card ?? node.sender?.nickname ?? ''),
      content: d.content ?? d.message ?? node.content ?? node.message ?? '',
      time: d.time ?? node.time,
    }
  }

  return {
    senderId: String(node.sender?.user_id ?? node.user_id ?? ''),
    senderName: String(node.sender?.card || node.sender?.nickname || ''),
    content: node.message ?? node.content ?? '',
    time: node.time,
  }
}

function extractNestedForwardIds(parsed: ParsedMessageResult): string[] {
  if (parsed.forwardIds && parsed.forwardIds.length > 0) {
    return parsed.forwardIds
  }
  const ids: string[] = []
  for (const seg of parsed.segments) {
    if (seg.type === 'forward' && seg.forward_id) {
      ids.push(seg.forward_id)
    }
  }
  return ids
}

function getAvatarUrl(entityType: 'user' | 'guild', entityId: string): string {
  const encoded = encodeURIComponent(entityId)
  if (entityType === 'user') {
    return `https://q1.qlogo.cn/g?b=qq&nk=${encoded}&s=640`
  }
  return `https://p.qlogo.cn/gh/${encoded}/${encoded}/640/`
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  return String(err)
}

export function createPhase1JobHandlers(deps: WorkerDeps): Partial<Record<JobType, JobHandler<any>>> {
  const maxForwardDepth = deps.maxForwardDepth ?? 5
  const avatarCheckIntervalMs = (deps.avatarCheckIntervalHours ?? 24) * 3_600_000
  const maxJsonCardBytes = deps.maxJsonCardBytes ?? 8192
  const fetchFn = deps.fetchFn ?? globalThis.fetch
  const now = deps.now ?? (() => Date.now())
  const avatarThrottle = new Map<string, number>()

  const forwardExpand: JobHandler<ForwardExpandPayload> = async (payload) => {
    const client = deps.getClient(payload.selfId)
    if (!client) {
      throw new Error(`OneBot client unavailable for selfId=${payload.selfId}`)
    }

    const collected: InsertForwardNodeInput[] = []
    const visited = new Set<string>()
    const fallbackNow = now()

    const expand = async (forwardId: string, depth: number, parentNodeIndex: number | null): Promise<void> => {
      if (visited.has(forwardId)) {
        const placeholderText = `[合并转发循环或重复节点已跳过: ${forwardId}]`
        collected.push({
          rootMsgSeq: payload.rootMsgSeq,
          parentNodeIndex,
          forwardId,
          depth,
          nodeIndex: collected.length,
          senderId: '',
          senderName: '',
          replyToMsgId: null,
          segmentsJson: JSON.stringify([{ type: 'text', text: placeholderText }]),
          plainText: placeholderText,
          timestamp: fallbackNow,
          segments: [{ type: 'text', text: placeholderText }],
        })
        return
      }

      visited.add(forwardId)

      let rawNodes: OneBotForwardNode[]
      try {
        rawNodes = await client.getForwardMsg(forwardId)
      } catch (err) {
        if (parentNodeIndex === null) {
          throw err
        }
        const placeholderText = `[合并转发展开失败: ${formatError(err)}]`
        deps.logger?.warn?.(`Failed to expand nested forward ${forwardId} (depth=${depth}): ${formatError(err)}`)
        collected.push({
          rootMsgSeq: payload.rootMsgSeq,
          parentNodeIndex,
          forwardId,
          depth,
          nodeIndex: collected.length,
          senderId: '',
          senderName: '',
          replyToMsgId: null,
          segmentsJson: JSON.stringify([{ type: 'text', text: placeholderText }]),
          plainText: placeholderText,
          timestamp: fallbackNow,
          segments: [{ type: 'text', text: placeholderText }],
        })
        return
      }

      for (const rawNode of rawNodes) {
        const normalized = normalizeForwardNode(rawNode)
        const parsed = deps.parseMessage(normalized.content, { maxJsonCardBytes })
        const nodeIndex = collected.length
        const replySeg = parsed.segments.find(
          (s): s is Extract<StoredSegment, { type: 'reply' }> => s.type === 'reply',
        )
        const replyToMsgId = parsed.replyToMsgId ?? replySeg?.msg_id ?? null

        collected.push({
          rootMsgSeq: payload.rootMsgSeq,
          parentNodeIndex,
          forwardId,
          depth,
          nodeIndex,
          senderId: normalized.senderId,
          senderName: normalized.senderName,
          replyToMsgId,
          segmentsJson: JSON.stringify(parsed.segments),
          plainText: parsed.plainText,
          timestamp: normalizeTimestampMs(normalized.time, fallbackNow),
          segments: parsed.segments,
          mentions: parsed.mentions,
          links: parsed.links,
          mediaPlaceholders: parsed.mediaPlaceholders,
        })

        const nestedForwardIds = extractNestedForwardIds(parsed)
        if (nestedForwardIds.length > 0 && depth + 1 < maxForwardDepth) {
          for (const nestedId of nestedForwardIds) {
            await expand(nestedId, depth + 1, nodeIndex)
          }
        }
      }
    }

    await expand(payload.forwardId, 0, null)

    deps.repo.insertForwardNodes(payload.rootMsgSeq, collected)
    deps.emitForwardReady?.({
      rootMsgSeq: payload.rootMsgSeq,
      guildId: payload.guildId,
      msgId: payload.msgId,
      nodeCount: collected.length,
    })
  }

  const replyBackfill: JobHandler<ReplyBackfillPayload> = async (payload) => {
    const client = deps.getClient(payload.selfId)
    if (!client) {
      throw new Error(`OneBot client unavailable for selfId=${payload.selfId}`)
    }

    const msg = await client.getMsg(payload.replyToMsgId)
    if (!msg) {
      throw new PermanentJobError(`Replied message not found: ${payload.replyToMsgId}`, 404)
    }

    const parsed = deps.parseMessage(msg.message, { maxJsonCardBytes })
    const snapshot: ReplySnapshot = {
      msgId: String(msg.message_id ?? payload.replyToMsgId),
      userId: String(msg.sender?.user_id ?? msg.user_id ?? ''),
      senderName: msg.sender?.card || msg.sender?.nickname || undefined,
      plainText: parsed.plainText,
      timestamp: normalizeTimestampMs(msg.time, now()),
    }

    deps.repo.updateReplySnapshot(payload.msgSeq, snapshot)
  }

  const sendBackfill: JobHandler<SendBackfillPayload> = async (payload) => {
    if (!deps.ingestOneBotMessage) {
      throw new PermanentJobError('ingestOneBotMessage dependency is not configured')
    }

    const client = deps.getClient(payload.selfId)
    if (!client) {
      throw new Error(`OneBot client unavailable for selfId=${payload.selfId}`)
    }

    const msg = await client.getMsg(payload.msgId)
    if (!msg) {
      throw new PermanentJobError(`Sent message not found: ${payload.msgId}`, 404)
    }

    const normalizedMsg: OneBotMessageEvent = {
      ...msg,
      group_id: msg.group_id ?? payload.guildId,
      message_id: msg.message_id ?? payload.msgId,
    }
    await deps.ingestOneBotMessage(payload.selfId, normalizedMsg, true)
  }

  const avatarCheck: JobHandler<AvatarCheckPayload> = async (payload, _job, externalSignal) => {
    const nowMs = now()
    const key = `${payload.entityType}:${payload.entityId}`
    const lastChecked = avatarThrottle.get(key)
    if (avatarCheckIntervalMs > 0 && lastChecked !== undefined && nowMs - lastChecked < avatarCheckIntervalMs) {
      return
    }

    const url = getAvatarUrl(payload.entityType, payload.entityId)
    const { signal, cleanup } = combineAbortSignals(externalSignal, 30_000)
    let data: Buffer
    let contentType: string | null
    try {
      const response = await fetchFn(url, { signal })
      if (!response.ok) {
        if (response.status === 403 || response.status === 404 || response.status === 410) {
          throw new PermanentJobError(
            `Avatar fetch failed with HTTP ${response.status} for ${key}`,
            response.status,
          )
        }
        throw new Error(`Avatar fetch failed with HTTP ${response.status} for ${key}`)
      }
      contentType = response.headers.get('content-type')
      data = Buffer.from(await response.arrayBuffer())
    } finally {
      cleanup()
    }

    const sha256 = crypto.createHash('sha256').update(data).digest('hex')
    const ts = normalizeTimestampMs(payload.timestamp, nowMs)

    const existing = deps.repo.getMediaAsset(sha256)
    if (!existing || existing.file_status !== 'stored') {
      const processed = deps.processAvatarImage
        ? await deps.processAvatarImage(data, contentType)
        : { ...detectImageFormat(data, contentType), buffer: data, width: null, height: null }
      const fullPath = getShardedMediaPath(deps.mediaDir, sha256, processed.ext)
      const relativePath = path.relative(deps.mediaDir, fullPath).replace(/\\/g, '/')
      await atomicWriteFile(fullPath, processed.buffer)

      deps.repo.upsertMediaAsset({
        sha256,
        category: 'avatar',
        kind: existing?.kind ?? 'avatar',
        mime: processed.mime,
        localPath: relativePath,
        fileStatus: 'stored',
        sizeBytes: processed.buffer.length,
        width: processed.width ?? null,
        height: processed.height ?? null,
        now: ts,
      })

      deps.emitMediaReady?.({
        sha256,
        kind: 'avatar',
        category: 'avatar',
        fileStatus: 'stored',
      })
    } else if (existing.category !== 'avatar') {
      // Promote shared chat asset to avatar so retention cleanup never evicts it
      deps.repo.upsertMediaAsset({
        sha256,
        category: 'avatar',
        kind: existing.kind,
        mime: existing.mime,
        localPath: existing.local_path,
        fileStatus: existing.file_status,
        sizeBytes: existing.size_bytes,
        width: existing.width,
        height: existing.height,
        now: ts,
      })
    }

    deps.repo.upsertAvatarHistory(payload.entityType, payload.entityId, sha256, ts)
    if (avatarThrottle.size > 2000 && avatarCheckIntervalMs > 0) {
      for (const [k, seenAt] of avatarThrottle) {
        if (nowMs - seenAt >= avatarCheckIntervalMs) avatarThrottle.delete(k)
      }
    }
    avatarThrottle.set(key, nowMs)
  }

  return {
    forward_expand: forwardExpand,
    reply_backfill: replyBackfill,
    send_backfill: sendBackfill,
    avatar_check: avatarCheck,
  }
}
