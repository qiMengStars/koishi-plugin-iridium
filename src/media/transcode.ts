import type { MediaConfig } from '../types'
import { getDynamicRequire } from '../utils/runtime'

export class AsyncSemaphore {
  private available: number
  private readonly waiters: Array<() => void> = []

  constructor(permits = 1) {
    if (!Number.isInteger(permits) || permits < 1) {
      throw new RangeError(`Semaphore permits must be a positive integer, got ${permits}`)
    }
    this.available = permits
  }

  private acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve)
    })
  }

  private release(): void {
    const next = this.waiters.shift()
    if (next) {
      next()
    } else {
      this.available += 1
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await fn()
    } finally {
      this.release()
    }
  }
}

export interface SharpMetadataLike {
  width?: number
  height?: number
  pages?: number
  format?: string
}

export interface SharpResizeOptions {
  width?: number
  height?: number
  fit?: 'inside' | 'cover' | 'contain' | 'fill' | 'outside'
  withoutEnlargement?: boolean
}

export interface SharpOutputInfo {
  width?: number
  height?: number
  format?: string
  size?: number
}

export interface SharpInstanceLike {
  metadata(): Promise<SharpMetadataLike>
  resize(options: SharpResizeOptions): SharpInstanceLike
  webp(options?: { quality?: number }): SharpInstanceLike
  jpeg(options?: { quality?: number }): SharpInstanceLike
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: SharpOutputInfo }>
}

export interface SharpOptionsLike {
  page?: number
  pages?: number
  animated?: boolean
}

export interface SharpLike {
  (input: Buffer, options?: SharpOptionsLike): SharpInstanceLike
  concurrency?(value?: number): number
  cache?(value?: boolean | object): unknown
}

let cachedSharp: SharpLike | null | undefined

export function loadSharp(): SharpLike | null {
  if (cachedSharp !== undefined) {
    return cachedSharp
  }

  try {
    const req = getDynamicRequire()
    const mod = req('sharp') as { default?: SharpLike } | SharpLike
    const candidate = (typeof mod === 'function' ? mod : mod?.default) as SharpLike | undefined
    if (typeof candidate !== 'function') {
      cachedSharp = null
      return null
    }
    candidate.concurrency?.(1)
    candidate.cache?.(false)
    cachedSharp = candidate
    return cachedSharp
  } catch {
    cachedSharp = null
    return null
  }
}

export interface DetectedMediaFormat {
  ext: string
  mime: string
  isSilk: boolean
  isAnimatedCandidate: boolean
}

const MIME_TO_FORMAT: Record<string, DetectedMediaFormat> = {
  'image/png': { ext: 'png', mime: 'image/png', isSilk: false, isAnimatedCandidate: false },
  'image/jpeg': { ext: 'jpg', mime: 'image/jpeg', isSilk: false, isAnimatedCandidate: false },
  'image/jpg': { ext: 'jpg', mime: 'image/jpeg', isSilk: false, isAnimatedCandidate: false },
  'image/gif': { ext: 'gif', mime: 'image/gif', isSilk: false, isAnimatedCandidate: true },
  'image/webp': { ext: 'webp', mime: 'image/webp', isSilk: false, isAnimatedCandidate: false },
  'audio/silk': { ext: 'silk', mime: 'audio/silk', isSilk: true, isAnimatedCandidate: false },
  'audio/amr': { ext: 'amr', mime: 'audio/amr', isSilk: false, isAnimatedCandidate: false },
  'audio/mpeg': { ext: 'mp3', mime: 'audio/mpeg', isSilk: false, isAnimatedCandidate: false },
  'audio/mp3': { ext: 'mp3', mime: 'audio/mpeg', isSilk: false, isAnimatedCandidate: false },
  'audio/ogg': { ext: 'ogg', mime: 'audio/ogg', isSilk: false, isAnimatedCandidate: false },
  'audio/wav': { ext: 'wav', mime: 'audio/wav', isSilk: false, isAnimatedCandidate: false },
  'audio/x-wav': { ext: 'wav', mime: 'audio/wav', isSilk: false, isAnimatedCandidate: false },
  'audio/wave': { ext: 'wav', mime: 'audio/wav', isSilk: false, isAnimatedCandidate: false },
  'video/mp4': { ext: 'mp4', mime: 'video/mp4', isSilk: false, isAnimatedCandidate: false },
  'application/pdf': { ext: 'pdf', mime: 'application/pdf', isSilk: false, isAnimatedCandidate: false },
  'text/plain': { ext: 'txt', mime: 'text/plain', isSilk: false, isAnimatedCandidate: false },
  'text/markdown': { ext: 'md', mime: 'text/markdown', isSilk: false, isAnimatedCandidate: false },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    ext: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    isSilk: false,
    isAnimatedCandidate: false,
  },
}

const EXT_TO_FORMAT: Record<string, DetectedMediaFormat> = {
  png: { ext: 'png', mime: 'image/png', isSilk: false, isAnimatedCandidate: false },
  jpg: { ext: 'jpg', mime: 'image/jpeg', isSilk: false, isAnimatedCandidate: false },
  jpeg: { ext: 'jpg', mime: 'image/jpeg', isSilk: false, isAnimatedCandidate: false },
  gif: { ext: 'gif', mime: 'image/gif', isSilk: false, isAnimatedCandidate: true },
  webp: { ext: 'webp', mime: 'image/webp', isSilk: false, isAnimatedCandidate: false },
  silk: { ext: 'silk', mime: 'audio/silk', isSilk: true, isAnimatedCandidate: false },
  slk: { ext: 'silk', mime: 'audio/silk', isSilk: true, isAnimatedCandidate: false },
  amr: { ext: 'amr', mime: 'audio/amr', isSilk: false, isAnimatedCandidate: false },
  mp3: { ext: 'mp3', mime: 'audio/mpeg', isSilk: false, isAnimatedCandidate: false },
  ogg: { ext: 'ogg', mime: 'audio/ogg', isSilk: false, isAnimatedCandidate: false },
  wav: { ext: 'wav', mime: 'audio/wav', isSilk: false, isAnimatedCandidate: false },
  mp4: { ext: 'mp4', mime: 'video/mp4', isSilk: false, isAnimatedCandidate: false },
  pdf: { ext: 'pdf', mime: 'application/pdf', isSilk: false, isAnimatedCandidate: false },
  txt: { ext: 'txt', mime: 'text/plain', isSilk: false, isAnimatedCandidate: false },
  md: { ext: 'md', mime: 'text/markdown', isSilk: false, isAnimatedCandidate: false },
  docx: {
    ext: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    isSilk: false,
    isAnimatedCandidate: false,
  },
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const SILK_MAGIC = '#!SILK_V3'
const SILK_QQ_MAGIC = '\x02#!SILK_V3'
const AMR_MAGIC = '#!AMR'

function extractFileExtension(fileName?: string | null): string | null {
  if (!fileName) return null
  const base = fileName.split(/[\\/]/).pop() ?? fileName
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx < 0 || dotIdx === base.length - 1) return null
  const ext = base.slice(dotIdx + 1).trim().toLowerCase()
  return /^[a-z0-9]{1,16}$/.test(ext) ? ext : null
}

export function detectMediaFormat(
  data: Buffer,
  contentType?: string | null,
  fileName?: string | null,
): DetectedMediaFormat {
  // PNG: 89 50 4e 47 0d 0a 1a 0a
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) {
    return { ext: 'png', mime: 'image/png', isSilk: false, isAnimatedCandidate: false }
  }
  // JPEG: ff d8 ff
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg', isSilk: false, isAnimatedCandidate: false }
  }
  // GIF: GIF8
  if (data.length >= 4 && data.subarray(0, 4).toString('ascii') === 'GIF8') {
    return { ext: 'gif', mime: 'image/gif', isSilk: false, isAnimatedCandidate: true }
  }
  // WebP / WAV (RIFF containers)
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF') {
    const subFormat = data.subarray(8, 12).toString('ascii')
    if (subFormat === 'WEBP') {
      return { ext: 'webp', mime: 'image/webp', isSilk: false, isAnimatedCandidate: false }
    }
    if (subFormat === 'WAVE') {
      return { ext: 'wav', mime: 'audio/wav', isSilk: false, isAnimatedCandidate: false }
    }
  }
  // QQ SILK v3: #!SILK_V3 or \x02#!SILK_V3
  if (
    (data.length >= 10 && data.subarray(0, 10).toString('binary') === SILK_QQ_MAGIC) ||
    (data.length >= 9 && data.subarray(0, 9).toString('ascii') === SILK_MAGIC)
  ) {
    return { ext: 'silk', mime: 'audio/silk', isSilk: true, isAnimatedCandidate: false }
  }
  // AMR: #!AMR
  if (data.length >= 5 && data.subarray(0, 5).toString('ascii') === AMR_MAGIC) {
    return { ext: 'amr', mime: 'audio/amr', isSilk: false, isAnimatedCandidate: false }
  }
  // MP3: ID3 tag or valid MPEG audio frame header (reject UTF-16LE BOM 0xFF 0xFE)
  if (
    (data.length >= 3 && data.subarray(0, 3).toString('ascii') === 'ID3') ||
    (data.length >= 4 &&
      data[0] === 0xff &&
      data[1] !== 0xfe &&
      (data[1] & 0xe0) === 0xe0 &&
      (data[1] & 0x18) !== 0x08 &&
      (data[1] & 0x06) !== 0x00 &&
      (data[2] & 0xf0) !== 0xf0 &&
      (data[2] & 0x0c) !== 0x0c)
  ) {
    return { ext: 'mp3', mime: 'audio/mpeg', isSilk: false, isAnimatedCandidate: false }
  }
  // OGG: OggS
  if (data.length >= 4 && data.subarray(0, 4).toString('ascii') === 'OggS') {
    return { ext: 'ogg', mime: 'audio/ogg', isSilk: false, isAnimatedCandidate: false }
  }
  // MP4: ftyp at offset 4
  if (data.length >= 8 && data.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { ext: 'mp4', mime: 'video/mp4', isSilk: false, isAnimatedCandidate: false }
  }

  // Fallback 1: Content-Type header
  const normalizedMime = contentType?.split(';')[0]?.trim().toLowerCase() || ''
  if (normalizedMime && normalizedMime !== 'application/octet-stream') {
    const mapped = MIME_TO_FORMAT[normalizedMime]
    if (mapped) return { ...mapped }
  }

  // Fallback 2: fileName extension
  const fileExt = extractFileExtension(fileName)
  if (fileExt) {
    const mapped = EXT_TO_FORMAT[fileExt]
    if (mapped) return { ...mapped }
    return {
      ext: fileExt,
      mime: normalizedMime || 'application/octet-stream',
      isSilk: false,
      isAnimatedCandidate: false,
    }
  }

  return {
    ext: 'bin',
    mime: normalizedMime || 'application/octet-stream',
    isSilk: false,
    isAnimatedCandidate: false,
  }
}

export interface ProcessedImage {
  buffer: Buffer
  ext: string
  mime: string
  width: number | null
  height: number | null
  transcoded: boolean
}

export interface ProcessImageOptions {
  sharpFn?: SharpLike | null
  semaphore?: AsyncSemaphore
  contentType?: string | null
  fileName?: string | null
}

const defaultSharpSemaphore = new AsyncSemaphore(1)
const OVERSIZED_GIF_MAX_SIDE = 512
const OVERSIZED_GIF_WEBP_QUALITY = 72
const VISION_WEBP_QUALITY = 75

export async function processImageForStorage(
  data: Buffer,
  kind: 'image' | 'sticker' | 'animated' | 'avatar',
  mediaConfig: MediaConfig,
  opts: ProcessImageOptions = {},
): Promise<ProcessedImage> {
  const sharpFn = opts.sharpFn !== undefined ? opts.sharpFn : loadSharp()
  const semaphore = opts.semaphore ?? defaultSharpSemaphore
  const detected = detectMediaFormat(data, opts.contentType, opts.fileName)

  const passThrough = (): ProcessedImage => ({
    buffer: data,
    ext: detected.ext,
    mime: detected.mime,
    width: null,
    height: null,
    transcoded: false,
  })

  if (kind === 'avatar') {
    if (!sharpFn) return passThrough()
    return semaphore.run(async () => {
      const { data: out, info } = await sharpFn(data)
        .resize({
          width: mediaConfig.avatarMaxSide,
          height: mediaConfig.avatarMaxSide,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: mediaConfig.avatarWebpQuality })
        .toBuffer({ resolveWithObject: true })
      return {
        buffer: out,
        ext: 'webp',
        mime: 'image/webp',
        width: info.width ?? null,
        height: info.height ?? null,
        transcoded: true,
      }
    })
  }

  if (kind === 'animated' || detected.ext === 'gif') {
    if (data.length <= mediaConfig.gifPassThroughMaxKB * 1024) {
      return {
        buffer: data,
        ext: detected.ext === 'bin' ? 'gif' : detected.ext,
        mime: detected.ext === 'bin' ? 'image/gif' : detected.mime,
        width: null,
        height: null,
        transcoded: false,
      }
    }
    if (!sharpFn) return passThrough()
    return semaphore.run(async () => {
      const { data: out, info } = await sharpFn(data, { page: 0 })
        .resize({
          width: OVERSIZED_GIF_MAX_SIDE,
          height: OVERSIZED_GIF_MAX_SIDE,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: OVERSIZED_GIF_WEBP_QUALITY })
        .toBuffer({ resolveWithObject: true })
      return {
        buffer: out,
        ext: 'webp',
        mime: 'image/webp',
        width: info.width ?? null,
        height: info.height ?? null,
        transcoded: true,
      }
    })
  }

  // Static image / sticker
  if (!sharpFn) return passThrough()

  const isJpgOrWebp = detected.ext === 'jpg' || detected.ext === 'webp'
  const isSmall = data.length <= mediaConfig.skipTranscodeUnderKB * 1024

  return semaphore.run(async () => {
    if (isJpgOrWebp && isSmall) {
      let width: number | null = null
      let height: number | null = null
      try {
        const meta = await sharpFn(data).metadata()
        width = meta.width ?? null
        height = meta.height ?? null
      } catch {
        // Dimensions unavailable: still allow pass-through for small jpg/webp.
      }
      const fitsMaxSide =
        (width === null || width <= mediaConfig.staticMaxSide) &&
        (height === null || height <= mediaConfig.staticMaxSide)
      if (fitsMaxSide) {
        return {
          buffer: data,
          ext: detected.ext,
          mime: detected.mime,
          width,
          height,
          transcoded: false,
        }
      }
    }

    const { data: out, info } = await sharpFn(data)
      .resize({
        width: mediaConfig.staticMaxSide,
        height: mediaConfig.staticMaxSide,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: mediaConfig.webpQuality })
      .toBuffer({ resolveWithObject: true })

    return {
      buffer: out,
      ext: 'webp',
      mime: 'image/webp',
      width: info.width ?? null,
      height: info.height ?? null,
      transcoded: true,
    }
  })
}

export interface VisionFrame {
  mime: string
  base64: string
  dataUrl: string
}

export interface PrepareVisionFramesOptions {
  sharpFn?: SharpLike | null
  semaphore?: AsyncSemaphore
  contentType?: string | null
}

function toVisionFrame(buffer: Buffer, mime: string): VisionFrame {
  const base64 = buffer.toString('base64')
  return {
    mime,
    base64,
    dataUrl: `data:${mime};base64,${base64}`,
  }
}

export async function prepareVisionFrames(
  data: Buffer,
  maxSide = 640,
  opts: PrepareVisionFramesOptions = {},
): Promise<VisionFrame[]> {
  const sharpFn = opts.sharpFn !== undefined ? opts.sharpFn : loadSharp()
  const semaphore = opts.semaphore ?? defaultSharpSemaphore

  if (!sharpFn) {
    const detected = detectMediaFormat(data, opts.contentType)
    return [toVisionFrame(data, detected.mime)]
  }

  return semaphore.run(async () => {
    const meta = await sharpFn(data).metadata()
    const pages = meta.pages ?? 1

    if (pages > 1) {
      const candidateIndices = [0, Math.floor(pages / 2), pages - 1]
      const uniqueIndices = [...new Set(candidateIndices.filter((idx) => idx >= 0 && idx < pages))]
        .sort((a, b) => a - b)
        .slice(0, 3)

      const frames: VisionFrame[] = []
      for (const idx of uniqueIndices) {
        const { data: out } = await sharpFn(data, { page: idx })
          .resize({
            width: maxSide,
            height: maxSide,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .webp({ quality: VISION_WEBP_QUALITY })
          .toBuffer({ resolveWithObject: true })
        frames.push(toVisionFrame(out, 'image/webp'))
      }
      return frames
    }

    const { data: out } = await sharpFn(data)
      .resize({
        width: maxSide,
        height: maxSide,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: VISION_WEBP_QUALITY })
      .toBuffer({ resolveWithObject: true })
    return [toVisionFrame(out, 'image/webp')]
  })
}
