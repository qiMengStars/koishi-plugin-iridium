import type { Context } from 'koishi'

export type ScopeMode = 'all' | 'whitelist'
export type CleanupMode = 'media_only' | 'all'
export type MediaCategory = 'chat' | 'avatar'
export type MediaKind = 'image' | 'sticker' | 'animated' | 'audio' | 'video' | 'file' | 'avatar'
export type MediaFileStatus = 'pending' | 'stored' | 'evicting' | 'evicted' | 'failed' | 'metadata_only'
export type MediaLinkStatus = 'pending' | 'linked' | 'metadata_only' | 'failed'
export type AnalysisStatus = 'none' | 'pending' | 'done' | 'failed'
export type VisionTriggerMode = 'all' | 'non_sticker' | 'on_demand'
export type JobStatus = 'pending' | 'running' | 'done' | 'failed'
export type JobType =
  | 'media_ingest'
  | 'forward_expand'
  | 'reply_backfill'
  | 'send_backfill'
  | 'avatar_check'
  | 'vision_summary'
  | 'asr_transcribe'

export interface GroupOverride {
  enabled?: boolean
  maxDays?: number
  cleanupMode?: CleanupMode
}

export interface MediaConfig {
  enabled: boolean
  staticMaxSide: number
  webpQuality: number
  skipTranscodeUnderKB: number
  gifPassThroughMaxKB: number
  avatarMaxSide: number
  avatarWebpQuality: number
  downloadVoice: boolean
  maxVoiceMB: number
  downloadVideo: boolean
  maxVideoMB: number
  downloadFiles: boolean
  maxFileMB: number
  fileExtWhitelist: string[]
  maxDownloadBytes: number
  downloadTimeoutMs?: number
  allowPrivateUrls?: boolean
}

export interface VisionConfig {
  enabled: boolean
  baseUrl: string
  apiKey: string
  model: string
  triggerMode: VisionTriggerMode
  rpmLimit: number
  maxImageSide: number
  timeoutMs: number
  prompt: string
}

export interface AsrConfig {
  enabled: boolean
  baseUrl: string
  apiKey: string
  model: string
  rpmLimit: number
  timeoutMs: number
}

export interface AnalyzeBeforeEvictConfig {
  enabled: boolean
  timeoutMs: number
  maxPerCleanup: number
}

export interface IridiumConfig {
  scope: ScopeMode
  blacklist: string[]
  whitelist: string[]
  groupOverrides: Record<string, GroupOverride>
  dbPath: string
  mediaDir: string
  maxDays: number
  cleanupMode: CleanupMode
  maxSizeMB: number
  cleanupIntervalHours: number
  backfillOnStart: boolean
  backfillLimit: number
  maxForwardDepth: number
  avatarCheckIntervalHours: number
  analyzeBotMedia: boolean
  maxJsonCardBytes: number
  jobConcurrency: number
  media: MediaConfig
  vision: VisionConfig
  asr: AsrConfig
  analyzeBeforeEvict: AnalyzeBeforeEvictConfig
}

export const DEFAULT_CONFIG: IridiumConfig = {
  scope: 'all',
  blacklist: [],
  whitelist: [],
  groupOverrides: {},
  dbPath: 'data/iridium.db',
  mediaDir: 'data/iridium-media',
  maxDays: 0,
  cleanupMode: 'media_only',
  maxSizeMB: 768,
  cleanupIntervalHours: 6,
  backfillOnStart: true,
  backfillLimit: 150,
  maxForwardDepth: 5,
  avatarCheckIntervalHours: 24,
  analyzeBotMedia: false,
  maxJsonCardBytes: 8192,
  jobConcurrency: 3,
  media: {
    enabled: true,
    staticMaxSide: 1024,
    webpQuality: 72,
    skipTranscodeUnderKB: 80,
    gifPassThroughMaxKB: 512,
    avatarMaxSide: 256,
    avatarWebpQuality: 80,
    downloadVoice: true,
    maxVoiceMB: 5,
    downloadVideo: false,
    maxVideoMB: 10,
    downloadFiles: false,
    maxFileMB: 5,
    fileExtWhitelist: ['pdf', 'md', 'txt', 'docx'],
    maxDownloadBytes: 20 * 1024 * 1024,
    downloadTimeoutMs: 30_000,
    allowPrivateUrls: false,
  },
  vision: {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: 'cn:glm-5.3-flash',
    triggerMode: 'all',
    rpmLimit: 20,
    maxImageSide: 640,
    timeoutMs: 30_000,
    prompt: '请用1-2句简洁中文描述这张图片的画面内容，若图中包含关键文字请一并提取。不要输出多余解释或推理过程。',
  },
  asr: {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: 'FunAudioLLM/SenseVoiceSmall',
    rpmLimit: 20,
    timeoutMs: 45_000,
  },
  analyzeBeforeEvict: {
    enabled: false,
    timeoutMs: 15_000,
    maxPerCleanup: 20,
  },
}

export interface TextSegment {
  type: 'text'
  text: string
}

export interface AtSegment {
  type: 'at'
  user_id: string
  name?: string
}

export interface ReplySegment {
  type: 'reply'
  msg_id: string
}

export interface ImageSegment {
  type: 'image'
  media_ref_id?: number
  sub_type?: string | number
  summary?: string
  file?: string
  url_omitted?: boolean
  base64_omitted?: boolean
}

export interface FaceSegment {
  type: 'face'
  id: string
  raw?: Record<string, unknown>
}

export interface MFaceSegment {
  type: 'mface'
  media_ref_id?: number
  emoji_id?: string
  emoji_package_id?: string
  summary?: string
  key?: string
}

export interface RecordSegment {
  type: 'record'
  media_ref_id?: number
  file?: string
  duration_ms?: number
}

export interface VideoSegment {
  type: 'video'
  media_ref_id?: number
  file?: string
  file_size?: number
  duration_ms?: number
}

export interface FileSegment {
  type: 'file'
  media_ref_id?: number
  file_id?: string
  file_name?: string
  file_size?: number
}

export interface JsonCardSegment {
  type: 'json'
  app?: string
  prompt?: string
  title?: string
  desc?: string
  url?: string
  cover?: string
  raw?: string
  trimmed?: boolean
}

export interface XmlCardSegment {
  type: 'xml'
  title?: string
  desc?: string
  url?: string
  raw?: string
  trimmed?: boolean
}

export interface PokeSegment {
  type: 'poke'
  poke_type?: string
  id?: string
  target_id?: string
}

export interface MarkdownSegment {
  type: 'markdown'
  content: string
}

export interface InlineKeyboardSegment {
  type: 'inline_keyboard'
  data: unknown
}

export interface ForwardSegment {
  type: 'forward'
  forward_id: string
}

export interface UnknownSegment {
  type: 'unknown'
  raw_type: string
  data?: unknown
}

export type StoredSegment =
  | TextSegment
  | AtSegment
  | ReplySegment
  | ImageSegment
  | FaceSegment
  | MFaceSegment
  | RecordSegment
  | VideoSegment
  | FileSegment
  | JsonCardSegment
  | XmlCardSegment
  | PokeSegment
  | MarkdownSegment
  | InlineKeyboardSegment
  | ForwardSegment
  | UnknownSegment

export interface ReplySnapshot {
  msgId: string
  userId: string
  senderName?: string
  plainText: string
  timestamp: number
}

export interface MessageRecord {
  seq: number
  guild_id: string
  msg_id: string
  message_seq: number | null
  channel_id: string
  self_id: string
  user_id: string
  timestamp: number
  segments_json: string
  plain_text: string
  reply_to_msg_id: string | null
  reply_to_user_id: string | null
  reply_snapshot_json: string | null
  has_media: number
  has_link: number
  has_forward: number
  has_file: number
  is_bot: number
  recalled: number
  recalled_at: number | null
  recalled_by: string | null
}

export interface MessageMention {
  msg_seq: number
  guild_id: string
  target_user_id: string
}

export interface MessageLink {
  msg_seq: number
  guild_id: string
  url: string
  domain: string
  title: string | null
  desc: string | null
  kind: 'url' | 'json' | 'xml'
}

export interface ForwardNodeRecord {
  id: number
  root_msg_seq: number
  parent_node_id: number | null
  forward_id: string
  depth: number
  node_index: number
  sender_id: string
  sender_name: string
  reply_to_msg_id: string | null
  segments_json: string
  plain_text: string
  timestamp: number
}

export interface ForwardTreeNode extends ForwardNodeRecord {
  children: ForwardTreeNode[]
}

export interface MediaAssetRecord {
  sha256: string
  category: MediaCategory
  kind: MediaKind
  mime: string | null
  local_path: string | null
  file_status: MediaFileStatus
  size_bytes: number | null
  width: number | null
  height: number | null
  duration_ms: number | null
  vision_summary: string | null
  vision_status: AnalysisStatus
  transcript_text: string | null
  asr_status: AnalysisStatus
  ocr_text: string | null
  ocr_status: AnalysisStatus
  created_at: number
  last_used_at: number
}

export interface MessageMediaLink {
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
}

export interface ReactionLogRecord {
  id: number
  guild_id: string
  msg_id: string
  msg_seq: number | null
  emoji_id: string
  user_id: string
  action: 'add' | 'remove'
  timestamp: number
}

export interface ReactionCountRecord {
  guild_id: string
  msg_id: string
  emoji_id: string
  count: number
  updated_at: number
}

export interface MemberIdentityRecord {
  guild_id: string
  user_id: string
  nickname: string
  card: string
  role: string
  title: string
  first_seen: number
  last_seen: number
}

export interface GuildNameRecord {
  guild_id: string
  name: string
  first_seen: number
  last_seen: number
}

export interface AvatarHistoryRecord {
  entity_type: 'user' | 'guild'
  entity_id: string
  sha256: string
  first_seen: number
  last_seen: number
}

export interface GroupEventRecord {
  id: number
  guild_id: string
  type: string
  operator_id: string | null
  target_id: string | null
  payload_json: string
  timestamp: number
}

export interface JobRecord {
  id: number
  priority: number
  type: JobType
  payload_json: string
  status: JobStatus
  attempts: number
  run_after: number
  last_error: string | null
}

export interface MessageExpandOptions {
  reply?: boolean
  forwardTree?: boolean
  media?: boolean
  reactions?: boolean
  senderSnapshot?: boolean
}

export interface MessageQuery {
  guildIds?: string[]
  from?: number
  to?: number
  userIds?: string[]
  senderNameQuery?: string
  mentionsUserId?: string
  replyToUserId?: string
  replyToMsgId?: string
  keyword?: string
  hasMedia?: boolean
  hasLink?: boolean
  hasForward?: boolean
  hasFile?: boolean
  linkDomain?: string
  reactionEmoji?: string
  minReactionCount?: number
  includeRecalled?: boolean
  includeBot?: boolean
  order?: 'asc' | 'desc'
  limit?: number
  offset?: number
  expand?: MessageExpandOptions
}

export interface HydratedMediaItem extends MessageMediaLink {
  asset?: MediaAssetRecord | null
}

export interface EnrichedMessage extends MessageRecord {
  segments: StoredSegment[]
  replySnapshot?: ReplySnapshot | null
  forwardTree?: ForwardTreeNode[]
  media?: HydratedMediaItem[]
  reactions?: ReactionCountRecord[]
  senderSnapshot?: (MemberIdentityRecord & { avatar_sha256?: string | null }) | null
}

export type MessageRef = { seq: number } | { guildId: string; msgId: string }

export interface GroupEventQuery {
  guildIds?: string[]
  types?: string[]
  userId?: string
  from?: number
  to?: number
  limit?: number
  offset?: number
}

export interface ForwardReadyEvent {
  rootMsgSeq: number
  guildId: string
  msgId: string
  nodeCount: number
}

export interface MediaReadyEvent {
  sha256: string
  kind: MediaKind
  category: MediaCategory
  fileStatus: MediaFileStatus
}

export interface MessageRecalledEvent {
  guildId: string
  msgId: string
  msgSeq: number | null
  recalledBy: string
  recalledAt: number
}

export interface ReactionChangedEvent {
  guildId: string
  msgId: string
  msgSeq: number | null
  emojiId: string
  userId: string
  action: 'add' | 'remove'
  count: number | null
  timestamp: number
}

export interface QuotaWarningEvent {
  totalBytes: number
  maxBytes: number
  dbBytes: number
  mediaBytes: number
  evictedCount: number
}

export interface CleanupResult {
  expiredMessagesDeleted: number
  expiredMediaEvicted: number
  quotaMediaEvicted: number
  totalBytesBefore: number
  totalBytesAfter: number
  dbBytes: number
  mediaBytes: number
  quotaExceededAfterCleanup: boolean
}

export interface GuildActivityStatsOptions {
  includeBot?: boolean
  includeRecalled?: boolean
  tzOffsetMinutes?: number
  topLimit?: number
}

export interface GuildActivityStats {
  guildId: string
  from: number
  to: number
  totalMessages: number
  activeUsers: number
  mediaCount: number
  linkCount: number
  forwardCount: number
  fileCount: number
  hourlyDistribution: number[]
  topSpeakers: Array<{ userId: string; count: number; card?: string; nickname?: string }>
  topReactedMessages: Array<{
    seq: number
    msgId: string
    userId: string
    timestamp: number
    plainText: string
    totalReactions: number
  }>
  eventCounts: Record<string, number>
}

export interface LinkQuery {
  guildIds?: string[]
  from?: number
  to?: number
  userIds?: string[]
  domain?: string
  keyword?: string
  kind?: 'url' | 'json' | 'xml'
  includeRecalled?: boolean
  includeBot?: boolean
  order?: 'asc' | 'desc'
  limit?: number
  offset?: number
}

export interface EnrichedLinkRecord {
  id: number
  msg_seq: number
  msg_id: string
  guild_id: string
  user_id: string
  timestamp: number
  url: string
  domain: string
  title: string | null
  desc: string | null
  kind: 'url' | 'json' | 'xml'
  sender_card?: string | null
  sender_nickname?: string | null
}

export interface MessageSearchStatsOptions {
  tzOffsetMinutes?: number
  topUsersLimit?: number
}

export interface MessageSearchStats {
  total: number
  earliestTimestamp: number | null
  latestTimestamp: number | null
  byMonth: Array<{ month: string; count: number }>
  byUser: Array<{ userId: string; count: number }>
}

export interface HotWindowOptions {
  bucketHours?: number
  limit?: number
  includeBot?: boolean
  includeRecalled?: boolean
}

export interface HotWindowRecord {
  startTs: number
  endTs: number
  messageCount: number
  activeUsers: number
  reactionTotal: number
  heatScore: number
  sampleSeqs: number[]
}

export interface GuildSummaryRecord {
  guildId: string
  latestName: string
  messageCount: number
  lastMessageAt: number | null
}

export interface GuildSearchMatch {
  guildId: string
  latestName: string
  matchedName: string
  isLatestName: boolean
  matchScore: number
}

export interface IridiumServiceApi {
  queryMessages(filter: MessageQuery): EnrichedMessage[]
  getGuildActivityStats(guildId: string, from: number, to: number, options?: GuildActivityStatsOptions): GuildActivityStats
  queryLinks(filter: LinkQuery): EnrichedLinkRecord[]
  searchMessageStats(filter: MessageQuery, options?: MessageSearchStatsOptions): MessageSearchStats
  findHotWindows(guildId: string, from: number, to: number, options?: HotWindowOptions): HotWindowRecord[]
  listGuilds(): GuildSummaryRecord[]
  resolveGuildByName(query: string): GuildSearchMatch[]
  getContextWindow(ref: MessageRef, before?: number, after?: number, options?: { includeRecalled?: boolean; includeBot?: boolean; expand?: MessageExpandOptions }): EnrichedMessage[]
  getForwardTree(rootMsgSeq: number): ForwardTreeNode[]
  getReplyChain(ref: MessageRef, maxDepth?: number): EnrichedMessage[]
  getReactions(ref: MessageRef): { counts: ReactionCountRecord[]; log: ReactionLogRecord[] }
  getGroupEvents(filter?: GroupEventQuery): GroupEventRecord[]
  resolveUserByName(guildId: string, query: string): MemberIdentityRecord[]
  getMemberHistory(guildId: string, userId: string): { identities: MemberIdentityRecord[]; avatars: AvatarHistoryRecord[] }
  getGuildHistory(guildId: string): { names: GuildNameRecord[]; avatars: AvatarHistoryRecord[] }
  getMediaAsset(sha256: string): MediaAssetRecord | null
  readMediaBuffer(sha256: string): Promise<Buffer | null>
  getMessagesAfterSeq(seq: number, limit?: number, options?: { includeRecalled?: boolean; includeBot?: boolean }): EnrichedMessage[]
  ensureVisionSummary(sha256: string): Promise<string | null>
  ensureTranscript(sha256: string): Promise<string | null>
  backupDatabase(destPath: string): Promise<void>
  runCleanupNow(): Promise<CleanupResult>
}

declare module 'koishi' {
  interface Context {
    iridium: IridiumServiceApi
  }

  interface Events {
    'iridium/message'(message: MessageRecord): void
    'iridium/message-recalled'(event: MessageRecalledEvent): void
    'iridium/forward-ready'(event: ForwardReadyEvent): void
    'iridium/media-ready'(event: MediaReadyEvent): void
    'iridium/reaction-changed'(event: ReactionChangedEvent): void
    'iridium/group-event'(event: GroupEventRecord): void
    'iridium/quota-warning'(event: QuotaWarningEvent): void
  }
}

export type _KoishiContextRef = Context
