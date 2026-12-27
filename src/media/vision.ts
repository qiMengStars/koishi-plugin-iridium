import fs from 'node:fs/promises'
import path from 'node:path'
import { PermanentJobError, type JobHandler, type JobQueueLogger } from '../jobs/queue'
import type { AnalysisStatus, MediaAssetRecord, VisionConfig } from '../types'
import type { RpmLimiter } from './rate-limit'

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404])
const MAX_VISION_FRAMES = 3

export interface VisionAnalyzerRepo {
  getMediaAsset(sha256: string): MediaAssetRecord | null
  updateMediaAnalysis(
    sha256: string,
    patch: { visionSummary?: string | null; visionStatus?: AnalysisStatus },
  ): void
}

export interface VisionFrameInput {
  mime: string
  base64: string
  dataUrl: string
}

export interface VisionAnalyzerOptions {
  config: VisionConfig
  repo: VisionAnalyzerRepo
  mediaDir: string
  fetchFn?: typeof globalThis.fetch
  prepareFrames?: (
    data: Buffer,
    maxSide: number,
    opts?: { contentType?: string | null },
  ) => Promise<VisionFrameInput[]>
  limiter?: RpmLimiter
  logger?: JobQueueLogger
}

export function stripThinkingBlocks(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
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

function extractMessageContent(payload: unknown): string {
  const content = (payload as { choices?: Array<{ message?: { content?: unknown } }> } | null)
    ?.choices?.[0]?.message?.content
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (
          typeof part === 'object' &&
          part !== null &&
          (part as { type?: unknown }).type === 'text' &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

export class VisionAnalyzer {
  private readonly config: VisionConfig
  private readonly repo: VisionAnalyzerRepo
  private readonly mediaDir: string
  private readonly fetchFn: typeof globalThis.fetch
  private readonly prepareFrames?: VisionAnalyzerOptions['prepareFrames']
  private readonly limiter?: RpmLimiter
  private readonly logger?: JobQueueLogger
  private readonly inFlight = new Map<string, Promise<string | null>>()

  constructor(options: VisionAnalyzerOptions) {
    this.config = options.config
    this.repo = options.repo
    this.mediaDir = options.mediaDir
    this.fetchFn = options.fetchFn ?? globalThis.fetch
    this.prepareFrames = options.prepareFrames
    this.limiter = options.limiter
    this.logger = options.logger
  }

  analyzeAsset(
    sha256: string,
    opts?: { signal?: AbortSignal; force?: boolean },
  ): Promise<string | null> {
    const existing = this.inFlight.get(sha256)
    if (existing) {
      return existing
    }

    const promise = this.runAnalyze(sha256, opts).finally(() => {
      this.inFlight.delete(sha256)
    })
    this.inFlight.set(sha256, promise)
    return promise
  }

  private async runAnalyze(
    sha256: string,
    opts?: { signal?: AbortSignal; force?: boolean },
  ): Promise<string | null> {
    const asset = this.repo.getMediaAsset(sha256)
    if (!asset) return null

    if (!opts?.force && asset.vision_status === 'done' && asset.vision_summary) {
      return asset.vision_summary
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

    this.repo.updateMediaAnalysis(sha256, { visionStatus: 'pending' })

    const { signal, cleanup } = combineAbortSignals(opts?.signal, this.config.timeoutMs)
    try {
      if (this.limiter) {
        await this.limiter.acquire(signal)
      }

      const rawFrames = this.prepareFrames
        ? await this.prepareFrames(data, this.config.maxImageSide, { contentType: asset.mime })
        : [this.createFallbackFrame(data, asset.mime)]
      const frames = rawFrames.slice(0, MAX_VISION_FRAMES)

      if (frames.length === 0) {
        this.repo.updateMediaAnalysis(sha256, { visionStatus: 'failed' })
        return null
      }

      const endpoint = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      }
      const apiKey = this.config.apiKey.trim()
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`
      }

      const body = {
        model: this.config.model,
        max_tokens: 200,
        temperature: 0.2,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: this.config.prompt },
              ...frames.map((frame) => ({
                type: 'image_url',
                image_url: { url: frame.dataUrl },
              })),
            ],
          },
        ],
      }

      const res = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      })

      if (!res.ok) {
        const errSnippet = (await res.text().catch(() => '')).slice(0, 300)
        const message = `Vision API HTTP ${res.status}: ${errSnippet || res.statusText}`
        if (PERMANENT_HTTP_STATUSES.has(res.status)) {
          this.repo.updateMediaAnalysis(sha256, { visionStatus: 'failed' })
          throw new PermanentJobError(message, res.status)
        }
        throw new Error(message)
      }

      const json = await res.json()
      const visionSummary = stripThinkingBlocks(extractMessageContent(json))
      if (!visionSummary) {
        this.repo.updateMediaAnalysis(sha256, { visionStatus: 'failed' })
        this.logger?.warn?.(`Vision API returned empty summary for ${sha256}`)
        return null
      }

      this.repo.updateMediaAnalysis(sha256, {
        visionSummary,
        visionStatus: 'done',
      })
      return visionSummary
    } finally {
      cleanup()
    }
  }

  private createFallbackFrame(data: Buffer, assetMime: string | null): VisionFrameInput {
    const mime = assetMime?.trim() || 'image/webp'
    const base64 = data.toString('base64')
    return {
      mime,
      base64,
      dataUrl: `data:${mime};base64,${base64}`,
    }
  }
}

export function createVisionSummaryHandler(
  analyzer: VisionAnalyzer,
): JobHandler<{ sha256: string }> {
  return async (payload) => {
    if (!payload?.sha256) {
      throw new PermanentJobError('vision_summary job missing sha256')
    }
    await analyzer.analyzeAsset(payload.sha256)
  }
}
