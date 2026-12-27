import type { SqliteDatabase } from './sqlite'
import type {
  AnalysisStatus,
  AvatarHistoryRecord,
  EnrichedMessage,
  ForwardNodeRecord,
  ForwardTreeNode,
  GroupEventQuery,
  GroupEventRecord,
  GuildNameRecord,
  HydratedMediaItem,
  MediaAssetRecord,
  MediaCategory,
  MediaFileStatus,
  MediaKind,
  MediaLinkStatus,
  MemberIdentityRecord,
  MessageExpandOptions,
  MessageQuery,
  MessageRecord,
  MessageRef,
  ReactionCountRecord,
  ReactionLogRecord,
  ReplySnapshot,
  StoredSegment,
} from '../types'

export interface LinkInput {
  url: string
  domain: string
  title?: string | null
  desc?: string | null
  kind: 'url' | 'json' | 'xml'
}

export interface MediaPlaceholderInput {
  segIndex: number
  idx?: number
  sourceUrl?: string | null
  fileName?: string | null
  sizeBytes?: number | null
  subType?: string | null
  summaryHint?: string | null
  sha256?: string | null
  linkStatus?: MediaLinkStatus
}

export interface IdentityInput {
  guildId: string
  userId: string
  nickname?: string
  card?: string
  role?: string
  title?: string
}

export interface IngestMessageInput {
  guildId: string
  msgId: string
  messageSeq?: number | null
  channelId: string
  selfId: string
  userId: string
  timestamp: number
  segments: StoredSegment[]
  plainText: string
  replyToMsgId?: string | null
  replyToUserId?: string | null
  replySnapshot?: ReplySnapshot | null
  hasMedia?: boolean
  hasLink?: boolean
  hasForward?: boolean
  hasFile?: boolean
  isBot?: boolean
  mentions?: string[]
  links?: LinkInput[]
  mediaPlaceholders?: MediaPlaceholderInput[]
  senderIdentity?: IdentityInput
  guildName?: string | null
}

export interface IngestMessageResult {
  inserted: boolean
  seq: number
  mediaPlaceholderIds: number[]
}

export interface ForwardNodeInsertInput {
  parentIndex?: number | null
  parentNodeId?: number | null
  forwardId: string
  depth: number
  nodeIndex: number
  senderId: string
  senderName: string
  replyToMsgId?: string | null
  segments: StoredSegment[]
  plainText: string
  timestamp: number
  mentions?: string[]
  links?: LinkInput[]
  mediaPlaceholders?: MediaPlaceholderInput[]
}

export interface InsertForwardNodesResult {
  nodeIds: number[]
  mediaPlaceholderIds: number[]
}

export interface ReactionInput {
  guildId: string
  msgId: string
  msgSeq?: number | null
  emojiId: string
  userId: string
  action: 'add' | 'remove'
  count?: number | null
  timestamp: number
}

export interface GroupEventInput {
  guildId: string
  type: string
  operatorId?: string | null
  targetId?: string | null
  payload?: unknown
  payloadJson?: string
  timestamp: number
}

export interface MediaAssetUpsertInput {
  sha256: string
  category: MediaCategory
  kind: MediaKind
  mime?: string | null
  localPath?: string | null
  fileStatus: MediaFileStatus
  sizeBytes?: number | null
  width?: number | null
  height?: number | null
  durationMs?: number | null
  visionSummary?: string | null
  visionStatus?: AnalysisStatus
  transcriptText?: string | null
  asrStatus?: AnalysisStatus
  ocrText?: string | null
  ocrStatus?: AnalysisStatus
  createdAt?: number
  lastUsedAt?: number
}

export interface MediaAnalysisPatch {
  visionSummary?: string | null
  visionStatus?: AnalysisStatus
  transcriptText?: string | null
  asrStatus?: AnalysisStatus
  ocrText?: string | null
  ocrStatus?: AnalysisStatus
}

interface JoinedMediaRow {
  id: number
  msg_seq: number | null
  forward_node_id: number | null
  sha256: string | null
  idx: number
  link_status: MediaLinkStatus
  source_url: string | null
  file_name: string | null
  size_bytes: number | null
  sub_type: string | null
  summary_hint: string | null
  asset_sha256: string | null
  asset_category: MediaCategory | null
  asset_kind: MediaKind | null
  asset_mime: string | null
  asset_local_path: string | null
  asset_file_status: MediaFileStatus | null
  asset_size_bytes: number | null
  asset_width: number | null
  asset_height: number | null
  asset_duration_ms: number | null
  asset_vision_summary: string | null
  asset_vision_status: AnalysisStatus | null
  asset_transcript_text: string | null
  asset_asr_status: AnalysisStatus | null
  asset_ocr_text: string | null
  asset_ocr_status: AnalysisStatus | null
  asset_created_at: number | null
  asset_last_used_at: number | null
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

function escapeFtsPhrase(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function joinNonEmpty(parts: Array<string | null | undefined>): string {
  return parts
    .map((p) => (p ?? '').trim())
    .filter((p) => p.length > 0)
    .join(' ')
}

function appendText(existing: string, addition: string): string {
  const trimmed = addition.trim()
  if (!trimmed) return existing
  if (!existing) return trimmed
  return `${existing}\n${trimmed}`
}

function buildLinksText(links: LinkInput[] | undefined): string {
  if (!links || links.length === 0) return ''
  return links
    .map((l) => joinNonEmpty([l.title, l.desc, l.url, l.domain]))
    .filter((s) => s.length > 0)
    .join('\n')
}

function buildFileNamesText(placeholders: MediaPlaceholderInput[] | undefined): string {
  if (!placeholders || placeholders.length === 0) return ''
  return placeholders
    .map((p) => joinNonEmpty([p.fileName, p.summaryHint]))
    .filter((s) => s.length > 0)
    .join('\n')
}

function patchSegmentMediaRef(segments: StoredSegment[], segIndex: number, mediaRefId: number): void {
  const seg = segments[segIndex]
  if (!seg) return
  if (
    seg.type === 'image' ||
    seg.type === 'mface' ||
    seg.type === 'record' ||
    seg.type === 'video' ||
    seg.type === 'file'
  ) {
    segments[segIndex] = { ...seg, media_ref_id: mediaRefId }
  }
}

function buildForwardTree(nodes: ForwardNodeRecord[]): ForwardTreeNode[] {
  const nodeMap = new Map<number, ForwardTreeNode>()
  const roots: ForwardTreeNode[] = []

  for (const node of nodes) {
    nodeMap.set(node.id, { ...node, children: [] })
  }

  for (const node of nodes) {
    const treeNode = nodeMap.get(node.id)!
    const parentId = node.parent_node_id
    if (parentId !== null && parentId !== node.id && nodeMap.has(parentId)) {
      nodeMap.get(parentId)!.children.push(treeNode)
    } else {
      roots.push(treeNode)
    }
  }

  return roots
}

export class IridiumRepository {
  constructor(private readonly db: SqliteDatabase) {}

  ingestMessage(input: IngestMessageInput): IngestMessageResult {
    return this.db.transaction(() => {
      const replySnapshotJson = input.replySnapshot ? JSON.stringify(input.replySnapshot) : null
      const segmentsCopy = input.segments.map((seg) => seg)
      const initialSegmentsJson = JSON.stringify(segmentsCopy)

      const insertRes = this.db
        .prepare(
          `INSERT OR IGNORE INTO messages (
            guild_id, msg_id, message_seq, channel_id, self_id, user_id, timestamp,
            segments_json, plain_text, reply_to_msg_id, reply_to_user_id, reply_snapshot_json,
            has_media, has_link, has_forward, has_file, is_bot
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.guildId,
          input.msgId,
          input.messageSeq ?? null,
          input.channelId,
          input.selfId,
          input.userId,
          input.timestamp,
          initialSegmentsJson,
          input.plainText,
          input.replyToMsgId ?? null,
          input.replyToUserId ?? null,
          replySnapshotJson,
          input.hasMedia ?? false,
          input.hasLink ?? false,
          input.hasForward ?? false,
          input.hasFile ?? false,
          input.isBot ?? false,
        )

      if (insertRes.changes === 0) {
        const existing = this.db
          .prepare('SELECT seq FROM messages WHERE guild_id = ? AND msg_id = ?')
          .get<{ seq: number }>(input.guildId, input.msgId)
        return {
          inserted: false,
          seq: existing?.seq ?? 0,
          mediaPlaceholderIds: [],
        }
      }

      const seq = insertRes.lastInsertRowid
      const mediaPlaceholderIds: number[] = []

      if (input.mediaPlaceholders && input.mediaPlaceholders.length > 0) {
        const insertMedia = this.db.prepare(
          `INSERT INTO message_media (
            msg_seq, forward_node_id, sha256, idx, link_status,
            source_url, file_name, size_bytes, sub_type, summary_hint
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )

        input.mediaPlaceholders.forEach((p, arrayIdx) => {
          const linkStatus: MediaLinkStatus =
            p.linkStatus ?? (p.sha256 ? 'linked' : p.sourceUrl ? 'pending' : 'metadata_only')
          const mediaRes = insertMedia.run(
            seq,
            p.sha256 ?? null,
            p.idx ?? arrayIdx,
            linkStatus,
            p.sourceUrl ?? null,
            p.fileName ?? null,
            p.sizeBytes ?? null,
            p.subType ?? null,
            p.summaryHint ?? null,
          )
          mediaPlaceholderIds.push(mediaRes.lastInsertRowid)
          patchSegmentMediaRef(segmentsCopy, p.segIndex, mediaRes.lastInsertRowid)
        })

        this.db
          .prepare('UPDATE messages SET segments_json = ? WHERE seq = ?')
          .run(JSON.stringify(segmentsCopy), seq)
      }

      if (input.mentions && input.mentions.length > 0) {
        const insertMention = this.db.prepare(
          'INSERT INTO message_mentions (msg_seq, guild_id, target_user_id) VALUES (?, ?, ?)',
        )
        const uniqueMentions = new Set(input.mentions)
        for (const targetUserId of uniqueMentions) {
          insertMention.run(seq, input.guildId, targetUserId)
        }
      }

      if (input.links && input.links.length > 0) {
        const insertLink = this.db.prepare(
          `INSERT INTO message_links (msg_seq, guild_id, url, domain, title, desc, kind)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const link of input.links) {
          insertLink.run(
            seq,
            input.guildId,
            link.url,
            link.domain,
            link.title ?? null,
            link.desc ?? null,
            link.kind,
          )
        }
      }

      const linksText = buildLinksText(input.links)
      const fileNames = buildFileNamesText(input.mediaPlaceholders)
      this.db
        .prepare(
          `INSERT INTO search_fts (rowid, plain_text, forward_text, links_text, file_names)
           VALUES (?, ?, '', ?, ?)`,
        )
        .run(seq, input.plainText, linksText, fileNames)

      if (input.senderIdentity) {
        this.upsertMemberIdentitySnapshot(input.senderIdentity, input.timestamp)
      }

      if (input.guildName) {
        this.upsertGuildNameSnapshot(input.guildId, input.guildName, input.timestamp)
      }

      return { inserted: true, seq, mediaPlaceholderIds }
    })()
  }

  markRecalled(guildId: string, msgId: string, recalledBy: string, recalledAt: number): number | null {
    return this.db.transaction(() => {
      const res = this.db
        .prepare(
          `UPDATE messages
           SET recalled = 1, recalled_at = ?, recalled_by = ?
           WHERE guild_id = ? AND msg_id = ?`,
        )
        .run(recalledAt, recalledBy, guildId, msgId)
      if (res.changes === 0) return null
      const row = this.db
        .prepare('SELECT seq FROM messages WHERE guild_id = ? AND msg_id = ?')
        .get<{ seq: number }>(guildId, msgId)
      return row?.seq ?? null
    })()
  }

  recordReaction(input: ReactionInput): { count: number; msgSeq: number | null } {
    return this.db.transaction(() => {
      let msgSeq = input.msgSeq ?? null
      if (msgSeq === null) {
        const msgRow = this.db
          .prepare('SELECT seq FROM messages WHERE guild_id = ? AND msg_id = ?')
          .get<{ seq: number }>(input.guildId, input.msgId)
        msgSeq = msgRow?.seq ?? null
      }

      this.db
        .prepare(
          `INSERT INTO reactions_log (guild_id, msg_id, msg_seq, emoji_id, user_id, action, timestamp)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.guildId,
          input.msgId,
          msgSeq,
          input.emojiId,
          input.userId,
          input.action,
          input.timestamp,
        )

      let nextCount: number
      if (input.count !== null && input.count !== undefined) {
        nextCount = Math.max(0, Math.trunc(input.count))
      } else {
        const existing = this.db
          .prepare(
            `SELECT count FROM reaction_counts
             WHERE guild_id = ? AND msg_id = ? AND emoji_id = ?`,
          )
          .get<{ count: number }>(input.guildId, input.msgId, input.emojiId)
        const current = existing?.count ?? 0
        nextCount = input.action === 'add' ? current + 1 : Math.max(0, current - 1)
      }

      if (nextCount === 0) {
        this.db
          .prepare(
            'DELETE FROM reaction_counts WHERE guild_id = ? AND msg_id = ? AND emoji_id = ?',
          )
          .run(input.guildId, input.msgId, input.emojiId)
      } else {
        this.db
          .prepare(
            `INSERT INTO reaction_counts (guild_id, msg_id, emoji_id, count, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(guild_id, msg_id, emoji_id) DO UPDATE SET
               count = excluded.count,
               updated_at = excluded.updated_at`,
          )
          .run(input.guildId, input.msgId, input.emojiId, nextCount, input.timestamp)
      }

      return { count: nextCount, msgSeq }
    })()
  }

  insertForwardNodes(rootMsgSeq: number, nodes: ForwardNodeInsertInput[]): InsertForwardNodesResult {
    return this.db.transaction(() => {
      const rootRow = this.db
        .prepare('SELECT guild_id FROM messages WHERE seq = ?')
        .get<{ guild_id: string }>(rootMsgSeq)
      const rootGuildId = rootRow?.guild_id ?? ''

      // Idempotent retry: clear previous forward tree & its media placeholders before reinserting
      this.db
        .prepare(
          `DELETE FROM message_media
           WHERE forward_node_id IN (
             SELECT id FROM forward_nodes WHERE root_msg_seq = ?
           )`,
        )
        .run(rootMsgSeq)
      this.db
        .prepare('DELETE FROM forward_nodes WHERE root_msg_seq = ?')
        .run(rootMsgSeq)

      const nodeIds: number[] = []
      const mediaPlaceholderIds: number[] = []
      const forwardTexts: string[] = []
      const linkTexts: string[] = []
      const fileNames: string[] = []

      const existingUrls = new Set<string>(
        this.db
          .prepare('SELECT url FROM message_links WHERE msg_seq = ?')
          .all<{ url: string }>(rootMsgSeq)
          .map((r) => r.url),
      )
      const existingMentions = new Set<string>(
        this.db
          .prepare('SELECT target_user_id FROM message_mentions WHERE msg_seq = ?')
          .all<{ target_user_id: string }>(rootMsgSeq)
          .map((r) => r.target_user_id),
      )

      const insertNode = this.db.prepare(
        `INSERT INTO forward_nodes (
          root_msg_seq, parent_node_id, forward_id, depth, node_index,
          sender_id, sender_name, reply_to_msg_id, segments_json, plain_text, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )

      const insertMedia = this.db.prepare(
        `INSERT INTO message_media (
          msg_seq, forward_node_id, sha256, idx, link_status,
          source_url, file_name, size_bytes, sub_type, summary_hint
        ) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )

      const insertLink = this.db.prepare(
        `INSERT INTO message_links (msg_seq, guild_id, url, domain, title, desc, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )

      const insertMention = this.db.prepare(
        `INSERT INTO message_mentions (msg_seq, guild_id, target_user_id)
         VALUES (?, ?, ?)`,
      )

      const updateNodeSegments = this.db.prepare(
        'UPDATE forward_nodes SET segments_json = ? WHERE id = ?',
      )

      for (const node of nodes) {
        let parentNodeId: number | null = node.parentNodeId ?? null
        if (parentNodeId === null && node.parentIndex !== null && node.parentIndex !== undefined) {
          parentNodeId = nodeIds[node.parentIndex] ?? null
        }

        const segmentsCopy = node.segments.map((seg) => ({ ...seg }))
        const nodeRes = insertNode.run(
          rootMsgSeq,
          parentNodeId,
          node.forwardId,
          node.depth,
          node.nodeIndex,
          node.senderId,
          node.senderName,
          node.replyToMsgId ?? null,
          JSON.stringify(segmentsCopy),
          node.plainText,
          node.timestamp,
        )

        const nodeId = nodeRes.lastInsertRowid
        nodeIds.push(nodeId)

        if (node.mediaPlaceholders && node.mediaPlaceholders.length > 0) {
          node.mediaPlaceholders.forEach((p, arrayIdx) => {
            const linkStatus: MediaLinkStatus =
              p.linkStatus ?? (p.sha256 ? 'linked' : p.sourceUrl ? 'pending' : 'metadata_only')
            const mediaRes = insertMedia.run(
              nodeId,
              p.sha256 ?? null,
              p.idx ?? arrayIdx,
              linkStatus,
              p.sourceUrl ?? null,
              p.fileName ?? null,
              p.sizeBytes ?? null,
              p.subType ?? null,
              p.summaryHint ?? null,
            )
            mediaPlaceholderIds.push(mediaRes.lastInsertRowid)
            patchSegmentMediaRef(segmentsCopy, p.segIndex, mediaRes.lastInsertRowid)
          })
          updateNodeSegments.run(JSON.stringify(segmentsCopy), nodeId)
        }

        if (rootGuildId && node.links && node.links.length > 0) {
          for (const link of node.links) {
            if (!existingUrls.has(link.url)) {
              existingUrls.add(link.url)
              insertLink.run(
                rootMsgSeq,
                rootGuildId,
                link.url,
                link.domain,
                link.title ?? null,
                link.desc ?? null,
                link.kind,
              )
            }
          }
        }

        if (rootGuildId && node.mentions && node.mentions.length > 0) {
          for (const targetId of node.mentions) {
            if (!existingMentions.has(targetId)) {
              existingMentions.add(targetId)
              insertMention.run(rootMsgSeq, rootGuildId, targetId)
            }
          }
        }

        if (node.plainText.trim()) forwardTexts.push(node.plainText)
        const nodeLinksText = buildLinksText(node.links)
        if (nodeLinksText) linkTexts.push(nodeLinksText)
        const nodeFilesText = buildFileNamesText(node.mediaPlaceholders)
        if (nodeFilesText) fileNames.push(nodeFilesText)
      }

      const existingFts = this.db
        .prepare(
          'SELECT plain_text, forward_text, links_text, file_names FROM search_fts WHERE rowid = ?',
        )
        .get<{
          plain_text: string
          forward_text: string
          links_text: string
          file_names: string
        }>(rootMsgSeq)

      const nextForward = forwardTexts.join('\n')
      const nextLinks = appendText(existingFts?.links_text ?? '', linkTexts.join('\n'))
      const nextFiles = appendText(existingFts?.file_names ?? '', fileNames.join('\n'))

      if (existingFts) {
        this.db
          .prepare(
            `UPDATE search_fts
             SET forward_text = ?, links_text = ?, file_names = ?
             WHERE rowid = ?`,
          )
          .run(nextForward, nextLinks, nextFiles, rootMsgSeq)
      } else if (nextForward || nextLinks || nextFiles) {
        this.db
          .prepare(
            `INSERT INTO search_fts (rowid, plain_text, forward_text, links_text, file_names)
             VALUES (?, '', ?, ?, ?)`,
          )
          .run(rootMsgSeq, nextForward, nextLinks, nextFiles)
      }

      return { nodeIds, mediaPlaceholderIds }
    })()
  }

  updateReplySnapshot(seq: number, snapshot: ReplySnapshot): void {
    this.db
      .prepare(
        `UPDATE messages
         SET reply_snapshot_json = ?,
             reply_to_user_id = COALESCE(reply_to_user_id, ?)
         WHERE seq = ?`,
      )
      .run(JSON.stringify(snapshot), snapshot.userId || null, seq)
  }

  insertGroupEvent(input: GroupEventInput): GroupEventRecord {
    const payloadJson =
      input.payloadJson !== undefined
        ? input.payloadJson
        : JSON.stringify(input.payload ?? {})
    const res = this.db
      .prepare(
        `INSERT INTO group_events (guild_id, type, operator_id, target_id, payload_json, timestamp)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.guildId,
        input.type,
        input.operatorId ?? null,
        input.targetId ?? null,
        payloadJson,
        input.timestamp,
      )
    return {
      id: res.lastInsertRowid,
      guild_id: input.guildId,
      type: input.type,
      operator_id: input.operatorId ?? null,
      target_id: input.targetId ?? null,
      payload_json: payloadJson,
      timestamp: input.timestamp,
    }
  }

  upsertMediaAsset(input: MediaAssetUpsertInput): MediaAssetRecord {
    return this.db.transaction(() => {
      const now = Date.now()
      const createdAt = input.createdAt ?? now
      const lastUsedAt = input.lastUsedAt ?? createdAt

      const existing = this.db
        .prepare('SELECT rowid, * FROM media_assets WHERE sha256 = ?')
        .get<MediaAssetRecord & { rowid: number }>(input.sha256)

      if (!existing) {
        const res = this.db
          .prepare(
            `INSERT INTO media_assets (
              sha256, category, kind, mime, local_path, file_status,
              size_bytes, width, height, duration_ms,
              vision_summary, vision_status, transcript_text, asr_status,
              ocr_text, ocr_status, created_at, last_used_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.sha256,
            input.category,
            input.kind,
            input.mime ?? null,
            input.localPath ?? null,
            input.fileStatus,
            input.sizeBytes ?? null,
            input.width ?? null,
            input.height ?? null,
            input.durationMs ?? null,
            input.visionSummary ?? null,
            input.visionStatus ?? 'none',
            input.transcriptText ?? null,
            input.asrStatus ?? 'none',
            input.ocrText ?? null,
            input.ocrStatus ?? 'none',
            createdAt,
            lastUsedAt,
          )

        this.syncMediaFtsRow(
          res.lastInsertRowid,
          input.sha256,
          input.visionSummary ?? null,
          input.transcriptText ?? null,
          input.ocrText ?? null,
        )
      } else {
        const nextMime = input.mime !== undefined ? input.mime : existing.mime
        const nextLocalPath = input.localPath !== undefined ? input.localPath : existing.local_path
        const nextSizeBytes = input.sizeBytes !== undefined ? input.sizeBytes : existing.size_bytes
        const nextWidth = input.width !== undefined ? input.width : existing.width
        const nextHeight = input.height !== undefined ? input.height : existing.height
        const nextDurationMs =
          input.durationMs !== undefined ? input.durationMs : existing.duration_ms
        const nextVisionSummary =
          input.visionSummary !== undefined ? input.visionSummary : existing.vision_summary
        const nextVisionStatus =
          input.visionStatus !== undefined ? input.visionStatus : existing.vision_status
        const nextTranscriptText =
          input.transcriptText !== undefined ? input.transcriptText : existing.transcript_text
        const nextAsrStatus =
          input.asrStatus !== undefined ? input.asrStatus : existing.asr_status
        const nextOcrText = input.ocrText !== undefined ? input.ocrText : existing.ocr_text
        const nextOcrStatus = input.ocrStatus !== undefined ? input.ocrStatus : existing.ocr_status
        const nextLastUsedAt = Math.max(existing.last_used_at, lastUsedAt)

        this.db
          .prepare(
            `UPDATE media_assets SET
              category = ?, kind = ?, mime = ?, local_path = ?, file_status = ?,
              size_bytes = ?, width = ?, height = ?, duration_ms = ?,
              vision_summary = ?, vision_status = ?, transcript_text = ?, asr_status = ?,
              ocr_text = ?, ocr_status = ?, last_used_at = ?
             WHERE sha256 = ?`,
          )
          .run(
            input.category,
            input.kind,
            nextMime,
            nextLocalPath,
            input.fileStatus,
            nextSizeBytes,
            nextWidth,
            nextHeight,
            nextDurationMs,
            nextVisionSummary,
            nextVisionStatus,
            nextTranscriptText,
            nextAsrStatus,
            nextOcrText,
            nextOcrStatus,
            nextLastUsedAt,
            input.sha256,
          )

        if (
          input.visionSummary !== undefined ||
          input.transcriptText !== undefined ||
          input.ocrText !== undefined
        ) {
          this.syncMediaFtsRow(
            existing.rowid,
            input.sha256,
            nextVisionSummary,
            nextTranscriptText,
            nextOcrText,
          )
        }
      }

      return this.getMediaAsset(input.sha256)!
    })()
  }

  linkMessageMedia(mediaRefId: number, sha256: string, clearSourceUrl = true): void {
    if (clearSourceUrl) {
      this.db
        .prepare(
          `UPDATE message_media
           SET sha256 = ?, link_status = 'linked', source_url = NULL
           WHERE id = ?`,
        )
        .run(sha256, mediaRefId)
    } else {
      this.db
        .prepare(
          `UPDATE message_media
           SET sha256 = ?, link_status = 'linked'
           WHERE id = ?`,
        )
        .run(sha256, mediaRefId)
    }
  }

  markMessageMediaFailed(mediaRefId: number): void {
    this.db
      .prepare(`UPDATE message_media SET link_status = 'failed' WHERE id = ?`)
      .run(mediaRefId)
  }

  updateMediaAnalysis(sha256: string, patch: MediaAnalysisPatch): MediaAssetRecord | null {
    return this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT rowid, * FROM media_assets WHERE sha256 = ?')
        .get<MediaAssetRecord & { rowid: number }>(sha256)
      if (!existing) return null

      const nextVisionSummary =
        patch.visionSummary !== undefined ? patch.visionSummary : existing.vision_summary
      const nextVisionStatus =
        patch.visionStatus !== undefined ? patch.visionStatus : existing.vision_status
      const nextTranscriptText =
        patch.transcriptText !== undefined ? patch.transcriptText : existing.transcript_text
      const nextAsrStatus = patch.asrStatus !== undefined ? patch.asrStatus : existing.asr_status
      const nextOcrText = patch.ocrText !== undefined ? patch.ocrText : existing.ocr_text
      const nextOcrStatus = patch.ocrStatus !== undefined ? patch.ocrStatus : existing.ocr_status

      this.db
        .prepare(
          `UPDATE media_assets SET
            vision_summary = ?, vision_status = ?,
            transcript_text = ?, asr_status = ?,
            ocr_text = ?, ocr_status = ?
           WHERE sha256 = ?`,
        )
        .run(
          nextVisionSummary,
          nextVisionStatus,
          nextTranscriptText,
          nextAsrStatus,
          nextOcrText,
          nextOcrStatus,
          sha256,
        )

      this.syncMediaFtsRow(
        existing.rowid,
        sha256,
        nextVisionSummary,
        nextTranscriptText,
        nextOcrText,
      )

      return this.getMediaAsset(sha256)
    })()
  }

  upsertAvatarHistory(
    entityType: 'user' | 'guild',
    entityId: string,
    sha256: string,
    timestamp: number,
  ): void {
    this.db.transaction(() => {
      const prev = this.db
        .prepare(
          `SELECT id, sha256, first_seen, last_seen
           FROM avatar_history
           WHERE entity_type = ? AND entity_id = ? AND first_seen <= ?
           ORDER BY first_seen DESC, id DESC
           LIMIT 1`,
        )
        .get<{ id: number; sha256: string; first_seen: number; last_seen: number }>(
          entityType,
          entityId,
          timestamp,
        )

      if (prev && prev.sha256 === sha256) {
        if (timestamp > prev.last_seen) {
          this.db
            .prepare('UPDATE avatar_history SET last_seen = ? WHERE id = ?')
            .run(timestamp, prev.id)
        }
        return
      }

      if (prev && prev.last_seen > timestamp) {
        const oldLastSeen = prev.last_seen
        if (timestamp > prev.first_seen) {
          this.db
            .prepare('UPDATE avatar_history SET last_seen = ? WHERE id = ?')
            .run(timestamp - 1, prev.id)
          this.db
            .prepare(
              `INSERT INTO avatar_history (entity_type, entity_id, sha256, first_seen, last_seen)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(entityType, entityId, sha256, timestamp, timestamp)
          this.db
            .prepare(
              `INSERT INTO avatar_history (entity_type, entity_id, sha256, first_seen, last_seen)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(entityType, entityId, prev.sha256, timestamp + 1, oldLastSeen)
        } else {
          this.db
            .prepare('UPDATE avatar_history SET first_seen = ? WHERE id = ?')
            .run(timestamp + 1, prev.id)
          this.db
            .prepare(
              `INSERT INTO avatar_history (entity_type, entity_id, sha256, first_seen, last_seen)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(entityType, entityId, sha256, timestamp, timestamp)
        }
        return
      }

      this.db
        .prepare(
          `INSERT INTO avatar_history (entity_type, entity_id, sha256, first_seen, last_seen)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(entityType, entityId, sha256, timestamp, timestamp)
    })()
  }

  resolveRef(ref: MessageRef): MessageRecord | null {
    if ('seq' in ref) {
      return (
        this.db
          .prepare('SELECT * FROM messages WHERE seq = ?')
          .get<MessageRecord>(ref.seq) ?? null
      )
    }
    return (
      this.db
        .prepare('SELECT * FROM messages WHERE guild_id = ? AND msg_id = ?')
        .get<MessageRecord>(ref.guildId, ref.msgId) ?? null
    )
  }

  getMaxMessageSeq(guildId: string): number | null {
    const row = this.db
      .prepare('SELECT MAX(message_seq) AS max_seq FROM messages WHERE guild_id = ?')
      .get<{ max_seq: number | null }>(guildId)
    return row?.max_seq ?? null
  }

  queryMessages(filter: MessageQuery): EnrichedMessage[] {
    const where: string[] = []
    const params: unknown[] = []

    if (filter.guildIds !== undefined) {
      if (filter.guildIds.length === 0) return []
      where.push(`m.guild_id IN (${filter.guildIds.map(() => '?').join(', ')})`)
      params.push(...filter.guildIds)
    }

    if (filter.userIds !== undefined) {
      if (filter.userIds.length === 0) return []
      where.push(`m.user_id IN (${filter.userIds.map(() => '?').join(', ')})`)
      params.push(...filter.userIds)
    }

    if (filter.from !== undefined) {
      where.push('m.timestamp >= ?')
      params.push(filter.from)
    }

    if (filter.to !== undefined) {
      where.push('m.timestamp <= ?')
      params.push(filter.to)
    }

    if (!filter.includeRecalled) {
      where.push('m.recalled = 0')
    }

    if (!filter.includeBot) {
      where.push('m.is_bot = 0')
    }

    if (filter.senderNameQuery !== undefined && filter.senderNameQuery.trim().length > 0) {
      const like = `%${escapeLike(filter.senderNameQuery.trim())}%`
      where.push(
        `EXISTS (
          SELECT 1 FROM member_identities mi
          WHERE mi.guild_id = m.guild_id
            AND mi.user_id = m.user_id
            AND (mi.nickname LIKE ? ESCAPE '\\' OR mi.card LIKE ? ESCAPE '\\')
        )`,
      )
      params.push(like, like)
    }

    if (filter.mentionsUserId !== undefined) {
      where.push(
        `EXISTS (
          SELECT 1 FROM message_mentions mmn
          WHERE mmn.msg_seq = m.seq AND mmn.target_user_id = ?
        )`,
      )
      params.push(filter.mentionsUserId)
    }

    if (filter.replyToUserId !== undefined) {
      where.push('m.reply_to_user_id = ?')
      params.push(filter.replyToUserId)
    }

    if (filter.replyToMsgId !== undefined) {
      where.push('m.reply_to_msg_id = ?')
      params.push(filter.replyToMsgId)
    }

    if (filter.hasMedia !== undefined) {
      where.push('m.has_media = ?')
      params.push(filter.hasMedia ? 1 : 0)
    }

    if (filter.hasLink !== undefined) {
      where.push('m.has_link = ?')
      params.push(filter.hasLink ? 1 : 0)
    }

    if (filter.hasForward !== undefined) {
      where.push('m.has_forward = ?')
      params.push(filter.hasForward ? 1 : 0)
    }

    if (filter.hasFile !== undefined) {
      where.push('m.has_file = ?')
      params.push(filter.hasFile ? 1 : 0)
    }

    if (filter.linkDomain !== undefined && filter.linkDomain.trim().length > 0) {
      const domain = filter.linkDomain.trim().toLowerCase()
      const subDomainLike = `%.${escapeLike(domain)}`
      where.push(
        `EXISTS (
          SELECT 1 FROM message_links ml
          WHERE ml.msg_seq = m.seq
            AND (LOWER(ml.domain) = ? OR LOWER(ml.domain) LIKE ? ESCAPE '\\')
        )`,
      )
      params.push(domain, subDomainLike)
    }

    if (filter.reactionEmoji !== undefined || filter.minReactionCount !== undefined) {
      const rcConds = ['rc.guild_id = m.guild_id', 'rc.msg_id = m.msg_id']
      if (filter.reactionEmoji !== undefined) {
        rcConds.push('rc.emoji_id = ?')
        params.push(filter.reactionEmoji)
      }
      if (filter.minReactionCount !== undefined) {
        rcConds.push('rc.count >= ?')
        params.push(filter.minReactionCount)
      } else {
        rcConds.push('rc.count > 0')
      }
      where.push(`EXISTS (SELECT 1 FROM reaction_counts rc WHERE ${rcConds.join(' AND ')})`)
    }

    if (filter.keyword !== undefined) {
      const kw = filter.keyword.trim()
      if ([...kw].length >= 3) {
        const ftsQuery = escapeFtsPhrase(kw)
        where.push(
          `m.seq IN (
            SELECT rowid FROM search_fts WHERE search_fts MATCH ?
            UNION
            SELECT mm.msg_seq FROM media_fts mf
              JOIN message_media mm ON mm.sha256 = mf.sha256
              WHERE mm.msg_seq IS NOT NULL AND mf.media_fts MATCH ?
            UNION
            SELECT fn.root_msg_seq FROM media_fts mf
              JOIN message_media mm ON mm.sha256 = mf.sha256
              JOIN forward_nodes fn ON fn.id = mm.forward_node_id
              WHERE mf.media_fts MATCH ?
          )`,
        )
        params.push(ftsQuery, ftsQuery, ftsQuery)
      } else if (kw.length > 0) {
        const like = `%${escapeLike(kw)}%`
        where.push(
          `(
            m.plain_text LIKE ? ESCAPE '\\'
            OR EXISTS (
              SELECT 1 FROM forward_nodes fn
              WHERE fn.root_msg_seq = m.seq AND fn.plain_text LIKE ? ESCAPE '\\'
            )
            OR EXISTS (
              SELECT 1 FROM message_links ml
              WHERE ml.msg_seq = m.seq
                AND (ml.title LIKE ? ESCAPE '\\' OR ml.desc LIKE ? ESCAPE '\\' OR ml.url LIKE ? ESCAPE '\\')
            )
            OR EXISTS (
              SELECT 1 FROM message_media mm
              LEFT JOIN media_assets ma ON ma.sha256 = mm.sha256
              WHERE mm.msg_seq = m.seq AND (
                mm.file_name LIKE ? ESCAPE '\\'
                OR ma.vision_summary LIKE ? ESCAPE '\\'
                OR ma.transcript_text LIKE ? ESCAPE '\\'
                OR ma.ocr_text LIKE ? ESCAPE '\\'
              )
            )
            OR EXISTS (
              SELECT 1 FROM forward_nodes fn
              JOIN message_media mm ON mm.forward_node_id = fn.id
              LEFT JOIN media_assets ma ON ma.sha256 = mm.sha256
              WHERE fn.root_msg_seq = m.seq AND (
                mm.file_name LIKE ? ESCAPE '\\'
                OR ma.vision_summary LIKE ? ESCAPE '\\'
                OR ma.transcript_text LIKE ? ESCAPE '\\'
                OR ma.ocr_text LIKE ? ESCAPE '\\'
              )
            )
          )`,
        )
        params.push(like, like, like, like, like, like, like, like, like, like, like, like, like)
      }
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const dir = filter.order === 'asc' ? 'ASC' : 'DESC'
    const limit = Math.min(500, Math.max(1, Math.trunc(filter.limit ?? 50)))
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0))

    const rows = this.db
      .prepare(
        `SELECT m.* FROM messages m
         ${whereSql}
         ORDER BY m.timestamp ${dir}, m.seq ${dir}
         LIMIT ? OFFSET ?`,
      )
      .all<MessageRecord>(...params, limit, offset)

    return this.hydrateMessages(rows, filter.expand)
  }

  getContextWindow(
    ref: MessageRef,
    before = 10,
    after = 10,
    options?: { includeRecalled?: boolean; includeBot?: boolean; expand?: MessageExpandOptions },
  ): EnrichedMessage[] {
    const anchor = this.resolveRef(ref)
    if (!anchor) return []

    const extraConds: string[] = []
    if (!options?.includeRecalled) extraConds.push('recalled = 0')
    if (!options?.includeBot) extraConds.push('is_bot = 0')
    const extraSql = extraConds.length > 0 ? `AND ${extraConds.join(' AND ')}` : ''

    const beforeLimit = Math.max(0, Math.trunc(before))
    const afterLimit = Math.max(0, Math.trunc(after))

    const beforeRows =
      beforeLimit > 0
        ? this.db
            .prepare(
              `SELECT * FROM messages
               WHERE guild_id = ?
                 AND (timestamp < ? OR (timestamp = ? AND seq < ?))
                 ${extraSql}
               ORDER BY timestamp DESC, seq DESC
               LIMIT ?`,
            )
            .all<MessageRecord>(anchor.guild_id, anchor.timestamp, anchor.timestamp, anchor.seq, beforeLimit)
            .reverse()
        : []

    const afterRows =
      afterLimit > 0
        ? this.db
            .prepare(
              `SELECT * FROM messages
               WHERE guild_id = ?
                 AND (timestamp > ? OR (timestamp = ? AND seq > ?))
                 ${extraSql}
               ORDER BY timestamp ASC, seq ASC
               LIMIT ?`,
            )
            .all<MessageRecord>(anchor.guild_id, anchor.timestamp, anchor.timestamp, anchor.seq, afterLimit)
        : []

    return this.hydrateMessages([...beforeRows, anchor, ...afterRows], options?.expand)
  }

  getForwardTree(rootMsgSeq: number): ForwardTreeNode[] {
    const nodes = this.db
      .prepare(
        `SELECT * FROM forward_nodes
         WHERE root_msg_seq = ?
         ORDER BY depth ASC, node_index ASC, id ASC`,
      )
      .all<ForwardNodeRecord>(rootMsgSeq)
    return buildForwardTree(nodes)
  }

  getReplyChain(ref: MessageRef, maxDepth = 10): EnrichedMessage[] {
    const start = this.resolveRef(ref)
    if (!start) return []

    const limit = Math.max(1, Math.trunc(maxDepth))
    const chain: MessageRecord[] = [start]
    const visited = new Set<string>([start.msg_id])

    let current = start
    while (chain.length < limit && current.reply_to_msg_id) {
      const targetMsgId = current.reply_to_msg_id
      if (visited.has(targetMsgId)) break
      const parent = this.db
        .prepare('SELECT * FROM messages WHERE guild_id = ? AND msg_id = ?')
        .get<MessageRecord>(current.guild_id, targetMsgId)
      if (!parent) break
      visited.add(parent.msg_id)
      chain.push(parent)
      current = parent
    }

    return this.hydrateMessages(chain)
  }

  getReactions(ref: MessageRef): { counts: ReactionCountRecord[]; log: ReactionLogRecord[] } {
    let guildId: string
    let msgId: string

    if ('seq' in ref) {
      const msg = this.resolveRef(ref)
      if (!msg) return { counts: [], log: [] }
      guildId = msg.guild_id
      msgId = msg.msg_id
    } else {
      guildId = ref.guildId
      msgId = ref.msgId
    }

    const counts = this.db
      .prepare(
        `SELECT * FROM reaction_counts
         WHERE guild_id = ? AND msg_id = ?
         ORDER BY count DESC, emoji_id ASC`,
      )
      .all<ReactionCountRecord>(guildId, msgId)

    const log = this.db
      .prepare(
        `SELECT * FROM reactions_log
         WHERE guild_id = ? AND msg_id = ?
         ORDER BY timestamp DESC, id DESC`,
      )
      .all<ReactionLogRecord>(guildId, msgId)

    return { counts, log }
  }

  getGroupEvents(filter?: GroupEventQuery): GroupEventRecord[] {
    const where: string[] = []
    const params: unknown[] = []

    if (filter?.guildIds !== undefined) {
      if (filter.guildIds.length === 0) return []
      where.push(`guild_id IN (${filter.guildIds.map(() => '?').join(', ')})`)
      params.push(...filter.guildIds)
    }

    if (filter?.types !== undefined) {
      if (filter.types.length === 0) return []
      where.push(`type IN (${filter.types.map(() => '?').join(', ')})`)
      params.push(...filter.types)
    }

    if (filter?.userId !== undefined) {
      where.push('(operator_id = ? OR target_id = ?)')
      params.push(filter.userId, filter.userId)
    }

    if (filter?.from !== undefined) {
      where.push('timestamp >= ?')
      params.push(filter.from)
    }

    if (filter?.to !== undefined) {
      where.push('timestamp <= ?')
      params.push(filter.to)
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const limit = Math.min(500, Math.max(1, Math.trunc(filter?.limit ?? 50)))
    const offset = Math.max(0, Math.trunc(filter?.offset ?? 0))

    return this.db
      .prepare(
        `SELECT * FROM group_events
         ${whereSql}
         ORDER BY timestamp DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all<GroupEventRecord>(...params, limit, offset)
  }

  resolveUserByName(guildId: string, query: string): MemberIdentityRecord[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const like = `%${escapeLike(trimmed)}%`
    return this.db
      .prepare(
        `SELECT guild_id, user_id, nickname, card, role, title, first_seen, last_seen
         FROM member_identities
         WHERE guild_id = ?
           AND (nickname LIKE ? ESCAPE '\\' OR card LIKE ? ESCAPE '\\')
         ORDER BY last_seen DESC, first_seen DESC`,
      )
      .all<MemberIdentityRecord>(guildId, like, like)
  }

  getMemberHistory(
    guildId: string,
    userId: string,
  ): { identities: MemberIdentityRecord[]; avatars: AvatarHistoryRecord[] } {
    const identities = this.db
      .prepare(
        `SELECT guild_id, user_id, nickname, card, role, title, first_seen, last_seen
         FROM member_identities
         WHERE guild_id = ? AND user_id = ?
         ORDER BY first_seen DESC, id DESC`,
      )
      .all<MemberIdentityRecord>(guildId, userId)

    const avatars = this.db
      .prepare(
        `SELECT entity_type, entity_id, sha256, first_seen, last_seen
         FROM avatar_history
         WHERE entity_type = 'user' AND entity_id = ?
         ORDER BY first_seen DESC, id DESC`,
      )
      .all<AvatarHistoryRecord>(userId)

    return { identities, avatars }
  }

  getGuildHistory(guildId: string): { names: GuildNameRecord[]; avatars: AvatarHistoryRecord[] } {
    const names = this.db
      .prepare(
        `SELECT guild_id, name, first_seen, last_seen
         FROM guild_names
         WHERE guild_id = ?
         ORDER BY first_seen DESC, id DESC`,
      )
      .all<GuildNameRecord>(guildId)

    const avatars = this.db
      .prepare(
        `SELECT entity_type, entity_id, sha256, first_seen, last_seen
         FROM avatar_history
         WHERE entity_type = 'guild' AND entity_id = ?
         ORDER BY first_seen DESC, id DESC`,
      )
      .all<AvatarHistoryRecord>(guildId)

    return { names, avatars }
  }

  getMediaAsset(sha256: string): MediaAssetRecord | null {
    return (
      this.db
        .prepare('SELECT * FROM media_assets WHERE sha256 = ?')
        .get<MediaAssetRecord>(sha256) ?? null
    )
  }

  getMessagesAfterSeq(
    seq: number,
    limit = 100,
    options?: { includeRecalled?: boolean; includeBot?: boolean },
  ): EnrichedMessage[] {
    const where = ['seq > ?']
    if (!options?.includeRecalled) where.push('recalled = 0')
    if (!options?.includeBot) where.push('is_bot = 0')
    const cappedLimit = Math.min(500, Math.max(1, Math.trunc(limit)))

    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE ${where.join(' AND ')}
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all<MessageRecord>(seq, cappedLimit)

    return this.hydrateMessages(rows)
  }

  hydrateMessages(rows: MessageRecord[], expand?: MessageExpandOptions): EnrichedMessage[] {
    if (rows.length === 0) return []

    const seqs = rows.map((r) => r.seq)
    const seqPlaceholders = seqs.map(() => '?').join(', ')

    // Reply snapshots (with fallback batch lookup from local messages)
    const replyLookupMap = new Map<string, ReplySnapshot>()
    if (expand?.reply) {
      const missingTargets = new Map<string, { guildId: string; msgId: string }>()
      for (const row of rows) {
        if (!row.reply_snapshot_json && row.reply_to_msg_id) {
          const key = `${row.guild_id}\0${row.reply_to_msg_id}`
          missingTargets.set(key, { guildId: row.guild_id, msgId: row.reply_to_msg_id })
        }
      }
      if (missingTargets.size > 0) {
        const guildIds = [...new Set([...missingTargets.values()].map((t) => t.guildId))]
        const msgIds = [...new Set([...missingTargets.values()].map((t) => t.msgId))]
        const targetRows = this.db
          .prepare(
            `SELECT guild_id, msg_id, user_id, plain_text, timestamp
             FROM messages
             WHERE guild_id IN (${guildIds.map(() => '?').join(', ')})
               AND msg_id IN (${msgIds.map(() => '?').join(', ')})`,
          )
          .all<{
            guild_id: string
            msg_id: string
            user_id: string
            plain_text: string
            timestamp: number
          }>(...guildIds, ...msgIds)
        for (const tr of targetRows) {
          const key = `${tr.guild_id}\0${tr.msg_id}`
          if (missingTargets.has(key)) {
            replyLookupMap.set(key, {
              msgId: tr.msg_id,
              userId: tr.user_id,
              plainText: tr.plain_text,
              timestamp: tr.timestamp,
            })
          }
        }
      }
    }

    // Forward trees
    const forwardByRoot = new Map<number, ForwardTreeNode[]>()
    if (expand?.forwardTree) {
      const allNodes = this.db
        .prepare(
          `SELECT * FROM forward_nodes
           WHERE root_msg_seq IN (${seqPlaceholders})
           ORDER BY root_msg_seq ASC, depth ASC, node_index ASC, id ASC`,
        )
        .all<ForwardNodeRecord>(...seqs)

      const grouped = new Map<number, ForwardNodeRecord[]>()
      for (const node of allNodes) {
        let list = grouped.get(node.root_msg_seq)
        if (!list) {
          list = []
          grouped.set(node.root_msg_seq, list)
        }
        list.push(node)
      }
      for (const [rootSeq, nodeList] of grouped) {
        forwardByRoot.set(rootSeq, buildForwardTree(nodeList))
      }
    }

    // Media items joined with media_assets (including media inside merged forwards)
    const mediaBySeq = new Map<number, HydratedMediaItem[]>()
    if (expand?.media) {
      const mediaRows = this.db
        .prepare(
          `SELECT
             mm.id, mm.msg_seq, mm.forward_node_id, mm.sha256, mm.idx,
             mm.link_status, mm.source_url, mm.file_name, mm.size_bytes,
             mm.sub_type, mm.summary_hint,
             COALESCE(mm.msg_seq, fn.root_msg_seq) AS owner_msg_seq,
             ma.sha256 AS asset_sha256,
             ma.category AS asset_category,
             ma.kind AS asset_kind,
             ma.mime AS asset_mime,
             ma.local_path AS asset_local_path,
             ma.file_status AS asset_file_status,
             ma.size_bytes AS asset_size_bytes,
             ma.width AS asset_width,
             ma.height AS asset_height,
             ma.duration_ms AS asset_duration_ms,
             ma.vision_summary AS asset_vision_summary,
             ma.vision_status AS asset_vision_status,
             ma.transcript_text AS asset_transcript_text,
             ma.asr_status AS asset_asr_status,
             ma.ocr_text AS asset_ocr_text,
             ma.ocr_status AS asset_ocr_status,
             ma.created_at AS asset_created_at,
             ma.last_used_at AS asset_last_used_at
           FROM message_media mm
           LEFT JOIN forward_nodes fn ON fn.id = mm.forward_node_id
           LEFT JOIN media_assets ma ON ma.sha256 = mm.sha256
           WHERE mm.msg_seq IN (${seqPlaceholders})
              OR fn.root_msg_seq IN (${seqPlaceholders})
           ORDER BY owner_msg_seq ASC, (mm.forward_node_id IS NOT NULL) ASC, mm.idx ASC, mm.id ASC`,
        )
        .all<JoinedMediaRow & { owner_msg_seq: number }>(...seqs, ...seqs)

      for (const mr of mediaRows) {
        const ownerSeq = mr.owner_msg_seq
        if (ownerSeq === null || ownerSeq === undefined) continue
        const asset: MediaAssetRecord | null = mr.asset_sha256
          ? {
              sha256: mr.asset_sha256,
              category: mr.asset_category!,
              kind: mr.asset_kind!,
              mime: mr.asset_mime,
              local_path: mr.asset_local_path,
              file_status: mr.asset_file_status!,
              size_bytes: mr.asset_size_bytes,
              width: mr.asset_width,
              height: mr.asset_height,
              duration_ms: mr.asset_duration_ms,
              vision_summary: mr.asset_vision_summary,
              vision_status: mr.asset_vision_status!,
              transcript_text: mr.asset_transcript_text,
              asr_status: mr.asset_asr_status!,
              ocr_text: mr.asset_ocr_text,
              ocr_status: mr.asset_ocr_status!,
              created_at: mr.asset_created_at!,
              last_used_at: mr.asset_last_used_at!,
            }
          : null

        const item: HydratedMediaItem = {
          id: mr.id,
          msg_seq: mr.msg_seq,
          forward_node_id: mr.forward_node_id,
          sha256: mr.sha256,
          idx: mr.idx,
          link_status: mr.link_status,
          source_url: mr.source_url,
          file_name: mr.file_name,
          size_bytes: mr.size_bytes,
          sub_type: mr.sub_type,
          summary_hint: mr.summary_hint,
          asset,
        }

        let list = mediaBySeq.get(ownerSeq)
        if (!list) {
          list = []
          mediaBySeq.set(ownerSeq, list)
        }
        list.push(item)
      }
    }

    // Reactions
    const reactionsByKey = new Map<string, ReactionCountRecord[]>()
    if (expand?.reactions) {
      const guildIds = [...new Set(rows.map((r) => r.guild_id))]
      const msgIds = [...new Set(rows.map((r) => r.msg_id))]
      const rcRows = this.db
        .prepare(
          `SELECT * FROM reaction_counts
           WHERE guild_id IN (${guildIds.map(() => '?').join(', ')})
             AND msg_id IN (${msgIds.map(() => '?').join(', ')})
           ORDER BY count DESC, emoji_id ASC`,
        )
        .all<ReactionCountRecord>(...guildIds, ...msgIds)

      for (const rc of rcRows) {
        const key = `${rc.guild_id}\0${rc.msg_id}`
        let list = reactionsByKey.get(key)
        if (!list) {
          list = []
          reactionsByKey.set(key, list)
        }
        list.push(rc)
      }
    }

    // Sender snapshots as-of message timestamp
    const identityCache = new Map<string, (MemberIdentityRecord & { avatar_sha256: string | null }) | null>()
    const identityStmt = expand?.senderSnapshot
      ? this.db.prepare(
          `SELECT guild_id, user_id, nickname, card, role, title, first_seen, last_seen
           FROM member_identities
           WHERE guild_id = ? AND user_id = ? AND first_seen <= ?
           ORDER BY first_seen DESC, id DESC
           LIMIT 1`,
        )
      : null
    const avatarStmt = expand?.senderSnapshot
      ? this.db.prepare(
          `SELECT sha256 FROM avatar_history
           WHERE entity_type = 'user' AND entity_id = ? AND first_seen <= ?
           ORDER BY first_seen DESC, id DESC
           LIMIT 1`,
        )
      : null

    return rows.map((row) => {
      const enriched: EnrichedMessage = {
        ...row,
        segments: safeParseJson<StoredSegment[]>(row.segments_json, []),
      }

      if (expand?.reply) {
        const parsed = safeParseJson<ReplySnapshot | null>(row.reply_snapshot_json, null)
        if (parsed) {
          enriched.replySnapshot = parsed
        } else if (row.reply_to_msg_id) {
          enriched.replySnapshot =
            replyLookupMap.get(`${row.guild_id}\0${row.reply_to_msg_id}`) ?? null
        } else {
          enriched.replySnapshot = null
        }
      }

      if (expand?.forwardTree) {
        enriched.forwardTree = forwardByRoot.get(row.seq) ?? []
      }

      if (expand?.media) {
        enriched.media = mediaBySeq.get(row.seq) ?? []
      }

      if (expand?.reactions) {
        enriched.reactions = reactionsByKey.get(`${row.guild_id}\0${row.msg_id}`) ?? []
      }

      if (expand?.senderSnapshot && identityStmt && avatarStmt) {
        const cacheKey = `${row.guild_id}\0${row.user_id}\0${row.timestamp}`
        if (!identityCache.has(cacheKey)) {
          const ident = identityStmt.get<MemberIdentityRecord>(
            row.guild_id,
            row.user_id,
            row.timestamp,
          )
          if (ident) {
            const avatar = avatarStmt.get<{ sha256: string }>(row.user_id, row.timestamp)
            identityCache.set(cacheKey, { ...ident, avatar_sha256: avatar?.sha256 ?? null })
          } else {
            identityCache.set(cacheKey, null)
          }
        }
        enriched.senderSnapshot = identityCache.get(cacheKey) ?? null
      }

      return enriched
    })
  }

  // --- Cleaner helpers ---

  getExpiredGuildMessages(
    guildId: string,
    cutoffTs: number,
    limit = 500,
  ): Array<{ seq: number; msg_id: string }> {
    return this.db
      .prepare(
        `SELECT seq, msg_id FROM messages
         WHERE guild_id = ? AND timestamp < ?
         ORDER BY timestamp ASC, seq ASC
         LIMIT ?`,
      )
      .all<{ seq: number; msg_id: string }>(guildId, cutoffTs, Math.max(1, Math.trunc(limit)))
  }

  deleteMessagesBySeq(seqs: number[]): number {
    if (seqs.length === 0) return 0
    return this.db.transaction(() => {
      const placeholders = seqs.map(() => '?').join(', ')

      const targetMessages = this.db
        .prepare(`SELECT seq, guild_id, msg_id FROM messages WHERE seq IN (${placeholders})`)
        .all<{ seq: number; guild_id: string; msg_id: string }>(...seqs)

      if (targetMessages.length === 0) return 0

      this.db
        .prepare(`DELETE FROM search_fts WHERE rowid IN (${placeholders})`)
        .run(...seqs)
      this.db
        .prepare(`DELETE FROM message_mentions WHERE msg_seq IN (${placeholders})`)
        .run(...seqs)
      this.db
        .prepare(`DELETE FROM message_links WHERE msg_seq IN (${placeholders})`)
        .run(...seqs)
      this.db
        .prepare(
          `DELETE FROM message_media
           WHERE forward_node_id IN (
             SELECT id FROM forward_nodes WHERE root_msg_seq IN (${placeholders})
           )`,
        )
        .run(...seqs)
      this.db
        .prepare(`DELETE FROM forward_nodes WHERE root_msg_seq IN (${placeholders})`)
        .run(...seqs)
      this.db
        .prepare(`DELETE FROM message_media WHERE msg_seq IN (${placeholders})`)
        .run(...seqs)

      const delReactionsLog = this.db.prepare(
        'DELETE FROM reactions_log WHERE guild_id = ? AND msg_id = ?',
      )
      const delReactionCounts = this.db.prepare(
        'DELETE FROM reaction_counts WHERE guild_id = ? AND msg_id = ?',
      )
      for (const msg of targetMessages) {
        delReactionsLog.run(msg.guild_id, msg.msg_id)
        delReactionCounts.run(msg.guild_id, msg.msg_id)
      }

      const res = this.db
        .prepare(`DELETE FROM messages WHERE seq IN (${placeholders})`)
        .run(...seqs)
      return res.changes
    })()
  }

  findExpiredChatMediaForGuild(guildId: string, cutoffTs: number): MediaAssetRecord[] {
    return this.db
      .prepare(
        `SELECT ma.*
         FROM media_assets ma
         WHERE ma.category = 'chat'
           AND ma.file_status = 'stored'
           AND (
             EXISTS (
               SELECT 1 FROM message_media mm
               JOIN messages m ON m.seq = mm.msg_seq
               WHERE mm.sha256 = ma.sha256
                 AND m.guild_id = ?
                 AND m.timestamp < ?
             )
             OR EXISTS (
               SELECT 1 FROM message_media mm
               JOIN forward_nodes fn ON fn.id = mm.forward_node_id
               JOIN messages m ON m.seq = fn.root_msg_seq
               WHERE mm.sha256 = ma.sha256
                 AND m.guild_id = ?
                 AND m.timestamp < ?
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM message_media mm2
             JOIN messages m2 ON m2.seq = mm2.msg_seq
             WHERE mm2.sha256 = ma.sha256
               AND NOT (m2.guild_id = ? AND m2.timestamp < ?)
           )
           AND NOT EXISTS (
             SELECT 1 FROM message_media mm3
             JOIN forward_nodes fn3 ON fn3.id = mm3.forward_node_id
             JOIN messages m3 ON m3.seq = fn3.root_msg_seq
             WHERE mm3.sha256 = ma.sha256
               AND NOT (m3.guild_id = ? AND m3.timestamp < ?)
           )
         ORDER BY ma.last_used_at ASC, ma.created_at ASC`,
      )
      .all<MediaAssetRecord>(
        guildId,
        cutoffTs,
        guildId,
        cutoffTs,
        guildId,
        cutoffTs,
        guildId,
        cutoffTs,
      )
  }

  recoverStaleStates(): { evicting: number; visionPending: number; asrPending: number } {
    return this.db.transaction(() => {
      const evicting = this.db
        .prepare(`UPDATE media_assets SET file_status = 'stored' WHERE file_status = 'evicting'`)
        .run().changes
      const visionPending = this.db
        .prepare(`UPDATE media_assets SET vision_status = 'none' WHERE vision_status = 'pending'`)
        .run().changes
      const asrPending = this.db
        .prepare(`UPDATE media_assets SET asr_status = 'none' WHERE asr_status = 'pending'`)
        .run().changes
      return { evicting, visionPending, asrPending }
    })()
  }

  evictMediaAssetIfStatus(sha256: string, expectedStatus: 'stored' | 'evicting'): boolean {
    const res = this.db
      .prepare(
        `UPDATE media_assets
         SET file_status = 'evicted', local_path = NULL
         WHERE sha256 = ? AND file_status = ?`,
      )
      .run(sha256, expectedStatus)
    return res.changes > 0
  }

  pruneJobs(doneCutoffMs: number, failedCutoffMs: number): number {
    return this.db.transaction(() => {
      const done = this.db
        .prepare(`DELETE FROM jobs WHERE status = 'done' AND run_after < ?`)
        .run(doneCutoffMs).changes
      const failed = this.db
        .prepare(`DELETE FROM jobs WHERE status = 'failed' AND run_after < ?`)
        .run(failedCutoffMs).changes
      return done + failed
    })()
  }

  getChatMediaForQuota(limit = 200): MediaAssetRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM media_assets
         WHERE category = 'chat' AND file_status = 'stored'
         ORDER BY last_used_at ASC, created_at ASC
         LIMIT ?`,
      )
      .all<MediaAssetRecord>(Math.max(1, Math.trunc(limit)))
  }

  markMediaEvicting(sha256: string): void {
    this.db
      .prepare(
        `UPDATE media_assets
         SET file_status = 'evicting'
         WHERE sha256 = ? AND file_status = 'stored'`,
      )
      .run(sha256)
  }

  evictMediaAsset(sha256: string): void {
    this.db
      .prepare(
        `UPDATE media_assets
         SET file_status = 'evicted', local_path = NULL
         WHERE sha256 = ?`,
      )
      .run(sha256)
  }

  deleteOrphanChatMedia(): string[] {
    return this.db.transaction(() => {
      const orphans = this.db
        .prepare(
          `SELECT rowid, sha256, local_path
           FROM media_assets
           WHERE category = 'chat'
             AND NOT EXISTS (
               SELECT 1 FROM message_media mm WHERE mm.sha256 = media_assets.sha256
             )`,
        )
        .all<{ rowid: number; sha256: string; local_path: string | null }>()

      if (orphans.length === 0) return []

      const delFts = this.db.prepare('DELETE FROM media_fts WHERE rowid = ?')
      const delAsset = this.db.prepare('DELETE FROM media_assets WHERE sha256 = ?')
      const localPaths: string[] = []

      for (const orphan of orphans) {
        delFts.run(orphan.rowid)
        delAsset.run(orphan.sha256)
        if (orphan.local_path) {
          localPaths.push(orphan.local_path)
        }
      }

      return localPaths
    })()
  }

  countTotalChatMedia(): { count: number; totalBytes: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM media_assets
         WHERE category = 'chat' AND file_status = 'stored'`,
      )
      .get<{ count: number; total_bytes: number }>()
    return {
      count: row?.count ?? 0,
      totalBytes: row?.total_bytes ?? 0,
    }
  }

  // --- Internal helpers ---

  private upsertMemberIdentitySnapshot(identity: IdentityInput, timestamp: number): void {
    const nickname = identity.nickname ?? ''
    const card = identity.card ?? ''
    const role = identity.role ?? ''
    const title = identity.title ?? ''

    const prev = this.db
      .prepare(
        `SELECT id, nickname, card, role, title, first_seen, last_seen
         FROM member_identities
         WHERE guild_id = ? AND user_id = ? AND first_seen <= ?
         ORDER BY first_seen DESC, id DESC
         LIMIT 1`,
      )
      .get<{
        id: number
        nickname: string
        card: string
        role: string
        title: string
        first_seen: number
        last_seen: number
      }>(identity.guildId, identity.userId, timestamp)

    if (
      prev &&
      prev.nickname === nickname &&
      prev.card === card &&
      prev.role === role &&
      prev.title === title
    ) {
      if (timestamp > prev.last_seen) {
        this.db
          .prepare('UPDATE member_identities SET last_seen = ? WHERE id = ?')
          .run(timestamp, prev.id)
      }
      return
    }

    if (prev && prev.last_seen > timestamp) {
      const oldLastSeen = prev.last_seen
      if (timestamp > prev.first_seen) {
        this.db
          .prepare('UPDATE member_identities SET last_seen = ? WHERE id = ?')
          .run(timestamp - 1, prev.id)
        this.db
          .prepare(
            `INSERT INTO member_identities (
              guild_id, user_id, nickname, card, role, title, first_seen, last_seen
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(identity.guildId, identity.userId, nickname, card, role, title, timestamp, timestamp)
        this.db
          .prepare(
            `INSERT INTO member_identities (
              guild_id, user_id, nickname, card, role, title, first_seen, last_seen
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            identity.guildId,
            identity.userId,
            prev.nickname,
            prev.card,
            prev.role,
            prev.title,
            timestamp + 1,
            oldLastSeen,
          )
      } else {
        this.db
          .prepare('UPDATE member_identities SET first_seen = ? WHERE id = ?')
          .run(timestamp + 1, prev.id)
        this.db
          .prepare(
            `INSERT INTO member_identities (
              guild_id, user_id, nickname, card, role, title, first_seen, last_seen
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(identity.guildId, identity.userId, nickname, card, role, title, timestamp, timestamp)
      }
      return
    }

    this.db
      .prepare(
        `INSERT INTO member_identities (
          guild_id, user_id, nickname, card, role, title, first_seen, last_seen
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(identity.guildId, identity.userId, nickname, card, role, title, timestamp, timestamp)
  }

  private upsertGuildNameSnapshot(guildId: string, name: string, timestamp: number): void {
    const prev = this.db
      .prepare(
        `SELECT id, name, first_seen, last_seen
         FROM guild_names
         WHERE guild_id = ? AND first_seen <= ?
         ORDER BY first_seen DESC, id DESC
         LIMIT 1`,
      )
      .get<{ id: number; name: string; first_seen: number; last_seen: number }>(guildId, timestamp)

    if (prev && prev.name === name) {
      if (timestamp > prev.last_seen) {
        this.db
          .prepare('UPDATE guild_names SET last_seen = ? WHERE id = ?')
          .run(timestamp, prev.id)
      }
      return
    }

    if (prev && prev.last_seen > timestamp) {
      const oldLastSeen = prev.last_seen
      if (timestamp > prev.first_seen) {
        this.db
          .prepare('UPDATE guild_names SET last_seen = ? WHERE id = ?')
          .run(timestamp - 1, prev.id)
        this.db
          .prepare(
            `INSERT INTO guild_names (guild_id, name, first_seen, last_seen)
             VALUES (?, ?, ?, ?)`,
          )
          .run(guildId, name, timestamp, timestamp)
        this.db
          .prepare(
            `INSERT INTO guild_names (guild_id, name, first_seen, last_seen)
             VALUES (?, ?, ?, ?)`,
          )
          .run(guildId, prev.name, timestamp + 1, oldLastSeen)
      } else {
        this.db
          .prepare('UPDATE guild_names SET first_seen = ? WHERE id = ?')
          .run(timestamp + 1, prev.id)
        this.db
          .prepare(
            `INSERT INTO guild_names (guild_id, name, first_seen, last_seen)
             VALUES (?, ?, ?, ?)`,
          )
          .run(guildId, name, timestamp, timestamp)
      }
      return
    }

    this.db
      .prepare(
        `INSERT INTO guild_names (guild_id, name, first_seen, last_seen)
         VALUES (?, ?, ?, ?)`,
      )
      .run(guildId, name, timestamp, timestamp)
  }

  private syncMediaFtsRow(
    assetRowid: number,
    sha256: string,
    visionSummary: string | null,
    transcriptText: string | null,
    ocrText: string | null,
  ): void {
    this.db.prepare('DELETE FROM media_fts WHERE rowid = ?').run(assetRowid)
    const hasContent =
      (visionSummary !== null && visionSummary.trim().length > 0) ||
      (transcriptText !== null && transcriptText.trim().length > 0) ||
      (ocrText !== null && ocrText.trim().length > 0)
    if (!hasContent) return

    this.db
      .prepare(
        `INSERT INTO media_fts (rowid, sha256, vision_summary, transcript_text, ocr_text)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(assetRowid, sha256, visionSummary ?? '', transcriptText ?? '', ocrText ?? '')
  }
}
