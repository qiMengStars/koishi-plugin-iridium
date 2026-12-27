import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { PermanentJobError, type JobHandler, type JobQueueLogger } from '../jobs/queue'
import type { AnalysisStatus, AsrConfig, MediaAssetRecord } from '../types'
import type { RpmLimiter } from './rate-limit'

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404])
const SILK_HEADER = Buffer.from('#!SILK_V3', 'ascii')
const SILK_HEADER_WITH_STX = Buffer.from('\x02#!SILK_V3', 'ascii')
const SILK_SAMPLE_RATE = 24000

export interface SilkDecodeResult {
  data: Uint8Array
}

export type SilkDecoderFn = (input: Uint8Array, sampleRate: number) => Promise<SilkDecodeResult>

export interface AsrTranscriberRepo {
  getMediaAsset(sha256: string): MediaAssetRecord | null
  updateMediaAnalysis(
    sha256: string,
    patch: { transcriptText?: string | null; asrStatus?: AnalysisStatus },
  ): void
}

export interface AsrTranscriberOptions {
  config: AsrConfig
  repo: AsrTranscriberRepo
  mediaDir: string
  fetchFn?: typeof globalThis.fetch
  silkDecoder?: SilkDecoderFn
  limiter?: RpmLimiter
  logger?: JobQueueLogger
}

function getDynamicRequire(): NodeRequire {
  if (typeof require === 'function') {
    return require
  }
  const metaUrl = import.meta.url
  if (metaUrl) {
    return createRequire(metaUrl)
  }
  return createRequire(path.join(process.cwd(), 'package.json'))
}

function loadSilkDecoder(): SilkDecoderFn {
  let mod: unknown
  try {
    const req = getDynamicRequire()
    const moduleName = 'silk-wasm'
    mod = req(moduleName)
  } catch {
    throw new PermanentJobError('silk-wasm is required to decode QQ SILK audio')
  }
  const decode = (mod as { decode?: unknown } | null)?.decode
  if (typeof decode !== 'function') {
    throw new PermanentJobError('silk-wasm is required to decode QQ SILK audio')
  }
  return decode as SilkDecoderFn
}

function combineAbortSignals(
  external?: AbortSignal,
  timeoutMs?: number,
): { signal?: AbortSignal; cleanup: () => void } {
  const signals: AbortSignal[] = []
  if (external) signals.push(external)
  if (timeoutMs !== undefined && timeoutMs > 0 && typeof AbortSignal.timeout === 'function') {
    signals.push(AbortSignal.timeout(timeoutMs))
  }

  if (signals.length === 0) {
    return { signal: undefined, cleanup: () => {} }
  }
  if (signals.length === 1) {
    return { signal: signals[0], cleanup: () => {} }
  }
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any(signals), cleanup: () => {} }
  }

  const controller = new AbortController()
  const cleanups: Array<() => void> = []
  for (const sig of signals) {
    if (sig.aborted) {
      controller.abort(sig.reason)
      return { signal: controller.signal, cleanup: () => {} }
    }
    const onAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(sig.reason)
      }
    }
    sig.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => sig.removeEventListener('abort', onAbort))
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) fn()
    },
  }
}

export function isSilkBuffer(data: Buffer): boolean {
  if (data.length >= SILK_HEADER.length && data.subarray(0, SILK_HEADER.length).equals(SILK_HEADER)) {
    return true
  }
  if (
    data.length >= SILK_HEADER_WITH_STX.length &&
    data.subarray(0, SILK_HEADER_WITH_STX.length).equals(SILK_HEADER_WITH_STX)
  ) {
    return true
  }
  return false
}

export function pcm16ToWav(pcm: Uint8Array, sampleRate = 24000, channels = 1): Buffer {
  const bitsPerSample = 16
  const blockAlign = channels * (bitsPerSample / 8)
  const byteRate = sampleRate * blockAlign
  const dataSize = pcm.byteLength
  const header = Buffer.allocUnsafe(44)

  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(dataSize, 40)

  return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)])
}

function matchAudioFormat(mime?: string | null): { filename: string; mime: string } {
  const normalized = (mime ?? '').split(';')[0].trim().toLowerCase()
  switch (normalized) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return { filename: 'audio.mp3', mime: 'audio/mpeg' }
    case 'audio/ogg':
    case 'application/ogg':
      return { filename: 'audio.ogg', mime: 'audio/ogg' }
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return { filename: 'audio.wav', mime: 'audio/wav' }
    case 'audio/amr':
    case 'audio/amr-nb':
    case 'audio/amr-wb':
      return { filename: 'audio.amr', mime: 'audio/amr' }
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
    case 'audio/aac':
      return { filename: 'audio.m4a', mime: 'audio/mp4' }
    case 'audio/flac':
    case 'audio/x-flac':
      return { filename: 'audio.flac', mime: 'audio/flac' }
    default:
      return { filename: 'audio.mp3', mime: 'audio/mpeg' }
  }
}

export async function decodeAudioForAsr(
  data: Buffer,
  mime?: string | null,
  opts?: { silkDecoder?: SilkDecoderFn },
): Promise<{ buffer: Buffer; filename: string; mime: string }> {
  if (isSilkBuffer(data)) {
    const decoder = opts?.silkDecoder ?? loadSilkDecoder()
    const result = await decoder(data, SILK_SAMPLE_RATE)
    const wav = pcm16ToWav(result.data, SILK_SAMPLE_RATE, 1)
    return {
      buffer: wav,
      filename: 'audio.wav',
      mime: 'audio/wav',
    }
  }

  const matched = matchAudioFormat(mime)
  return {
    buffer: data,
    filename: matched.filename,
    mime: matched.mime,
  }
}

export class AsrTranscriber {
  private readonly config: AsrConfig
  private readonly repo: AsrTranscriberRepo
  private readonly mediaDir: string
  private readonly fetchFn: typeof globalThis.fetch
  private readonly silkDecoder?: SilkDecoderFn
  private readonly limiter?: RpmLimiter
  private readonly logger?: JobQueueLogger
  private readonly inFlight = new Map<string, Promise<string | null>>()

  constructor(options: AsrTranscriberOptions) {
    this.config = options.config
    this.repo = options.repo
    this.mediaDir = options.mediaDir
    this.fetchFn = options.fetchFn ?? globalThis.fetch
    this.silkDecoder = options.silkDecoder
    this.limiter = options.limiter
    this.logger = options.logger
  }

  transcribeAsset(
    sha256: string,
    opts?: { signal?: AbortSignal; force?: boolean },
  ): Promise<string | null> {
    const existing = this.inFlight.get(sha256)
    if (existing) {
      return existing
    }

    const promise = this.runTranscribe(sha256, opts).finally(() => {
      this.inFlight.delete(sha256)
    })
    this.inFlight.set(sha256, promise)
    return promise
  }

  private async runTranscribe(
    sha256: string,
    opts?: { signal?: AbortSignal; force?: boolean },
  ): Promise<string | null> {
    const asset = this.repo.getMediaAsset(sha256)
    if (!asset) return null

    if (!opts?.force && asset.asr_status === 'done' && asset.transcript_text) {
      return asset.transcript_text
    }

    if (!this.config.baseUrl.trim() || !this.config.model.trim()) {
      return null
    }

    if (asset.file_status !== 'stored' && asset.file_status !== 'evicting') {
      return null
    }

    if (!asset.local_path) {
      return null
    }

    const filePath = path.isAbsolute(asset.local_path)
      ? asset.local_path
      : path.join(this.mediaDir, asset.local_path)

    let data: Buffer
    try {
      data = await fs.readFile(filePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null
      }
      throw err
    }

    this.repo.updateMediaAnalysis(sha256, { asrStatus: 'pending' })

    const { signal, cleanup } = combineAbortSignals(opts?.signal, this.config.timeoutMs)
    try {
      if (this.limiter) {
        await this.limiter.acquire(signal)
      }

      const audio = await decodeAudioForAsr(data, asset.mime, { silkDecoder: this.silkDecoder })

      const form = new FormData()
      form.append(
        'file',
        new Blob([new Uint8Array(audio.buffer)], { type: audio.mime }),
        audio.filename,
      )
      form.append('model', this.config.model)

      const endpoint = `${this.config.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`
      const headers: Record<string, string> = {}
      const apiKey = this.config.apiKey.trim()
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`
      }

      const res = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: form,
        signal,
      })

      if (!res.ok) {
        const errSnippet = (await res.text().catch(() => '')).slice(0, 300)
        const message = `ASR API HTTP ${res.status}: ${errSnippet || res.statusText}`
        if (PERMANENT_HTTP_STATUSES.has(res.status)) {
          this.repo.updateMediaAnalysis(sha256, { asrStatus: 'failed' })
          throw new PermanentJobError(message, res.status)
        }
        throw new Error(message)
      }

      const contentType = res.headers.get('content-type')?.toLowerCase() ?? ''
      let rawText = ''
      if (contentType.includes('text/plain')) {
        rawText = await res.text()
      } else {
        const json = (await res.json()) as { text?: unknown } | null
        rawText = typeof json?.text === 'string' ? json.text : ''
      }

      const transcriptText = rawText.trim()
      this.repo.updateMediaAnalysis(sha256, {
        transcriptText,
        asrStatus: 'done',
      })
      return transcriptText
    } finally {
      cleanup()
    }
  }
}

export function createAsrTranscribeHandler(
  transcriber: AsrTranscriber,
): JobHandler<{ sha256: string }> {
  return async (payload) => {
    if (!payload?.sha256) {
      throw new PermanentJobError('asr_transcribe job missing sha256')
    }
    await transcriber.transcribeAsset(payload.sha256)
  }
}
