import fs from 'node:fs'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runMigrations } from '../src/db/migrations'
import { IridiumRepository } from '../src/db/repository'
import { SqliteDatabase } from '../src/db/sqlite'
import { PermanentJobError } from '../src/jobs/queue'
import {
  AsrTranscriber,
  createAsrTranscribeHandler,
  decodeAudioForAsr,
  isSilkBuffer,
  pcm16ToWav,
} from '../src/media/asr'
import { RpmLimiter } from '../src/media/rate-limit'
import {
  createVisionSummaryHandler,
  stripThinkingBlocks,
  VisionAnalyzer,
} from '../src/media/vision'
import type { AsrConfig, JobRecord, MediaAssetRecord, VisionConfig } from '../src/types'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iridium-ai-media-test-'))
  tempDirs.push(dir)
  return dir
}

function createMemoryDb(): { db: SqliteDatabase; repo: IridiumRepository } {
  const db = new SqliteDatabase(':memory:')
  runMigrations(db)
  return { db, repo: new IridiumRepository(db) }
}

function makeVisionConfig(overrides?: Partial<VisionConfig>): VisionConfig {
  return {
    enabled: true,
    baseUrl: 'https://api.example.com/v1/',
    apiKey: 'vision-secret',
    model: 'cn:glm-5.3-flash',
    triggerMode: 'all',
    rpmLimit: 20,
    maxImageSide: 640,
    timeoutMs: 10_000,
    prompt: 'Describe this image.',
    ...overrides,
  }
}

function makeAsrConfig(overrides?: Partial<AsrConfig>): AsrConfig {
  return {
    enabled: true,
    baseUrl: 'https://asr.example.com/v1/',
    apiKey: 'asr-secret',
    model: 'FunAudioLLM/SenseVoiceSmall',
    rpmLimit: 20,
    timeoutMs: 10_000,
    ...overrides,
  }
}

function makeAsset(overrides?: Partial<MediaAssetRecord>): MediaAssetRecord {
  return {
    sha256: 'abc123',
    category: 'chat',
    kind: 'image',
    mime: 'image/webp',
    local_path: 'ab/c1/abc123.webp',
    file_status: 'stored',
    size_bytes: 128,
    width: 100,
    height: 100,
    duration_ms: null,
    vision_summary: null,
    vision_status: 'none',
    transcript_text: null,
    asr_status: 'none',
    ocr_text: null,
    ocr_status: 'none',
    created_at: 1000,
    last_used_at: 1000,
    ...overrides,
  }
}

function makeDummyJob(type: JobRecord['type'], payload: unknown): JobRecord {
  return {
    id: 1,
    priority: 0,
    type,
    payload_json: JSON.stringify(payload),
    status: 'running',
    attempts: 1,
    run_after: 0,
    last_error: null,
  }
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('RpmLimiter', () => {
  it('allows immediate burst up to rpmLimit and delays subsequent callers across 60s window', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))

    const limiter = new RpmLimiter(2)
    const resolvedAt: number[] = []
    const t0 = Date.now()

    const tasks = Array.from({ length: 5 }, () =>
      limiter.acquire().then(() => {
        resolvedAt.push(Date.now() - t0)
      }),
    )

    await Promise.resolve()
    expect(resolvedAt).toEqual([0, 0])

    await vi.advanceTimersByTimeAsync(59_999)
    expect(resolvedAt).toEqual([0, 0])

    await vi.advanceTimersByTimeAsync(1)
    expect(resolvedAt).toEqual([0, 0, 60_000, 60_000])

    await vi.advanceTimersByTimeAsync(59_999)
    expect(resolvedAt).toEqual([0, 0, 60_000, 60_000])

    await vi.advanceTimersByTimeAsync(1)
    await Promise.all(tasks)
    expect(resolvedAt).toEqual([0, 0, 60_000, 60_000, 120_000])
  })

  it('rejects pending waiters with AbortError and clears timers on dispose()', async () => {
    vi.useFakeTimers()
    const limiter = new RpmLimiter(1)
    await limiter.acquire()

    const waiter = limiter.acquire()
    expect(vi.getTimerCount()).toBe(1)

    limiter.dispose()
    expect(vi.getTimerCount()).toBe(0)

    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('cancels an individual waiter cleanly via AbortSignal', async () => {
    vi.useFakeTimers()
    const limiter = new RpmLimiter(1)
    await limiter.acquire()

    const ac = new AbortController()
    const cancelled = limiter.acquire(ac.signal)
    const survivor = limiter.acquire()

    ac.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })

    await vi.advanceTimersByTimeAsync(60_000)
    await expect(survivor).resolves.toBeUndefined()
  })

  it('is an immediate no-op when rpmLimit <= 0', async () => {
    vi.useFakeTimers()
    const zeroLimiter = new RpmLimiter(0)
    const negLimiter = new RpmLimiter(-5)

    await expect(zeroLimiter.acquire()).resolves.toBeUndefined()
    await expect(zeroLimiter.acquire()).resolves.toBeUndefined()
    await expect(negLimiter.acquire()).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('VisionAnalyzer', () => {
  it('strips <think>...</think> blocks case-insensitively and across newlines', () => {
    const raw = '  <THINK>\nfirst step\nsecond step\n</think>  一只橘猫趴在键盘上 <think>extra</THINK>  '
    expect(stripThinkingBlocks(raw)).toBe('一只橘猫趴在键盘上')
  })

  it('sends OpenAI-compatible chat/completions payload, strips thinking blocks, and deduplicates in-flight calls', async () => {
    const dir = makeTempDir()
    const relPath = 'ab/c1/abc123.webp'
    fs.mkdirSync(path.join(dir, 'ab', 'c1'), { recursive: true })
    fs.writeFileSync(path.join(dir, relPath), Buffer.from('fake-webp-bytes'))

    const patches: Array<{ sha256: string; patch: Record<string, unknown> }> = []
    const asset = makeAsset({ local_path: relPath })
    const repo = {
      getMediaAsset: () => asset,
      updateMediaAnalysis: (sha256: string, patch: { visionSummary?: string | null; visionStatus?: MediaAssetRecord['vision_status'] }) => {
        patches.push({ sha256, patch })
        if (patch.visionSummary !== undefined) asset.vision_summary = patch.visionSummary
        if (patch.visionStatus !== undefined) asset.vision_status = patch.visionStatus
      },
    }

    const captured: { url: string; init?: RequestInit } = { url: '' }
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.url = String(input)
      captured.init = init
      await new Promise((r) => setTimeout(r, 15))
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '<think>analyzing pixels</think>\n蓝天白云下的雪山',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof globalThis.fetch

    const analyzer = new VisionAnalyzer({
      config: makeVisionConfig(),
      repo,
      mediaDir: dir,
      fetchFn,
    })

    const [r1, r2] = await Promise.all([
      analyzer.analyzeAsset('abc123'),
      analyzer.analyzeAsset('abc123'),
    ])

    expect(r1).toBe('蓝天白云下的雪山')
    expect(r2).toBe('蓝天白云下的雪山')
    expect(fetchFn).toHaveBeenCalledTimes(1)

    expect(captured.url).toBe('https://api.example.com/v1/chat/completions')
    const headers = captured.init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer vision-secret')
    expect(headers['Content-Type']).toBe('application/json')

    const body = JSON.parse(String(captured.init?.body))
    expect(body.model).toBe('cn:glm-5.3-flash')
    expect(body.max_tokens).toBe(200)
    expect(body.temperature).toBe(0.2)
    expect(body.messages[0].role).toBe('user')
    expect(body.messages[0].content[0]).toEqual({ type: 'text', text: 'Describe this image.' })
    expect(body.messages[0].content[1]).toEqual({
      type: 'image_url',
      image_url: {
        url: `data:image/webp;base64,${Buffer.from('fake-webp-bytes').toString('base64')}`,
      },
    })

    expect(patches[0]).toEqual({ sha256: 'abc123', patch: { visionStatus: 'pending' } })
    expect(patches[1]).toEqual({
      sha256: 'abc123',
      patch: { visionSummary: '蓝天白云下的雪山', visionStatus: 'done' },
    })

    // Cached hit skips fetch
    const r3 = await analyzer.analyzeAsset('abc123')
    expect(r3).toBe('蓝天白云下的雪山')
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('omits Authorization header when apiKey is blank and allows evicting status', async () => {
    const dir = makeTempDir()
    const relPath = 'ev/ic/evict1.png'
    fs.mkdirSync(path.join(dir, 'ev', 'ic'), { recursive: true })
    fs.writeFileSync(path.join(dir, relPath), Buffer.from('img-data'))

    const asset = makeAsset({
      sha256: 'evict1',
      mime: 'image/png',
      local_path: relPath,
      file_status: 'evicting',
    })
    const repo = {
      getMediaAsset: () => asset,
      updateMediaAnalysis: (_sha: string, patch: { visionSummary?: string | null; visionStatus?: MediaAssetRecord['vision_status'] }) => {
        if (patch.visionSummary !== undefined) asset.vision_summary = patch.visionSummary
        if (patch.visionStatus !== undefined) asset.vision_status = patch.visionStatus
      },
    }

    const captured: { headers: Record<string, string> } = { headers: {} }
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.headers = (init?.headers as Record<string, string>) ?? {}
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: [{ type: 'text', text: '一张测试图表' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof globalThis.fetch

    const analyzer = new VisionAnalyzer({
      config: makeVisionConfig({ apiKey: '   ' }),
      repo,
      mediaDir: dir,
      fetchFn,
    })

    const handler = createVisionSummaryHandler(analyzer)
    await handler({ sha256: 'evict1' }, makeDummyJob('vision_summary', { sha256: 'evict1' }))

    expect(captured.headers.Authorization).toBeUndefined()
    expect(asset.vision_status).toBe('done')
    expect(asset.vision_summary).toBe('一张测试图表')
  })

  it('treats HTTP 401 as PermanentJobError (marking failed) and HTTP 429 as transient', async () => {
    const dir = makeTempDir()
    const relPath = 'er/r1/err1.webp'
    fs.mkdirSync(path.join(dir, 'er', 'r1'), { recursive: true })
    fs.writeFileSync(path.join(dir, relPath), Buffer.from('img'))

    const asset401 = makeAsset({ sha256: 'e401', local_path: relPath })
    const analyzer401 = new VisionAnalyzer({
      config: makeVisionConfig(),
      repo: {
        getMediaAsset: () => asset401,
        updateMediaAnalysis: (_sha, patch) => {
          if (patch.visionStatus) asset401.vision_status = patch.visionStatus
        },
      },
      mediaDir: dir,
      fetchFn: vi.fn(async () => new Response('unauthorized', { status: 401 })) as unknown as typeof globalThis.fetch,
    })

    await expect(analyzer401.analyzeAsset('e401')).rejects.toThrow(PermanentJobError)
    expect(asset401.vision_status).toBe('failed')

    const asset429 = makeAsset({ sha256: 'e429', local_path: relPath })
    const analyzer429 = new VisionAnalyzer({
      config: makeVisionConfig(),
      repo: {
        getMediaAsset: () => asset429,
        updateMediaAnalysis: (_sha, patch) => {
          if (patch.visionStatus) asset429.vision_status = patch.visionStatus
        },
      },
      mediaDir: dir,
      fetchFn: vi.fn(async () => new Response('rate limited', { status: 429 })) as unknown as typeof globalThis.fetch,
    })

    let caught: unknown
    try {
      await analyzer429.analyzeAsset('e429')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(PermanentJobError)
    expect(asset429.vision_status).toBe('pending')
  })
})

describe('SILK & WAV helpers', () => {
  it('detects SILK headers with and without leading STX byte', () => {
    expect(isSilkBuffer(Buffer.from('#!SILK_V3payload'))).toBe(true)
    expect(isSilkBuffer(Buffer.from('\x02#!SILK_V3payload'))).toBe(true)
    expect(isSilkBuffer(Buffer.from('ID3\x04\x00\x00'))).toBe(false)
    expect(isSilkBuffer(Buffer.alloc(0))).toBe(false)
  })

  it('builds a valid 44-byte RIFF/WAVE PCM16 header', () => {
    const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06])
    const wav = pcm16ToWav(pcm, 24000, 1)

    expect(wav.length).toBe(44 + pcm.byteLength)
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(wav.readUInt32LE(4)).toBe(36 + pcm.byteLength)
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE')
    expect(wav.subarray(12, 16).toString('ascii')).toBe('fmt ')
    expect(wav.readUInt32LE(16)).toBe(16)
    expect(wav.readUInt16LE(20)).toBe(1)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt32LE(24)).toBe(24000)
    expect(wav.readUInt32LE(28)).toBe(48000)
    expect(wav.readUInt16LE(32)).toBe(2)
    expect(wav.readUInt16LE(34)).toBe(16)
    expect(wav.subarray(36, 40).toString('ascii')).toBe('data')
    expect(wav.readUInt32LE(40)).toBe(pcm.byteLength)
    expect(Buffer.from(wav.subarray(44)).equals(Buffer.from(pcm))).toBe(true)
  })

  it('decodes SILK via injected decoder, rejects missing silk-wasm permanently, and passes through MP3', async () => {
    const silkData = Buffer.from('\x02#!SILK_V3fake-bytes')
    const decodedPcm = new Uint8Array([0x10, 0x00, 0x20, 0x00])
    const silkDecoder = vi.fn(async () => ({ data: decodedPcm }))

    const silkResult = await decodeAudioForAsr(silkData, 'audio/silk', { silkDecoder })
    expect(silkDecoder).toHaveBeenCalledWith(silkData, 24000)
    expect(silkResult.filename).toBe('audio.wav')
    expect(silkResult.mime).toBe('audio/wav')
    expect(silkResult.buffer.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(silkResult.buffer.length).toBe(44 + decodedPcm.byteLength)

    const mp3Data = Buffer.from('ID3-mp3-content')
    const mp3Result = await decodeAudioForAsr(mp3Data, 'audio/mpeg')
    expect(mp3Result.buffer).toBe(mp3Data)
    expect(mp3Result.filename).toBe('audio.mp3')
    expect(mp3Result.mime).toBe('audio/mpeg')

    const mod = Module as unknown as { _load: (...args: unknown[]) => unknown }
    const origLoad = mod._load
    mod._load = function (request: unknown, ...rest: unknown[]) {
      if (request === 'silk-wasm') {
        const err = new Error("Cannot find module 'silk-wasm'") as NodeJS.ErrnoException
        err.code = 'MODULE_NOT_FOUND'
        throw err
      }
      return origLoad.call(this, request, ...rest)
    }
    try {
      await expect(decodeAudioForAsr(silkData, 'audio/silk')).rejects.toThrow(PermanentJobError)
    } finally {
      mod._load = origLoad
    }
  })
})

describe('AsrTranscriber', () => {
  it('uploads decoded SILK as multipart FormData, deduplicates in-flight calls, caches, and indexes into media_fts', async () => {
    const dir = makeTempDir()
    const imgRel = 'im/g1/img1.webp'
    const audRel = 'au/d1/aud1.silk'
    fs.mkdirSync(path.join(dir, 'im', 'g1'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'au', 'd1'), { recursive: true })
    fs.writeFileSync(path.join(dir, imgRel), Buffer.from('img-bytes'))
    fs.writeFileSync(path.join(dir, audRel), Buffer.from('\x02#!SILK_V3voice-data'))

    const { db, repo } = createMemoryDb()
    try {
      const msg = repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm-ai-1',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 1000,
        segments: [{ type: 'image' }, { type: 'record' }],
        plainText: '看看听听',
        hasMedia: true,
        mediaPlaceholders: [
          { segIndex: 0, sourceUrl: 'https://example.com/1.webp' },
          { segIndex: 1, sourceUrl: 'https://example.com/1.silk' },
        ],
      })

      repo.upsertMediaAsset({
        sha256: 'img1',
        category: 'chat',
        kind: 'image',
        mime: 'image/webp',
        localPath: imgRel,
        fileStatus: 'stored',
        sizeBytes: 9,
        createdAt: 1000,
        lastUsedAt: 1000,
      })
      repo.linkMessageMedia(msg.mediaPlaceholderIds[0], 'img1', true)

      repo.upsertMediaAsset({
        sha256: 'aud1',
        category: 'chat',
        kind: 'audio',
        mime: 'audio/silk',
        localPath: audRel,
        fileStatus: 'stored',
        sizeBytes: 20,
        createdAt: 1000,
        lastUsedAt: 1000,
      })
      repo.linkMessageMedia(msg.mediaPlaceholderIds[1], 'aud1', true)

      const vision = new VisionAnalyzer({
        config: makeVisionConfig(),
        repo,
        mediaDir: dir,
        fetchFn: vi.fn(async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '海边日落风景照片' } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ) as unknown as typeof globalThis.fetch,
      })

      const captured: { url: string; headers: Record<string, string>; form?: FormData } = {
        url: '',
        headers: {},
      }
      const asrFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.url = String(input)
        captured.headers = (init?.headers as Record<string, string>) ?? {}
        captured.form = init?.body as FormData
        await new Promise((r) => setTimeout(r, 15))
        return new Response(JSON.stringify({ text: '  明天下午三点开会  ' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof globalThis.fetch

      const silkDecoder = vi.fn(async () => ({ data: new Uint8Array([0, 1, 2, 3]) }))
      const asr = new AsrTranscriber({
        config: makeAsrConfig(),
        repo,
        mediaDir: dir,
        fetchFn: asrFetch,
        silkDecoder,
      })

      await vision.analyzeAsset('img1')
      const [t1, t2] = await Promise.all([
        asr.transcribeAsset('aud1'),
        asr.transcribeAsset('aud1'),
      ])

      expect(t1).toBe('明天下午三点开会')
      expect(t2).toBe('明天下午三点开会')
      expect(asrFetch).toHaveBeenCalledTimes(1)
      expect(silkDecoder).toHaveBeenCalledTimes(1)

      expect(captured.url).toBe('https://asr.example.com/v1/audio/transcriptions')
      expect(captured.headers.Authorization).toBe('Bearer asr-secret')
      expect(captured.headers['Content-Type']).toBeUndefined()
      expect(captured.form).toBeInstanceOf(FormData)
      expect(captured.form?.get('model')).toBe('FunAudioLLM/SenseVoiceSmall')

      const uploaded = captured.form?.get('file') as File
      expect(uploaded.name).toBe('audio.wav')
      expect(uploaded.type).toBe('audio/wav')
      const uploadedBytes = Buffer.from(await uploaded.arrayBuffer())
      expect(uploadedBytes.subarray(0, 4).toString('ascii')).toBe('RIFF')

      // Cache hit skips fetch
      const handler = createAsrTranscribeHandler(asr)
      await handler({ sha256: 'aud1' }, makeDummyJob('asr_transcribe', { sha256: 'aud1' }))
      expect(asrFetch).toHaveBeenCalledTimes(1)

      // Both Vision summary and ASR transcript are searchable via media_fts
      expect(repo.queryMessages({ keyword: '海边日落' }).map((m) => m.seq)).toEqual([msg.seq])
      expect(repo.queryMessages({ keyword: '三点开会' }).map((m) => m.seq)).toEqual([msg.seq])
    } finally {
      db.close()
    }
  })

  it('handles HTTP 401 as permanent failure and HTTP 500 as transient error', async () => {
    const dir = makeTempDir()
    const relPath = 'au/d2/aud2.mp3'
    fs.mkdirSync(path.join(dir, 'au', 'd2'), { recursive: true })
    fs.writeFileSync(path.join(dir, relPath), Buffer.from('mp3-bytes'))

    const asset401 = makeAsset({
      sha256: 'a401',
      kind: 'audio',
      mime: 'audio/mpeg',
      local_path: relPath,
    })
    const asr401 = new AsrTranscriber({
      config: makeAsrConfig(),
      repo: {
        getMediaAsset: () => asset401,
        updateMediaAnalysis: (_sha, patch) => {
          if (patch.asrStatus) asset401.asr_status = patch.asrStatus
        },
      },
      mediaDir: dir,
      fetchFn: vi.fn(async () => new Response('bad key', { status: 401 })) as unknown as typeof globalThis.fetch,
    })

    await expect(asr401.transcribeAsset('a401')).rejects.toThrow(PermanentJobError)
    expect(asset401.asr_status).toBe('failed')

    const asset500 = makeAsset({
      sha256: 'a500',
      kind: 'audio',
      mime: 'audio/mpeg',
      local_path: relPath,
    })
    const asr500 = new AsrTranscriber({
      config: makeAsrConfig(),
      repo: {
        getMediaAsset: () => asset500,
        updateMediaAnalysis: (_sha, patch) => {
          if (patch.asrStatus) asset500.asr_status = patch.asrStatus
        },
      },
      mediaDir: dir,
      fetchFn: vi.fn(async () => new Response('server error', { status: 500 })) as unknown as typeof globalThis.fetch,
    })

    let caught: unknown
    try {
      await asr500.transcribeAsset('a500')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(PermanentJobError)
    expect(asset500.asr_status).toBe('pending')
  })
})
