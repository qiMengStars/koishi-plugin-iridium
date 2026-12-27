import crypto from 'node:crypto'
import dns from 'node:dns'
import net from 'node:net'
import path from 'node:path'
import { PermanentJobError, type JobHandler, type JobQueueLogger } from '../jobs/queue'
import { atomicWriteFile, getShardedMediaPath } from '../jobs/workers'
import { combineAbortSignals } from '../utils/runtime'
import type {
  AsrConfig,
  MediaAssetRecord,
  MediaCategory,
  MediaConfig,
  MediaFileStatus,
  MediaKind,
  MediaReadyEvent,
  VisionConfig,
} from '../types'
import {
  AsyncSemaphore,
  detectMediaFormat,
  processImageForStorage,
  type SharpLike,
} from './transcode'

export interface MediaIngestPayload {
  mediaRefId: number
  guildId: string
  msgSeq?: number | null
  forwardNodeId?: number | null
  kind: Exclude<MediaKind, 'avatar'>
  sourceUrl: string | null
  fileName?: string | null
  sizeBytes?: number | null
  subType?: string | null
  isBot: boolean
  selfId: string
  timestamp: number
}

export interface MediaIngestUpsertAssetInput {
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

export interface MediaIngestRepository {
  getMediaAsset(sha256: string): MediaAssetRecord | null
  upsertMediaAsset(asset: MediaIngestUpsertAssetInput): void
  linkMessageMedia(mediaRefId: number, sha256: string, clearSourceUrl?: boolean): void
  markMessageMediaFailed(mediaRefId: number): void
}

export interface MediaIngestClient {
  getRecord?(file: string, outFormat?: string): Promise<{ url?: string; file?: string } | null>
}

export interface MediaIngestConfig {
  mediaDir: string
  media: MediaConfig
  vision: Pick<VisionConfig, 'enabled' | 'triggerMode'>
  asr: Pick<AsrConfig, 'enabled'>
  analyzeBotMedia: boolean
}

export interface MediaIngestDeps {
  config: MediaIngestConfig
  repo: MediaIngestRepository
  getClient?(selfId: string): MediaIngestClient | null | undefined
  enqueueJob?(
    type: 'vision_summary' | 'asr_transcribe',
    payload: { sha256: string },
    opts?: { priority?: number; dedupe?: boolean },
  ): void
  emitMediaReady?(event: MediaReadyEvent): void
  fetchFn?: typeof globalThis.fetch
  dnsLookupFn?: (hostname: string) => Promise<string[]>
  sharpFn?: SharpLike | null
  semaphore?: AsyncSemaphore
  logger?: JobQueueLogger
  now?: () => number
}

export function shouldEnqueueVision(
  kind: MediaKind,
  isBot: boolean,
  deps: Pick<MediaIngestDeps['config'], 'vision' | 'analyzeBotMedia'>,
): boolean {
  if (!deps.vision.enabled) return false
  if (isBot && !deps.analyzeBotMedia) return false
  if (deps.vision.triggerMode === 'on_demand') return false
  if (kind !== 'image' && kind !== 'sticker' && kind !== 'animated') return false
  if (deps.vision.triggerMode === 'non_sticker' && kind !== 'image') return false
  return true
}

export function shouldEnqueueAsr(
  kind: MediaKind,
  isBot: boolean,
  deps: Pick<MediaIngestDeps['config'], 'asr' | 'analyzeBotMedia'>,
): boolean {
  if (!deps.asr.enabled) return false
  if (isBot && !deps.analyzeBotMedia) return false
  if (kind !== 'audio') return false
  return true
}

function isHttpUrl(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false
  return /^https?:\/\//i.test(value.trim())
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase()
  const ver = net.isIP(ip)
  if (ver === 4) return isPrivateIpv4(ip)
  if (ver === 6) {
    if (ip === '::' || ip === '::1') return true
    const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip)
    if (dotted) return isPrivateIpv4(dotted[1])
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip)
    if (hexMapped) {
      const hi = Number.parseInt(hexMapped[1], 16)
      const lo = Number.parseInt(hexMapped[2], 16)
      return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
    }
    if (/^f[cd][0-9a-f]{0,2}:/.test(ip)) return true
    if (/^fe[89ab][0-9a-f]?:/.test(ip)) return true
    return false
  }
  return false
}

export function isPrivateOrLoopbackUrl(urlStr: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(urlStr)
  } catch {
    return true
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (net.isIP(host) !== 0) return isPrivateIp(host)
  return false
}

export function shouldEnqueueMediaIngest(
  payload: Pick<MediaIngestPayload, 'kind' | 'sourceUrl' | 'fileName' | 'sizeBytes'>,
  media: MediaConfig,
): boolean {
  if (checkPolicyAndLimit(payload as MediaIngestPayload, media) === null) return false
  if (isHttpUrl(payload.sourceUrl)) return true
  if (payload.kind === 'audio' && payload.fileName) return true
  return false
}

function normalizeTimestampMs(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return fallback
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
}

function normalizeExt(fileName: string | null | undefined): string {
  if (!fileName) return ''
  return path.extname(fileName).replace(/^\.+/, '').trim().toLowerCase()
}

function checkPolicyAndLimit(payload: MediaIngestPayload, media: MediaConfig): number | null {
  if (!media.enabled) return null

  const declaredSize = typeof payload.sizeBytes === 'number' && payload.sizeBytes > 0 ? payload.sizeBytes : null
  let kindLimit = media.maxDownloadBytes

  switch (payload.kind) {
    case 'audio': {
      if (!media.downloadVoice) return null
      kindLimit = media.maxVoiceMB * 1024 * 1024
      if (declaredSize !== null && declaredSize > kindLimit) return null
      break
    }
    case 'video': {
      if (!media.downloadVideo) return null
      kindLimit = media.maxVideoMB * 1024 * 1024
      if (declaredSize !== null && declaredSize > kindLimit) return null
      break
    }
    case 'file': {
      if (!media.downloadFiles) return null
      kindLimit = media.maxFileMB * 1024 * 1024
      if (declaredSize !== null && declaredSize > kindLimit) return null
      const ext = normalizeExt(payload.fileName)
      const whitelist = new Set(
        media.fileExtWhitelist.map((entry) => entry.replace(/^\.+/, '').trim().toLowerCase()),
      )
      if (!ext || !whitelist.has(ext)) return null
      break
    }
    default:
      break
  }

  return Math.min(kindLimit, media.maxDownloadBytes)
}

async function readResponseWithLimit(
  response: Response,
  maxBytes: number,
  onOversize: () => void,
  signal?: AbortSignal,
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined)
      onOversize()
      throw new PermanentJobError(
        `Media Content-Length (${contentLength}) exceeds max allowed bytes (${maxBytes})`,
      )
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0

    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined)
        throw signal.reason ?? new Error('Media download aborted')
      }
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        onOversize()
        throw new PermanentJobError(
          `Media download stream exceeds max allowed bytes (${maxBytes})`,
        )
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }

    return Buffer.concat(chunks, total)
  }

  const arr = await response.arrayBuffer()
  if (arr.byteLength > maxBytes) {
    onOversize()
    throw new PermanentJobError(
      `Media download (${arr.byteLength}) exceeds max allowed bytes (${maxBytes})`,
    )
  }
  return Buffer.from(arr)
}

export function createMediaIngestHandler(deps: MediaIngestDeps): JobHandler<MediaIngestPayload> {
  const fetchFn = deps.fetchFn ?? globalThis.fetch
  const semaphore = deps.semaphore ?? new AsyncSemaphore(1)
  const now = deps.now ?? (() => Date.now())

  const maybeEnqueueAnalysis = (
    sha256: string,
    payload: MediaIngestPayload,
    existing: MediaAssetRecord | null,
  ): void => {
    if (!deps.enqueueJob) return

    if (shouldEnqueueVision(payload.kind, payload.isBot, deps.config)) {
      if (!existing || (existing.vision_status !== 'done' && existing.vision_status !== 'pending')) {
        deps.enqueueJob('vision_summary', { sha256 }, { priority: 2, dedupe: true })
      }
    }

    if (shouldEnqueueAsr(payload.kind, payload.isBot, deps.config)) {
      if (!existing || (existing.asr_status !== 'done' && existing.asr_status !== 'pending')) {
        deps.enqueueJob('asr_transcribe', { sha256 }, { priority: 2, dedupe: true })
      }
    }
  }

  return async (payload, _job, externalSignal) => {
    const maxBytes = checkPolicyAndLimit(payload, deps.config.media)
    if (maxBytes === null) {
      return
    }

    // URL resolution
    let targetUrl: string | null = isHttpUrl(payload.sourceUrl) ? payload.sourceUrl.trim() : null
    if (!targetUrl && payload.kind === 'audio' && payload.fileName) {
      const client = deps.getClient?.(payload.selfId)
      if (client?.getRecord) {
        const rec = await client.getRecord(payload.fileName, 'mp3')
        if (isHttpUrl(rec?.url)) {
          targetUrl = rec.url.trim()
        } else if (isHttpUrl(rec?.file)) {
          targetUrl = rec.file.trim()
        }
      }
    }

    if (!targetUrl) {
      deps.repo.markMessageMediaFailed(payload.mediaRefId)
      throw new PermanentJobError('No downloadable URL for media', 404)
    }

    const maxRedirects = 5
    const useDnsCheck = !deps.config.media.allowPrivateUrls && (Boolean(deps.dnsLookupFn) || !deps.fetchFn)
    const dnsLookup =
      deps.dnsLookupFn ??
      (async (hostname: string) => {
        const rows = await dns.promises.lookup(hostname, { all: true })
        return rows.map((r) => r.address)
      })

    const validateUrlTarget = async (urlToCheck: string): Promise<void> => {
      if (deps.config.media.allowPrivateUrls) return
      if (isPrivateOrLoopbackUrl(urlToCheck)) {
        deps.repo.markMessageMediaFailed(payload.mediaRefId)
        throw new PermanentJobError(`Blocked private/loopback media URL: ${urlToCheck}`, 403)
      }
      if (!useDnsCheck) return
      const parsedHost = new URL(urlToCheck).hostname.replace(/^\[|\]$/g, '').toLowerCase()
      if (net.isIP(parsedHost) !== 0) return
      let resolvedIps: string[]
      try {
        resolvedIps = await dnsLookup(parsedHost)
      } catch {
        return
      }
      if (resolvedIps.some((ip) => isPrivateIp(ip))) {
        deps.repo.markMessageMediaFailed(payload.mediaRefId)
        throw new PermanentJobError(`Blocked DNS-resolved private media URL: ${urlToCheck}`, 403)
      }
    }

    await validateUrlTarget(targetUrl)

    // Download with timeout, abort signal, manual redirect validation & size cap
    const { signal, cleanup } = combineAbortSignals(
      externalSignal,
      deps.config.media.downloadTimeoutMs ?? 30_000,
    )
    let rawData: Buffer
    let contentType: string | null
    try {
      let currentUrl = targetUrl
      let response: Response | null = null
      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        const res = await fetchFn(currentUrl, { signal, redirect: 'manual' })
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location')
          if (!location || hop === maxRedirects) {
            deps.repo.markMessageMediaFailed(payload.mediaRefId)
            throw new PermanentJobError(`Media redirect blocked or exceeded limit (${res.status})`, 403)
          }
          currentUrl = new URL(location, currentUrl).toString()
          await validateUrlTarget(currentUrl)
          continue
        }
        response = res
        break
      }
      if (!response) {
        deps.repo.markMessageMediaFailed(payload.mediaRefId)
        throw new PermanentJobError('Media download produced no response', 502)
      }
      if (!response.ok) {
        if (response.status === 403 || response.status === 404 || response.status === 410) {
          deps.repo.markMessageMediaFailed(payload.mediaRefId)
          throw new PermanentJobError(
            `Media download failed with HTTP ${response.status}`,
            response.status,
          )
        }
        throw new Error(`Media download failed with HTTP ${response.status}`)
      }
      contentType = response.headers.get('content-type')
      rawData = await readResponseWithLimit(
        response,
        maxBytes,
        () => {
          deps.repo.markMessageMediaFailed(payload.mediaRefId)
        },
        signal,
      )
    } finally {
      cleanup()
    }

    // Strict SHA-256 of raw downloaded bytes
    const sha256 = crypto.createHash('sha256').update(rawData).digest('hex')
    const nowMs = now()
    const ts = normalizeTimestampMs(payload.timestamp, nowMs)

    // Instant dedup hit
    const existing = deps.repo.getMediaAsset(sha256)
    if (existing && existing.file_status === 'stored') {
      deps.repo.upsertMediaAsset({
        sha256,
        category: existing.category,
        kind: existing.kind,
        mime: existing.mime,
        localPath: existing.local_path,
        fileStatus: existing.file_status,
        sizeBytes: existing.size_bytes,
        width: existing.width,
        height: existing.height,
        now: nowMs,
      })
      deps.repo.linkMessageMedia(payload.mediaRefId, sha256, true)
      maybeEnqueueAnalysis(sha256, payload, existing)
      return
    }

    // New or previously evicted asset
    let buffer: Buffer
    let ext: string
    let mime: string
    let width: number | null = null
    let height: number | null = null

    if (payload.kind === 'image' || payload.kind === 'sticker' || payload.kind === 'animated') {
      const processed = await processImageForStorage(rawData, payload.kind, deps.config.media, {
        sharpFn: deps.sharpFn,
        semaphore,
        contentType,
        fileName: payload.fileName,
      })
      buffer = processed.buffer
      ext = processed.ext
      mime = processed.mime
      width = processed.width
      height = processed.height
    } else {
      const detected = detectMediaFormat(rawData, contentType, payload.fileName)
      buffer = rawData
      ext = detected.ext
      mime = detected.mime
    }

    const fullPath = getShardedMediaPath(deps.config.mediaDir, sha256, ext)
    const relativePath = path.relative(deps.config.mediaDir, fullPath).replace(/\\/g, '/')
    await atomicWriteFile(fullPath, buffer)

    deps.repo.upsertMediaAsset({
      sha256,
      category: existing?.category === 'avatar' ? 'avatar' : 'chat',
      kind: existing?.category === 'avatar' ? existing.kind : payload.kind,
      mime,
      localPath: relativePath,
      fileStatus: 'stored',
      sizeBytes: buffer.length,
      width,
      height,
      now: ts,
    })
    deps.repo.linkMessageMedia(payload.mediaRefId, sha256, true)
    deps.emitMediaReady?.({
      sha256,
      kind: payload.kind,
      category: 'chat',
      fileStatus: 'stored',
    })
    maybeEnqueueAnalysis(sha256, payload, existing)
  }
}
