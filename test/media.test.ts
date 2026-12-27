import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PermanentJobError } from '../src/jobs/queue'
import { getShardedMediaPath } from '../src/jobs/workers'
import {
  createMediaIngestHandler,
  shouldEnqueueAsr,
  shouldEnqueueVision,
  type MediaIngestConfig,
  type MediaIngestPayload,
  type MediaIngestRepository,
  type MediaIngestUpsertAssetInput,
} from '../src/media/ingest'
import {
  AsyncSemaphore,
  detectMediaFormat,
  prepareVisionFrames,
  processImageForStorage,
  type SharpLike,
  type SharpOptionsLike,
  type SharpResizeOptions,
} from '../src/media/transcode'
import { DEFAULT_CONFIG, type MediaAssetRecord, type MediaConfig, type MediaReadyEvent } from '../src/types'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iridium-media-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

function makePngBytes(extraLen = 16): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(extraLen, 0x41),
  ])
}

function makeJpgBytes(extraLen = 16): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(extraLen, 0x22)])
}

function makeGifBytes(extraLen = 16): Buffer {
  return Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(extraLen, 0x33)])
}

function makeWebpBytes(extraLen = 16): Buffer {
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.alloc(4, 0x00),
    Buffer.from('WEBP', 'ascii'),
    Buffer.alloc(extraLen, 0x44),
  ])
}

function makeWavBytes(extraLen = 16): Buffer {
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.alloc(4, 0x00),
    Buffer.from('WAVE', 'ascii'),
    Buffer.alloc(extraLen, 0x55),
  ])
}

function makeMp4Bytes(): Buffer {
  return Buffer.concat([Buffer.alloc(4, 0x00), Buffer.from('ftypisom', 'ascii')])
}

interface MockSharpCall {
  options?: SharpOptionsLike
  resize?: SharpResizeOptions
  webp?: { quality?: number }
  jpeg?: { quality?: number }
}

function createMockSharp(meta: { width?: number; height?: number; pages?: number } = {}) {
  const calls: MockSharpCall[] = []
  const sharpFn: SharpLike = (input: Buffer, options?: SharpOptionsLike) => {
    const call: MockSharpCall = { options }
    calls.push(call)
    const outBuffer = Buffer.from(
      `webp:${options?.page ?? 'single'}:${input.length}`,
      'utf8',
    )
    const instance = {
      async metadata() {
        return { width: meta.width ?? 1600, height: meta.height ?? 1200, pages: meta.pages ?? 1 }
      },
      resize(resizeOpts: SharpResizeOptions) {
        call.resize = resizeOpts
        return instance
      },
      webp(webpOpts?: { quality?: number }) {
        call.webp = webpOpts
        return instance
      },
      jpeg(jpegOpts?: { quality?: number }) {
        call.jpeg = jpegOpts
        return instance
      },
      async toBuffer(_opts: { resolveWithObject: true }) {
        return {
          data: outBuffer,
          info: {
            width: call.resize?.width ?? meta.width ?? 100,
            height: call.resize?.height ?? meta.height ?? 100,
            format: call.jpeg ? 'jpeg' : 'webp',
            size: outBuffer.length,
          },
        }
      },
    }
    return instance
  }
  return { sharpFn, calls }
}

function makeConfig(mediaDir: string, overrides?: Partial<MediaIngestConfig>): MediaIngestConfig {
  return {
    mediaDir,
    media: { ...DEFAULT_CONFIG.media, ...(overrides?.media ?? {}) },
    vision: {
      enabled: false,
      triggerMode: 'all',
      ...(overrides?.vision ?? {}),
    },
    asr: {
      enabled: false,
      ...(overrides?.asr ?? {}),
    },
    analyzeBotMedia: overrides?.analyzeBotMedia ?? false,
  }
}

function createMemoryRepo() {
  const assets = new Map<string, MediaAssetRecord>()
  const links: Array<{ mediaRefId: number; sha256: string; clearSourceUrl?: boolean }> = []
  const failed: number[] = []
  const upserts: MediaIngestUpsertAssetInput[] = []

  const repo: MediaIngestRepository = {
    getMediaAsset(sha256) {
      return assets.get(sha256) ?? null
    },
    upsertMediaAsset(input) {
      upserts.push(input)
      const prev = assets.get(input.sha256)
      const ts = input.now ?? Date.now()
      const record: MediaAssetRecord = {
        sha256: input.sha256,
        category: input.category,
        kind: input.kind,
        mime: input.mime,
        local_path: input.localPath,
        file_status: input.fileStatus,
        size_bytes: input.sizeBytes,
        width: input.width !== undefined ? input.width : (prev?.width ?? null),
        height: input.height !== undefined ? input.height : (prev?.height ?? null),
        duration_ms: prev?.duration_ms ?? null,
        vision_summary: prev?.vision_summary ?? null,
        vision_status: prev?.vision_status ?? 'none',
        transcript_text: prev?.transcript_text ?? null,
        asr_status: prev?.asr_status ?? 'none',
        ocr_text: prev?.ocr_text ?? null,
        ocr_status: prev?.ocr_status ?? 'none',
        created_at: prev?.created_at ?? ts,
        last_used_at: ts,
      }
      assets.set(input.sha256, record)
    },
    linkMessageMedia(mediaRefId, sha256, clearSourceUrl) {
      links.push({ mediaRefId, sha256, clearSourceUrl })
    },
    markMessageMediaFailed(mediaRefId) {
      failed.push(mediaRefId)
    },
  }

  return { repo, assets, links, failed, upserts }
}

function makeDummyJob() {
  return {
    id: 1,
    priority: 1,
    type: 'media_ingest' as const,
    payload_json: '{}',
    status: 'running' as const,
    attempts: 1,
    run_after: 0,
    last_error: null,
  }
}

describe('detectMediaFormat', () => {
  it('detects image, audio, and video formats from magic bytes', () => {
    expect(detectMediaFormat(makePngBytes())).toEqual({
      ext: 'png',
      mime: 'image/png',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(makeJpgBytes())).toEqual({
      ext: 'jpg',
      mime: 'image/jpeg',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(makeGifBytes())).toEqual({
      ext: 'gif',
      mime: 'image/gif',
      isSilk: false,
      isAnimatedCandidate: true,
    })
    expect(detectMediaFormat(makeWebpBytes())).toEqual({
      ext: 'webp',
      mime: 'image/webp',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(Buffer.from('#!SILK_V3\x00\x01', 'binary'))).toEqual({
      ext: 'silk',
      mime: 'audio/silk',
      isSilk: true,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(Buffer.from('\x02#!SILK_V3\x00\x01', 'binary'))).toEqual({
      ext: 'silk',
      mime: 'audio/silk',
      isSilk: true,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(Buffer.from('#!AMR\n\x00\x01', 'binary'))).toEqual({
      ext: 'amr',
      mime: 'audio/amr',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(Buffer.from('ID3\x03\x00\x00', 'binary'))).toEqual({
      ext: 'mp3',
      mime: 'audio/mpeg',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toEqual({
      ext: 'mp3',
      mime: 'audio/mpeg',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(Buffer.from('OggS\x00\x02', 'binary'))).toEqual({
      ext: 'ogg',
      mime: 'audio/ogg',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(makeWavBytes())).toEqual({
      ext: 'wav',
      mime: 'audio/wav',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(makeMp4Bytes())).toEqual({
      ext: 'mp4',
      mime: 'video/mp4',
      isSilk: false,
      isAnimatedCandidate: false,
    })
  })

  it('falls back to content-type and filename extension', () => {
    const unknown = Buffer.from('hello world', 'utf8')
    expect(detectMediaFormat(unknown, 'application/pdf; charset=binary')).toEqual({
      ext: 'pdf',
      mime: 'application/pdf',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(unknown, 'application/octet-stream', 'notes/report.md')).toEqual({
      ext: 'md',
      mime: 'text/markdown',
      isSilk: false,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(unknown, null, 'voice.slk')).toEqual({
      ext: 'silk',
      mime: 'audio/silk',
      isSilk: true,
      isAnimatedCandidate: false,
    })
    expect(detectMediaFormat(unknown, null, 'archive.zip')).toEqual({
      ext: 'zip',
      mime: 'application/octet-stream',
      isSilk: false,
      isAnimatedCandidate: false,
    })
  })
})

describe('AsyncSemaphore', () => {
  it('strictly serializes concurrent work when permits=1', async () => {
    const sem = new AsyncSemaphore(1)
    let active = 0
    let maxActive = 0
    const order: number[] = []

    const tasks = [1, 2, 3, 4].map((id) =>
      sem.run(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        order.push(id)
        await new Promise((r) => setTimeout(r, 10))
        active -= 1
        return id * 10
      }),
    )

    const results = await Promise.all(tasks)
    expect(results).toEqual([10, 20, 30, 40])
    expect(maxActive).toBe(1)
    expect(order).toEqual([1, 2, 3, 4])
  })
})

describe('processImageForStorage', () => {
  const mediaCfg: MediaConfig = {
    ...DEFAULT_CONFIG.media,
    staticMaxSide: 1024,
    webpQuality: 72,
    skipTranscodeUnderKB: 80,
    gifPassThroughMaxKB: 2,
    avatarMaxSide: 256,
    avatarWebpQuality: 80,
  }

  it('resizes avatars to WebP with configured max side and quality', async () => {
    const { sharpFn, calls } = createMockSharp({ width: 640, height: 640 })
    const res = await processImageForStorage(makePngBytes(), 'avatar', mediaCfg, { sharpFn })
    expect(res.transcoded).toBe(true)
    expect(res.ext).toBe('webp')
    expect(res.mime).toBe('image/webp')
    expect(calls[0].resize).toEqual({
      width: 256,
      height: 256,
      fit: 'inside',
      withoutEnlargement: true,
    })
    expect(calls[0].webp).toEqual({ quality: 80 })
  })

  it('passes through small GIFs and extracts frame 0 WebP for oversized GIFs', async () => {
    const { sharpFn, calls } = createMockSharp()
    const smallGif = makeGifBytes(128)
    const smallRes = await processImageForStorage(smallGif, 'animated', mediaCfg, { sharpFn })
    expect(smallRes.transcoded).toBe(false)
    expect(smallRes.ext).toBe('gif')
    expect(smallRes.buffer).toBe(smallGif)
    expect(calls).toHaveLength(0)

    const largeGif = makeGifBytes(4096)
    const largeRes = await processImageForStorage(largeGif, 'animated', mediaCfg, { sharpFn })
    expect(largeRes.transcoded).toBe(true)
    expect(largeRes.ext).toBe('webp')
    expect(largeRes.mime).toBe('image/webp')
    expect(calls[0].options).toEqual({ page: 0 })
    expect(calls[0].resize).toEqual({
      width: 512,
      height: 512,
      fit: 'inside',
      withoutEnlargement: true,
    })
    expect(calls[0].webp).toEqual({ quality: 72 })
  })

  it('skips transcode for small JPG/WebP within max side and transcodes PNG or oversized JPG', async () => {
    const smallSharp = createMockSharp({ width: 800, height: 600 })
    const smallJpg = makeJpgBytes(1024)
    const skipRes = await processImageForStorage(smallJpg, 'image', mediaCfg, {
      sharpFn: smallSharp.sharpFn,
    })
    expect(skipRes.transcoded).toBe(false)
    expect(skipRes.ext).toBe('jpg')
    expect(skipRes.width).toBe(800)
    expect(skipRes.height).toBe(600)
    expect(smallSharp.calls[0].webp).toBeUndefined()

    const bigDimSharp = createMockSharp({ width: 2048, height: 1536 })
    const bigDimRes = await processImageForStorage(smallJpg, 'image', mediaCfg, {
      sharpFn: bigDimSharp.sharpFn,
    })
    expect(bigDimRes.transcoded).toBe(true)
    expect(bigDimRes.ext).toBe('webp')

    const pngSharp = createMockSharp({ width: 400, height: 400 })
    const pngRes = await processImageForStorage(makePngBytes(512), 'sticker', mediaCfg, {
      sharpFn: pngSharp.sharpFn,
    })
    expect(pngRes.transcoded).toBe(true)
    expect(pngRes.ext).toBe('webp')
    expect(pngSharp.calls[0].webp).toEqual({ quality: 72 })

    const largeJpgSharp = createMockSharp({ width: 800, height: 600 })
    const largeJpgRes = await processImageForStorage(makeJpgBytes(90 * 1024), 'image', mediaCfg, {
      sharpFn: largeJpgSharp.sharpFn,
    })
    expect(largeJpgRes.transcoded).toBe(true)
    expect(largeJpgRes.ext).toBe('webp')
  })

  it('passes through gracefully when sharpFn is null', async () => {
    const png = makePngBytes()
    const res = await processImageForStorage(png, 'image', mediaCfg, { sharpFn: null })
    expect(res).toEqual({
      buffer: png,
      ext: 'png',
      mime: 'image/png',
      width: null,
      height: null,
      transcoded: false,
    })
  })
})

describe('prepareVisionFrames', () => {
  it('extracts up to 3 deduplicated keyframes for multi-page GIFs', async () => {
    const { sharpFn, calls } = createMockSharp({ pages: 10 })
    const frames = await prepareVisionFrames(makeGifBytes(), 640, { sharpFn })
    expect(frames).toHaveLength(3)
    expect(calls.slice(1).map((c) => c.options?.page)).toEqual([0, 5, 9])
    for (const frame of frames) {
      expect(frame.mime).toBe('image/webp')
      expect(frame.dataUrl.startsWith('data:image/webp;base64,')).toBe(true)
    }

    const twoPage = createMockSharp({ pages: 2 })
    const twoFrames = await prepareVisionFrames(makeGifBytes(), 640, { sharpFn: twoPage.sharpFn })
    expect(twoFrames).toHaveLength(2)
    expect(twoPage.calls.slice(1).map((c) => c.options?.page)).toEqual([0, 1])
  })

  it('resizes static images to a single frame and falls back when sharp is absent', async () => {
    const { sharpFn, calls } = createMockSharp({ pages: 1, width: 1920, height: 1080 })
    const frames = await prepareVisionFrames(makePngBytes(), 640, { sharpFn })
    expect(frames).toHaveLength(1)
    expect(calls[1].resize).toEqual({
      width: 640,
      height: 640,
      fit: 'inside',
      withoutEnlargement: true,
    })

    const raw = makePngBytes()
    const fallback = await prepareVisionFrames(raw, 640, { sharpFn: null })
    expect(fallback).toHaveLength(1)
    expect(fallback[0].mime).toBe('image/png')
    expect(fallback[0].base64).toBe(raw.toString('base64'))
  })
})

describe('shouldEnqueueVision / shouldEnqueueAsr', () => {
  it('respects triggerMode, enabled flag, and analyzeBotMedia', () => {
    expect(
      shouldEnqueueVision('image', false, {
        vision: { enabled: false, triggerMode: 'all' },
        analyzeBotMedia: false,
      }),
    ).toBe(false)
    expect(
      shouldEnqueueVision('image', true, {
        vision: { enabled: true, triggerMode: 'all' },
        analyzeBotMedia: false,
      }),
    ).toBe(false)
    expect(
      shouldEnqueueVision('image', true, {
        vision: { enabled: true, triggerMode: 'all' },
        analyzeBotMedia: true,
      }),
    ).toBe(true)
    expect(
      shouldEnqueueVision('sticker', false, {
        vision: { enabled: true, triggerMode: 'non_sticker' },
        analyzeBotMedia: false,
      }),
    ).toBe(false)
    expect(
      shouldEnqueueVision('animated', false, {
        vision: { enabled: true, triggerMode: 'non_sticker' },
        analyzeBotMedia: false,
      }),
    ).toBe(false)
    expect(
      shouldEnqueueVision('image', false, {
        vision: { enabled: true, triggerMode: 'non_sticker' },
        analyzeBotMedia: false,
      }),
    ).toBe(true)
    expect(
      shouldEnqueueVision('image', false, {
        vision: { enabled: true, triggerMode: 'on_demand' },
        analyzeBotMedia: false,
      }),
    ).toBe(false)

    expect(shouldEnqueueAsr('audio', false, { asr: { enabled: true }, analyzeBotMedia: false })).toBe(true)
    expect(shouldEnqueueAsr('audio', true, { asr: { enabled: true }, analyzeBotMedia: false })).toBe(false)
    expect(shouldEnqueueAsr('audio', true, { asr: { enabled: true }, analyzeBotMedia: true })).toBe(true)
    expect(shouldEnqueueAsr('image', false, { asr: { enabled: true }, analyzeBotMedia: false })).toBe(false)
  })
})

describe('createMediaIngestHandler', () => {
  it('stores new image to sharded path, emits media-ready, clears sourceUrl, and enqueues vision', async () => {
    const mediaDir = await makeTempDir()
    const { repo, assets, links } = createMemoryRepo()
    const { sharpFn } = createMockSharp({ width: 1200, height: 900 })
    const rawPng = makePngBytes(200)
    const expectedSha = crypto.createHash('sha256').update(rawPng).digest('hex')
    const events: MediaReadyEvent[] = []
    const enqueued: Array<{ type: string; payload: { sha256: string }; priority?: number }> = []

    const handler = createMediaIngestHandler({
      config: makeConfig(mediaDir, { vision: { enabled: true, triggerMode: 'all' } }),
      repo,
      sharpFn,
      fetchFn: vi.fn(async () => new Response(new Uint8Array(rawPng), { status: 200, headers: { 'content-type': 'image/png' } })),
      emitMediaReady: (e) => events.push(e),
      enqueueJob: (type, payload, opts) => enqueued.push({ type, payload, priority: opts?.priority }),
      now: () => 1_700_000_000_000,
    })

    const payload: MediaIngestPayload = {
      mediaRefId: 42,
      guildId: 'g1',
      kind: 'image',
      sourceUrl: 'https://example.com/a.png',
      isBot: false,
      selfId: 'bot1',
      timestamp: 1_700_000_000_000,
    }
    await handler(payload, makeDummyJob())

    const asset = assets.get(expectedSha)!
    expect(asset).toBeDefined()
    expect(asset.file_status).toBe('stored')
    expect(asset.mime).toBe('image/webp')
    const expectedFullPath = getShardedMediaPath(mediaDir, expectedSha, 'webp')
    expect(asset.local_path).toBe(`${expectedSha.slice(0, 2)}/${expectedSha.slice(2, 4)}/${expectedSha}.webp`)
    const diskBytes = await fs.readFile(expectedFullPath)
    expect(diskBytes.length).toBe(asset.size_bytes)
    expect(links).toEqual([{ mediaRefId: 42, sha256: expectedSha, clearSourceUrl: true }])
    expect(events).toEqual([
      { sha256: expectedSha, kind: 'image', category: 'chat', fileStatus: 'stored' },
    ])
    expect(enqueued).toEqual([
      { type: 'vision_summary', payload: { sha256: expectedSha }, priority: 2 },
    ])
  })

  it('performs instant SHA-256 dedup hit without rewriting or transcoding', async () => {
    const mediaDir = await makeTempDir()
    const { repo, assets, links, upserts } = createMemoryRepo()
    const rawPng = makePngBytes(128)
    const sha = crypto.createHash('sha256').update(rawPng).digest('hex')
    const existingPath = getShardedMediaPath(mediaDir, sha, 'webp')

    assets.set(sha, {
      sha256: sha,
      category: 'chat',
      kind: 'image',
      mime: 'image/webp',
      local_path: existingPath,
      file_status: 'stored',
      size_bytes: 55,
      width: 300,
      height: 200,
      duration_ms: null,
      vision_summary: null,
      vision_status: 'none',
      transcript_text: null,
      asr_status: 'none',
      ocr_text: null,
      ocr_status: 'none',
      created_at: 1000,
      last_used_at: 1000,
    })

    const { sharpFn, calls } = createMockSharp()
    const enqueued: string[] = []
    const handler = createMediaIngestHandler({
      config: makeConfig(mediaDir, { vision: { enabled: true, triggerMode: 'all' } }),
      repo,
      sharpFn,
      fetchFn: vi.fn(async () => new Response(new Uint8Array(rawPng), { status: 200 })),
      enqueueJob: (type) => enqueued.push(type),
      now: () => 5000,
    })

    await handler(
      {
        mediaRefId: 9,
        guildId: 'g1',
        kind: 'image',
        sourceUrl: 'https://example.com/dup.png',
        isBot: false,
        selfId: 'bot1',
        timestamp: 4000,
      },
      makeDummyJob(),
    )

    expect(calls).toHaveLength(0)
    await expect(fs.access(existingPath)).rejects.toThrow()
    expect(upserts[0].now).toBe(5000)
    expect(links).toEqual([{ mediaRefId: 9, sha256: sha, clearSourceUrl: true }])
    expect(enqueued).toEqual(['vision_summary'])
  })

  it('suppresses vision/ASR enqueue for bot media when analyzeBotMedia is false', async () => {
    const mediaDir = await makeTempDir()
    const { repo } = createMemoryRepo()
    const enqueued: string[] = []
    const handler = createMediaIngestHandler({
      config: makeConfig(mediaDir, {
        vision: { enabled: true, triggerMode: 'all' },
        asr: { enabled: true },
        analyzeBotMedia: false,
      }),
      repo,
      sharpFn: null,
      fetchFn: vi.fn(async () => new Response(new Uint8Array(makePngBytes()), { status: 200 })),
      enqueueJob: (type) => enqueued.push(type),
    })

    await handler(
      {
        mediaRefId: 1,
        guildId: 'g1',
        kind: 'image',
        sourceUrl: 'https://example.com/bot.png',
        isBot: true,
        selfId: 'bot1',
        timestamp: Date.now(),
      },
      makeDummyJob(),
    )
    expect(enqueued).toHaveLength(0)
  })

  it('marks link failed and throws PermanentJobError on HTTP 403/404', async () => {
    const mediaDir = await makeTempDir()
    const { repo, failed } = createMemoryRepo()
    const handler403 = createMediaIngestHandler({
      config: makeConfig(mediaDir),
      repo,
      fetchFn: vi.fn(async () => new Response('forbidden', { status: 403 })),
    })
    const handler404 = createMediaIngestHandler({
      config: makeConfig(mediaDir),
      repo,
      fetchFn: vi.fn(async () => new Response('not found', { status: 404 })),
    })

    await expect(
      handler403(
        {
          mediaRefId: 77,
          guildId: 'g1',
          kind: 'image',
          sourceUrl: 'https://example.com/expired.png',
          isBot: false,
          selfId: 'bot1',
          timestamp: Date.now(),
        },
        makeDummyJob(),
      ),
    ).rejects.toBeInstanceOf(PermanentJobError)

    await expect(
      handler404(
        {
          mediaRefId: 78,
          guildId: 'g1',
          kind: 'image',
          sourceUrl: 'https://example.com/missing.png',
          isBot: false,
          selfId: 'bot1',
          timestamp: Date.now(),
        },
        makeDummyJob(),
      ),
    ).rejects.toBeInstanceOf(PermanentJobError)

    expect(failed).toEqual([77, 78])
  })

  it('enforces video, file extension whitelist, and voice size policy gates', async () => {
    const mediaDir = await makeTempDir()
    const { repo } = createMemoryRepo()
    const fetchFn = vi.fn(async () => new Response('ok', { status: 200 }))

    const handler = createMediaIngestHandler({
      config: makeConfig(mediaDir, {
        media: {
          ...DEFAULT_CONFIG.media,
          downloadVideo: false,
          downloadFiles: true,
          fileExtWhitelist: ['pdf', 'md'],
          downloadVoice: true,
          maxVoiceMB: 1,
        },
      }),
      repo,
      fetchFn,
    })

    await handler(
      {
        mediaRefId: 1,
        guildId: 'g1',
        kind: 'video',
        sourceUrl: 'https://example.com/a.mp4',
        isBot: false,
        selfId: 'b',
        timestamp: Date.now(),
      },
      makeDummyJob(),
    )
    await handler(
      {
        mediaRefId: 2,
        guildId: 'g1',
        kind: 'file',
        fileName: 'malware.exe',
        sourceUrl: 'https://example.com/m.exe',
        isBot: false,
        selfId: 'b',
        timestamp: Date.now(),
      },
      makeDummyJob(),
    )
    await handler(
      {
        mediaRefId: 3,
        guildId: 'g1',
        kind: 'audio',
        sizeBytes: 2 * 1024 * 1024,
        sourceUrl: 'https://example.com/big.silk',
        isBot: false,
        selfId: 'b',
        timestamp: Date.now(),
      },
      makeDummyJob(),
    )

    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('aborts oversized download streams and marks link failed', async () => {
    const mediaDir = await makeTempDir()
    const { repo, failed } = createMemoryRepo()
    const cancelSpy = vi.fn(async () => undefined)

    const handler = createMediaIngestHandler({
      config: makeConfig(mediaDir, {
        media: {
          ...DEFAULT_CONFIG.media,
          maxDownloadBytes: 100,
        },
      }),
      repo,
      fetchFn: vi.fn(async () => {
        let emitted = 0
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emitted += 1
            controller.enqueue(new Uint8Array(60))
            if (emitted >= 5) controller.close()
          },
          cancel: cancelSpy,
        })
        return new Response(stream, { status: 200 })
      }),
    })

    await expect(
      handler(
        {
          mediaRefId: 88,
          guildId: 'g1',
          kind: 'image',
          sourceUrl: 'https://example.com/huge.png',
          isBot: false,
          selfId: 'b',
          timestamp: Date.now(),
        },
        makeDummyJob(),
      ),
    ).rejects.toBeInstanceOf(PermanentJobError)

    expect(cancelSpy).toHaveBeenCalled()
    expect(failed).toEqual([88])
  })
})
