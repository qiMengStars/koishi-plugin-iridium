import type {
  AtSegment,
  FaceSegment,
  FileSegment,
  ForwardSegment,
  ImageSegment,
  InlineKeyboardSegment,
  JsonCardSegment,
  MarkdownSegment,
  MFaceSegment,
  PokeSegment,
  RecordSegment,
  ReplySegment,
  StoredSegment,
  TextSegment,
  UnknownSegment,
  VideoSegment,
  XmlCardSegment,
} from '../types'
import type { OneBotSegment } from './types'

export const DEFAULT_MAX_JSON_CARD_BYTES = 8192

export interface ParsedLink {
  url: string
  domain: string
  title: string | null
  desc: string | null
  kind: 'url' | 'json' | 'xml'
}

export type MediaPlaceholderKind = 'image' | 'sticker' | 'animated' | 'audio' | 'video' | 'file'

export interface MediaPlaceholder {
  segIndex: number
  idx: number
  sourceUrl: string | null
  fileName: string | null
  sizeBytes: number | null
  subType: string | null
  summaryHint: string | null
  kind: MediaPlaceholderKind
}

export interface ParseOptions {
  maxJsonCardBytes?: number
}

export interface ParsedOneBotMessage {
  segments: StoredSegment[]
  plainText: string
  mentions: string[]
  links: ParsedLink[]
  mediaPlaceholders: MediaPlaceholder[]
  replyToMsgId: string | null
  forwardIds: string[]
  flags: {
    hasMedia: boolean
    hasLink: boolean
    hasForward: boolean
    hasFile: boolean
  }
}

export function normalizeMsgId(id: string | number): string {
  return String(id).trim()
}

export function normalizeTimestamp(ts: number | string | null | undefined): number {
  if (ts === null || ts === undefined) return Math.floor(Date.now())
  const num = typeof ts === 'number' ? ts : Number(ts)
  if (!Number.isFinite(num)) return Math.floor(Date.now())
  if (Math.abs(num) < 1e12) return Math.round(num * 1000)
  return Math.trunc(num)
}

export function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function isBase64DataUrl(value: string | undefined): boolean {
  return typeof value === 'string' && /^base64:\/\//i.test(value.trim())
}

function isHttpUrl(value: string | undefined): value is string {
  if (!value) return false
  const trimmed = value.trim()
  return /^https?:\/\//i.test(trimmed)
}

function hasGifExtension(value: string | undefined): boolean {
  if (!value) return false
  return /\.gif(?:$|[?#])/i.test(value.trim())
}

function unescapeCqText(input: string, isParam: boolean): string {
  let out = input.replace(/&#91;/g, '[').replace(/&#93;/g, ']')
  if (isParam) out = out.replace(/&#44;/g, ',')
  return out.replace(/&amp;/g, '&')
}

function parseCqString(raw: string): OneBotSegment[] {
  const segments: OneBotSegment[] = []
  const cqRegex = /\[CQ:([^,\]]+)((?:,[^\]]*)?)\]/g
  let lastIndex = 0

  for (let match = cqRegex.exec(raw); match !== null; match = cqRegex.exec(raw)) {
    if (match.index > lastIndex) {
      const text = unescapeCqText(raw.slice(lastIndex, match.index), false)
      if (text.length > 0) {
        segments.push({ type: 'text', data: { text } })
      }
    }

    const type = match[1].trim()
    const paramStr = match[2] ?? ''
    const data: Record<string, unknown> = {}

    if (paramStr.length > 1) {
      const pairs = paramStr.slice(1).split(',')
      for (const pair of pairs) {
        const eqIdx = pair.indexOf('=')
        if (eqIdx === -1) continue
        const key = pair.slice(0, eqIdx).trim()
        const value = unescapeCqText(pair.slice(eqIdx + 1), true)
        if (key) data[key] = value
      }
    }

    segments.push({ type, data })
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < raw.length) {
    const text = unescapeCqText(raw.slice(lastIndex), false)
    if (text.length > 0) {
      segments.push({ type: 'text', data: { text } })
    }
  }

  return segments
}

const URL_REGEX = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi
const TRAILING_PUNCT = new Set([
  ')', ']', '}', '，', '。', '；', '：', '！', '？', '、',
  ',', '.', ';', ':', '!', '?', '>', "'", '"', '”', '’', '）', '】', '》',
])

function stripTrailingPunctuation(url: string): string {
  let end = url.length
  while (end > 0) {
    const ch = url[end - 1]
    if (!TRAILING_PUNCT.has(ch)) break
    if (ch === ')') {
      const slice = url.slice(0, end)
      const openCount = (slice.match(/\(/g) ?? []).length
      const closeCount = (slice.match(/\)/g) ?? []).length
      if (closeCount <= openCount) break
    }
    if (ch === ']') {
      const slice = url.slice(0, end)
      const openCount = (slice.match(/\[/g) ?? []).length
      const closeCount = (slice.match(/\]/g) ?? []).length
      if (closeCount <= openCount) break
    }
    end -= 1
  }
  return url.slice(0, end)
}

function extractUrlsFromText(text: string): string[] {
  const urls: string[] = []
  URL_REGEX.lastIndex = 0
  for (let match = URL_REGEX.exec(text); match !== null; match = URL_REGEX.exec(text)) {
    const cleaned = stripTrailingPunctuation(match[0])
    if (isHttpUrl(cleaned) && extractDomain(cleaned)) {
      urls.push(cleaned)
    }
  }
  return urls
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string') {
      const trimmed = v.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const KNOWN_META_KEYS = [
  'detail_1',
  'news',
  'feed',
  'music',
  'video',
  'luobo',
  'contact',
  'location',
  'miniapp',
]

function extractJsonCardMeta(parsed: Record<string, unknown>): {
  app?: string
  prompt?: string
  title?: string
  desc?: string
  url?: string
  cover?: string
} {
  const app = firstNonEmptyString(parsed.app)
  const prompt = firstNonEmptyString(parsed.prompt)

  let title: string | undefined
  let desc: string | undefined
  let url: string | undefined
  let cover: string | undefined

  const candidates: Record<string, unknown>[] = []
  if (isPlainObject(parsed.meta)) {
    const meta = parsed.meta
    const seen = new Set<string>()
    for (const key of KNOWN_META_KEYS) {
      if (isPlainObject(meta[key])) {
        candidates.push(meta[key])
        seen.add(key)
      }
    }
    for (const [key, val] of Object.entries(meta)) {
      if (!seen.has(key) && isPlainObject(val)) {
        candidates.push(val)
      }
    }
  }
  candidates.push(parsed)

  for (const node of candidates) {
    if (!title) title = firstNonEmptyString(node.title)
    if (!desc) desc = firstNonEmptyString(node.desc, node.summary, node.description)
    if (!url) {
      const rawUrl = firstNonEmptyString(
        node.jumpUrl,
        node.qqdocurl,
        node.url,
        node.musicUrl,
        node.link,
        node.docUrl,
      )
      if (isHttpUrl(rawUrl)) url = rawUrl.trim()
    }
    if (!cover) {
      const rawCover = firstNonEmptyString(node.preview, node.cover, node.picUrl, node.pic, node.icon)
      if (isHttpUrl(rawCover)) cover = rawCover.trim()
    }
  }

  return { app, prompt, title, desc, url, cover }
}

function extractXmlCardMeta(raw: string): {
  title?: string
  desc?: string
  url?: string
} {
  const titleMatch = raw.match(/<title[^>]*>([^<]+)<\/title>/i) ?? raw.match(/\bbrief="([^"]+)"/i)
  const descMatch =
    raw.match(/<summary[^>]*>([^<]+)<\/summary>/i) ?? raw.match(/<desc[^>]*>([^<]+)<\/desc>/i)
  const urlMatch = raw.match(/\burl="([^"]+)"/i)

  const title = titleMatch ? decodeXmlEntities(titleMatch[1]).trim() || undefined : undefined
  const desc = descMatch ? decodeXmlEntities(descMatch[1]).trim() || undefined : undefined
  const rawUrl = urlMatch ? decodeXmlEntities(urlMatch[1]).trim() : undefined
  const url = isHttpUrl(rawUrl) ? rawUrl : undefined

  return { title, desc, url }
}

function formatCardPlainText(
  prompt: string | undefined,
  title: string | undefined,
  desc: string | undefined,
  fallback: string,
): string {
  if (title) {
    if (prompt) {
      if (prompt.includes(title)) return prompt
      return `${prompt} ${title}`
    }
    return title
  }
  if (prompt) return prompt
  if (desc) return desc
  return fallback
}

export function parseOneBotMessage(
  message: OneBotSegment[] | string,
  options?: ParseOptions,
): ParsedOneBotMessage {
  const maxJsonCardBytes = options?.maxJsonCardBytes ?? DEFAULT_MAX_JSON_CARD_BYTES
  const rawSegments = typeof message === 'string' ? parseCqString(message) : Array.isArray(message) ? message : []

  const segments: StoredSegment[] = []
  const textParts: string[] = []
  const mentionSet = new Set<string>()
  const linkMap = new Map<string, ParsedLink>()
  const mediaPlaceholders: MediaPlaceholder[] = []
  const forwardIdSet = new Set<string>()
  let replyToMsgId: string | null = null

  const addLink = (url: string, title: string | null, desc: string | null, kind: 'url' | 'json' | 'xml') => {
    const trimmed = url.trim()
    if (!isHttpUrl(trimmed)) return
    const domain = extractDomain(trimmed)
    if (!domain) return
    const existing = linkMap.get(trimmed)
    if (!existing) {
      linkMap.set(trimmed, { url: trimmed, domain, title, desc, kind })
      return
    }
    if (!existing.title && title) existing.title = title
    if (!existing.desc && desc) existing.desc = desc
    if (existing.kind === 'url' && kind !== 'url') existing.kind = kind
  }

  for (let i = 0; i < rawSegments.length; i++) {
    const rawSeg = rawSegments[i]
    if (!rawSeg || typeof rawSeg.type !== 'string') continue
    const data = isPlainObject(rawSeg.data) ? rawSeg.data : {}
    const segIndex = segments.length

    switch (rawSeg.type) {
      case 'text': {
        const text = asString(data.text) ?? ''
        const seg: TextSegment = { type: 'text', text }
        segments.push(seg)
        if (text) {
          textParts.push(text)
          for (const url of extractUrlsFromText(text)) {
            addLink(url, null, null, 'url')
          }
        }
        break
      }

      case 'at': {
        const userId = asString(data.qq ?? data.user_id ?? data.id)?.trim() ?? ''
        const name = asString(data.name)?.trim() || undefined
        const seg: AtSegment = {
          type: 'at',
          user_id: userId,
          ...(name ? { name } : {}),
        }
        segments.push(seg)
        if (userId) {
          mentionSet.add(userId)
          if (name) {
            textParts.push(`@${name}`)
          } else if (userId === 'all') {
            textParts.push('@全体成员')
          } else {
            textParts.push(`@${userId}`)
          }
        }
        break
      }

      case 'reply': {
        const rawId = data.id ?? data.msg_id
        const msgId = rawId !== undefined && rawId !== null ? normalizeMsgId(rawId as string | number) : ''
        const seg: ReplySegment = { type: 'reply', msg_id: msgId }
        segments.push(seg)
        if (replyToMsgId === null && msgId.length > 0) {
          replyToMsgId = msgId
        }
        break
      }

      case 'image': {
        const rawFile = asString(data.file)
        const rawUrl = asString(data.url)
        const fileIsBase64 = isBase64DataUrl(rawFile)
        const urlIsBase64 = isBase64DataUrl(rawUrl)
        const hasBase64 = fileIsBase64 || urlIsBase64

        const sourceUrl = hasBase64
          ? null
          : isHttpUrl(rawUrl)
            ? rawUrl.trim()
            : isHttpUrl(rawFile)
              ? rawFile.trim()
              : null

        const fileIsHttp = isHttpUrl(rawFile)
        const storedFile = !fileIsBase64 && !fileIsHttp && rawFile ? rawFile : undefined

        const rawSubType = data.sub_type
        const subType = rawSubType !== undefined && rawSubType !== null ? String(rawSubType) : null
        const summary = asString(data.summary)?.trim() || undefined

        const isSticker = subType === '1' || (summary !== undefined && summary.includes('表情'))
        const isAnimated =
          !isSticker && (hasGifExtension(rawFile) || hasGifExtension(rawUrl) || asString(data.file_type)?.toLowerCase() === 'gif')
        const kind: MediaPlaceholderKind = isSticker ? 'sticker' : isAnimated ? 'animated' : 'image'

        const seg: ImageSegment = {
          type: 'image',
          ...(rawSubType !== undefined && rawSubType !== null
            ? { sub_type: typeof rawSubType === 'number' ? rawSubType : String(rawSubType) }
            : {}),
          ...(summary ? { summary } : {}),
          ...(storedFile ? { file: storedFile } : {}),
          ...(hasBase64 ? { base64_omitted: true } : {}),
          ...(sourceUrl ? { url_omitted: true } : {}),
        }
        segments.push(seg)

        mediaPlaceholders.push({
          segIndex,
          idx: mediaPlaceholders.length,
          sourceUrl,
          fileName: storedFile ?? null,
          sizeBytes: asNumber(data.file_size ?? data.size) ?? null,
          subType,
          summaryHint: summary ?? (kind === 'sticker' ? 'sticker' : null),
          kind,
        })

        if (kind === 'sticker') {
          textParts.push(summary && /^\[.*\]$/.test(summary) ? summary : '[表情]')
        } else {
          textParts.push('[图片]')
        }
        break
      }

      case 'mface': {
        const emojiId = asString(data.emoji_id)
        const emojiPackageId = asString(data.emoji_package_id)
        const summary = asString(data.summary)?.trim() || undefined
        const key = asString(data.key)
        const rawUrl = asString(data.url)
        const sourceUrl = isBase64DataUrl(rawUrl) ? null : isHttpUrl(rawUrl) ? rawUrl.trim() : null

        const seg: MFaceSegment = {
          type: 'mface',
          ...(emojiId ? { emoji_id: emojiId } : {}),
          ...(emojiPackageId ? { emoji_package_id: emojiPackageId } : {}),
          ...(summary ? { summary } : {}),
          ...(key ? { key } : {}),
        }
        segments.push(seg)

        if (sourceUrl) {
          mediaPlaceholders.push({
            segIndex,
            idx: mediaPlaceholders.length,
            sourceUrl,
            fileName: null,
            sizeBytes: asNumber(data.file_size ?? data.size) ?? null,
            subType: 'mface',
            summaryHint: summary ?? 'sticker',
            kind: 'sticker',
          })
        }

        if (summary) {
          textParts.push(/^\[.*\]$/.test(summary) ? summary : `[${summary}]`)
        } else {
          textParts.push('[表情]')
        }
        break
      }

      case 'face': {
        const id = asString(data.id) ?? ''
        const rawMeta = isPlainObject(data.raw) ? data.raw : undefined
        const seg: FaceSegment = {
          type: 'face',
          id,
          ...(rawMeta ? { raw: rawMeta } : {}),
        }
        segments.push(seg)
        textParts.push(id ? `[表情:${id}]` : '[表情]')
        break
      }

      case 'record': {
        const rawFile = asString(data.file)
        const rawUrl = asString(data.url)
        const hasBase64 = isBase64DataUrl(rawFile) || isBase64DataUrl(rawUrl)
        const sourceUrl = hasBase64
          ? null
          : isHttpUrl(rawUrl)
            ? rawUrl.trim()
            : isHttpUrl(rawFile)
              ? rawFile.trim()
              : null
        const storedFile = !isBase64DataUrl(rawFile) && !isHttpUrl(rawFile) && rawFile ? rawFile : undefined
        const durationMs =
          asNumber(data.duration_ms) ??
          (asNumber(data.duration ?? data.length ?? data.time) !== undefined
            ? Math.round((asNumber(data.duration ?? data.length ?? data.time) as number) * 1000)
            : undefined)

        const seg: RecordSegment = {
          type: 'record',
          ...(storedFile ? { file: storedFile } : {}),
          ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
        }
        segments.push(seg)

        mediaPlaceholders.push({
          segIndex,
          idx: mediaPlaceholders.length,
          sourceUrl,
          fileName: storedFile ?? null,
          sizeBytes: asNumber(data.file_size ?? data.size) ?? null,
          subType: null,
          summaryHint: null,
          kind: 'audio',
        })

        textParts.push('[语音]')
        break
      }

      case 'video': {
        const rawFile = asString(data.file)
        const rawUrl = asString(data.url)
        const hasBase64 = isBase64DataUrl(rawFile) || isBase64DataUrl(rawUrl)
        const sourceUrl = hasBase64
          ? null
          : isHttpUrl(rawUrl)
            ? rawUrl.trim()
            : isHttpUrl(rawFile)
              ? rawFile.trim()
              : null
        const storedFile = !isBase64DataUrl(rawFile) && !isHttpUrl(rawFile) && rawFile ? rawFile : undefined
        const fileSize = asNumber(data.file_size ?? data.size)
        const durationMs =
          asNumber(data.duration_ms) ??
          (asNumber(data.duration ?? data.time) !== undefined
            ? Math.round((asNumber(data.duration ?? data.time) as number) * 1000)
            : undefined)

        const seg: VideoSegment = {
          type: 'video',
          ...(storedFile ? { file: storedFile } : {}),
          ...(fileSize !== undefined ? { file_size: fileSize } : {}),
          ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
        }
        segments.push(seg)

        mediaPlaceholders.push({
          segIndex,
          idx: mediaPlaceholders.length,
          sourceUrl,
          fileName: storedFile ?? null,
          sizeBytes: fileSize ?? null,
          subType: null,
          summaryHint: null,
          kind: 'video',
        })

        textParts.push('[视频]')
        break
      }

      case 'file': {
        const fileId = asString(data.file_id ?? data.id)
        const rawFile = asString(data.file)
        const rawName = asString(data.file_name ?? data.name)
        const fileName =
          rawName || (!isBase64DataUrl(rawFile) && !isHttpUrl(rawFile) ? rawFile : undefined)
        const fileSize = asNumber(data.file_size ?? data.size)
        const rawUrl = asString(data.url)
        const sourceUrl = isBase64DataUrl(rawUrl) ? null : isHttpUrl(rawUrl) ? rawUrl.trim() : null

        const seg: FileSegment = {
          type: 'file',
          ...(fileId ? { file_id: fileId } : {}),
          ...(fileName ? { file_name: fileName } : {}),
          ...(fileSize !== undefined ? { file_size: fileSize } : {}),
        }
        segments.push(seg)

        mediaPlaceholders.push({
          segIndex,
          idx: mediaPlaceholders.length,
          sourceUrl,
          fileName: fileName ?? null,
          sizeBytes: fileSize ?? null,
          subType: null,
          summaryHint: null,
          kind: 'file',
        })

        textParts.push(fileName ? `[文件: ${fileName}]` : '[文件]')
        break
      }

      case 'json': {
        const rawStr = typeof data.data === 'string' ? data.data : JSON.stringify(data.data ?? data)
        const byteLength = Buffer.byteLength(rawStr, 'utf8')
        const trimmed = byteLength > maxJsonCardBytes

        let meta: ReturnType<typeof extractJsonCardMeta> = {}
        try {
          const parsed = JSON.parse(rawStr)
          if (isPlainObject(parsed)) {
            meta = extractJsonCardMeta(parsed)
          }
        } catch {
          // Malformed JSON card: preserve core raw string when within size limit.
        }

        const seg: JsonCardSegment = {
          type: 'json',
          ...(meta.app ? { app: meta.app } : {}),
          ...(meta.prompt ? { prompt: meta.prompt } : {}),
          ...(meta.title ? { title: meta.title } : {}),
          ...(meta.desc ? { desc: meta.desc } : {}),
          ...(meta.url ? { url: meta.url } : {}),
          ...(meta.cover ? { cover: meta.cover } : {}),
          ...(trimmed ? { trimmed: true } : { raw: rawStr, trimmed: false }),
        }
        segments.push(seg)

        if (meta.url) {
          addLink(meta.url, meta.title ?? meta.prompt ?? null, meta.desc ?? null, 'json')
        }

        textParts.push(formatCardPlainText(meta.prompt, meta.title, meta.desc, '[分享卡片]'))
        break
      }

      case 'xml': {
        const rawStr = typeof data.data === 'string' ? data.data : ''
        const byteLength = Buffer.byteLength(rawStr, 'utf8')
        const trimmed = byteLength > maxJsonCardBytes
        const meta = extractXmlCardMeta(rawStr)

        const seg: XmlCardSegment = {
          type: 'xml',
          ...(meta.title ? { title: meta.title } : {}),
          ...(meta.desc ? { desc: meta.desc } : {}),
          ...(meta.url ? { url: meta.url } : {}),
          ...(trimmed ? { trimmed: true } : { raw: rawStr, trimmed: false }),
        }
        segments.push(seg)

        if (meta.url) {
          addLink(meta.url, meta.title ?? null, meta.desc ?? null, 'xml')
        }

        textParts.push(formatCardPlainText(undefined, meta.title, meta.desc, '[XML卡片]'))
        break
      }

      case 'poke': {
        const pokeType = asString(data.type ?? data.poke_type)
        const id = asString(data.id)
        const targetId = asString(data.target_id ?? data.qq)
        const seg: PokeSegment = {
          type: 'poke',
          ...(pokeType ? { poke_type: pokeType } : {}),
          ...(id ? { id } : {}),
          ...(targetId ? { target_id: targetId } : {}),
        }
        segments.push(seg)
        textParts.push('[戳一戳]')
        break
      }

      case 'markdown': {
        const content = asString(data.content ?? data.text ?? data.data) ?? ''
        const seg: MarkdownSegment = { type: 'markdown', content }
        segments.push(seg)
        if (content) {
          textParts.push(content)
          for (const url of extractUrlsFromText(content)) {
            addLink(url, null, null, 'url')
          }
        }
        break
      }

      case 'inline_keyboard': {
        const seg: InlineKeyboardSegment = {
          type: 'inline_keyboard',
          data: data,
        }
        segments.push(seg)
        break
      }

      case 'forward': {
        const forwardId = asString(data.id ?? data.forward_id)?.trim() ?? ''
        const seg: ForwardSegment = { type: 'forward', forward_id: forwardId }
        segments.push(seg)
        if (forwardId) forwardIdSet.add(forwardId)
        textParts.push('[合并转发]')
        break
      }

      default: {
        const seg: UnknownSegment = {
          type: 'unknown',
          raw_type: rawSeg.type,
          ...(Object.keys(data).length > 0 ? { data } : {}),
        }
        segments.push(seg)
        break
      }
    }
  }

  const links = Array.from(linkMap.values())
  const forwardIds = Array.from(forwardIdSet)
  const hasFile = mediaPlaceholders.some((m) => m.kind === 'file')
  const hasMedia = mediaPlaceholders.some((m) => m.kind !== 'file')

  return {
    segments,
    plainText: textParts.join('').trim(),
    mentions: Array.from(mentionSet),
    links,
    mediaPlaceholders,
    replyToMsgId,
    forwardIds,
    flags: {
      hasMedia,
      hasLink: links.length > 0,
      hasForward: forwardIds.length > 0,
      hasFile,
    },
  }
}
