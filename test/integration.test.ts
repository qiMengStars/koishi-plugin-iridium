import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { Context as KoishiContext } from 'koishi'
import { afterEach, describe, expect, it, vi } from 'vitest'
const requireFromHere = createRequire(import.meta.url)
const { Context } = requireFromHere('koishi') as { Context: new () => KoishiContext }
const iridium = requireFromHere('../dist/index.js') as typeof import('../src/index')
import { createMediaIngestHandler, isPrivateOrLoopbackUrl } from '../src/media/ingest'
import { createPhase1JobHandlers } from '../src/jobs/workers'
import { AsrTranscriber } from '../src/media/asr'
import { VisionAnalyzer } from '../src/media/vision'
import { detectMediaFormat } from '../src/media/transcode'
import { RetentionCleaner, type RetentionRepository } from '../src/retention/cleaner'
import { IridiumRepository } from '../src/db/repository'
import { runMigrations } from '../src/db/migrations'
import { SqliteDatabase } from '../src/db/sqlite'
import { JobQueue, PermanentJobError } from '../src/jobs/queue'
import { DEFAULT_CONFIG } from '../src/types'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iridium-int-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  )
})

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('Koishi integration tests', () => {
  it('registers ctx.iridium service and activates downstream plugins injecting iridium', async () => {
    const dir = await makeTempDir()
    const ctx = new Context()

    let injectedService: unknown = null
    let consumerStarted = false

    ctx.plugin(iridium, {
      dbPath: path.join(dir, 'iridium.db'),
      mediaDir: path.join(dir, 'media'),
      backfillOnStart: false,
      cleanupIntervalHours: 12,
    })

    ctx.plugin({
      name: 'mock-consumer',
      inject: ['iridium'],
      apply(sub: KoishiContext) {
        consumerStarted = true
        injectedService = sub.iridium
      },
    })

    await ctx.start()
    await wait(50)

    expect(consumerStarted).toBe(true)
    expect(ctx.iridium).toBeDefined()
    expect(Boolean(injectedService)).toBe(true)
    expect(typeof ctx.iridium.queryMessages).toBe('function')
    expect(typeof ctx.iridium.getGuildActivityStats).toBe('function')
    expect(typeof ctx.iridium.queryLinks).toBe('function')
    expect(typeof ctx.iridium.searchMessageStats).toBe('function')
    expect(typeof ctx.iridium.findHotWindows).toBe('function')
    expect(typeof ctx.iridium.listGuilds).toBe('function')
    expect(typeof ctx.iridium.resolveGuildByName).toBe('function')
    expect(typeof (injectedService as { queryMessages?: unknown }).queryMessages).toBe('function')
    expect(ctx.iridium.queryMessages({})).toEqual([])
    expect(ctx.iridium.queryLinks({})).toEqual([])
    expect(ctx.iridium.listGuilds()).toEqual([])
    expect(ctx.iridium.resolveGuildByName('none')).toEqual([])
    expect(ctx.iridium.searchMessageStats({})).toEqual({
      total: 0,
      earliestTimestamp: null,
      latestTimestamp: null,
      byMonth: [],
      byUser: [],
    })
    expect(ctx.iridium.findHotWindows('g1', 0, 1000)).toEqual([])
    expect(ctx.iridium.getGuildActivityStats('g1', 0, 1000).totalMessages).toBe(0)
    expect((injectedService as { queryMessages: (f: object) => unknown[] }).queryMessages({})).toEqual([])

    await ctx.stop()
    expect(ctx.iridium).toBeUndefined()
  })

  it('captures raw WS messages, emoji likes (strict local msg_seq), recall, and bot sends without group_id', async () => {
    const dir = await makeTempDir()
    const ctx = new Context()

    const listeners = new Map<string, Set<(ev: unknown) => void>>()
    const fakeSocket = {
      readyState: 1,
      send: vi.fn(),
      addEventListener(type: string, fn: (ev: unknown) => void) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        listeners.get(type)?.delete(fn)
      },
      emit(type: string, ev: unknown) {
        for (const fn of listeners.get(type) ?? []) fn(ev)
      },
    }

    const decoyTarget = new EventTarget()
    const fakeBot = {
      platform: 'onebot',
      selfId: '100000000',
      status: 1,
      ctx,
      adapter: { socket: fakeSocket, decoy: decoyTarget, ctx },
      internal: {
        _request: vi.fn(async (action: string, params?: Record<string, unknown>) => {
          if (action === 'get_msg' && String(params?.message_id) === '9001') {
            // Deliberately omit group_id to verify send_backfill fallback
            return {
              status: 'ok',
              retcode: 0,
              data: {
                message_id: 9001,
                message_seq: 55,
                user_id: 100000000,
                time: 1700000010,
                sender: { user_id: 100000000, nickname: 'Bot' },
                message: [{ type: 'text', data: { text: 'bot reply text' } }],
              },
            }
          }
          if (action === 'get_msg' && String(params?.message_id) === '-100') {
            return {
              status: 'ok',
              retcode: 0,
              data: {
                message_id: -100,
                user_id: 22222,
                group_id: 1001,
                time: 1700000000,
                sender: { user_id: 22222, nickname: 'Alice' },
                message: [{ type: 'text', data: { text: 'original quoted message' } }],
              },
            }
          }
          return { status: 'failed', retcode: 1404, message: 'not found' }
        }),
      },
    }

    ctx.plugin(iridium, {
      dbPath: path.join(dir, 'iridium.db'),
      mediaDir: path.join(dir, 'media'),
      backfillOnStart: false,
      jobConcurrency: 2,
      media: { ...DEFAULT_CONFIG.media, enabled: false },
    })

    await ctx.start()
    ctx.bots.push(fakeBot as never)
    ctx.emit('bot-added', fakeBot as never)

    // 1. Incoming group message replying to unknown msg -100
    fakeSocket.emit('message', {
      data: JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        self_id: 100000000,
        group_id: 1001,
        message_id: -200,
        message_seq: 12,
        user_id: 11111,
        time: 1700000005,
        sender: { user_id: 11111, nickname: 'Bob', card: 'BobCard' },
        message: [
          { type: 'reply', data: { id: '-100' } },
          { type: 'text', data: { text: 'hello reply world' } },
        ],
      }),
    })

    // 2. Emoji like for an UNKNOWN message (must NOT pollute reactions_log.msg_seq with ev.message_seq)
    fakeSocket.emit('message', {
      data: JSON.stringify({
        post_type: 'notice',
        notice_type: 'group_msg_emoji_like',
        sub_type: 'add',
        self_id: 100000000,
        group_id: 1001,
        operator_id: 11111,
        user_id: 11111,
        message_id: 77777,
        message_seq: 99999,
        time: 1700000006,
        likes: [{ emoji_id: '424', count: 1 }],
      }),
    })

    // 3. Bot sent hook triggering send_backfill (where get_msg omits group_id)
    ctx.emit('send', {
      platform: 'onebot',
      guildId: '1001',
      messageId: '9001',
      isDirect: false,
      bot: fakeBot,
    } as never)

    // Poll up to 2500ms for async reply_backfill and send_backfill (300ms delay)
    const deadline = Date.now() + 2500
    let msgs = ctx.iridium.queryMessages({
      guildIds: ['1001'],
      includeBot: true,
      expand: { reply: true },
    })
    try {
      while (Date.now() < deadline) {
        if (msgs.some((m) => m.msg_id === '9001') && msgs.find((m) => m.msg_id === '-200')?.reply_to_user_id === '22222') {
          break
        }
        await wait(50)
        msgs = ctx.iridium.queryMessages({
          guildIds: ['1001'],
          includeBot: true,
          expand: { reply: true },
        })
      }

      const bobMsg = msgs.find((m) => m.msg_id === '-200')
      expect(bobMsg).toBeDefined()
      expect(bobMsg?.reply_to_user_id).toBe('22222')
      expect(bobMsg?.replySnapshot?.plainText).toBe('original quoted message')

      const botMsg = msgs.find((m) => m.msg_id === '9001')
      expect(botMsg).toBeDefined()
      expect(botMsg?.is_bot).toBe(1)
      expect(botMsg?.plain_text).toBe('bot reply text')

      // Verify emoji like stored null msg_seq (NOT 99999)
      const reactions = ctx.iridium.getReactions({ guildId: '1001', msgId: '77777' })
      expect(reactions.log).toHaveLength(1)
      expect(reactions.log[0].msg_seq).toBeNull()

      // Socket close should detach listeners cleanly
      fakeSocket.emit('close', {})
      expect(listeners.get('message')?.size ?? 0).toBe(0)
      expect(listeners.get('close')?.size ?? 0).toBe(0)
    } finally {
      await ctx.stop()
    }
  })

  it('guards targeted review edge cases: MP3 BOM, SSRF block, Vision/ASR disabled, empty ASR cache, evicting CAS, forward idempotency, emoji LIKE, midpoint identity', async () => {
    // 1. MP3 UTF-16LE BOM must NOT be detected as audio/mpeg
    const utf16Text = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00])
    expect(detectMediaFormat(utf16Text, 'text/plain', 'note.txt').mime).not.toBe('audio/mpeg')

    // 2. SSRF block on loopback URL
    const mediaDir = await makeTempDir()
    const failedIds: number[] = []
    const ingest = createMediaIngestHandler({
      config: {
        mediaDir,
        media: { ...DEFAULT_CONFIG.media, allowPrivateUrls: false },
        vision: { enabled: false, triggerMode: 'all' },
        asr: { enabled: false },
        analyzeBotMedia: false,
      },
      repo: {
        getMediaAsset: () => null,
        upsertMediaAsset: vi.fn(),
        linkMessageMedia: vi.fn(),
        markMessageMediaFailed: (id) => failedIds.push(id),
      },
    })
    await expect(
      ingest(
        {
          mediaRefId: 9,
          guildId: 'g1',
          kind: 'image',
          sourceUrl: 'http://127.0.0.1:8080/secret.png',
          isBot: false,
          selfId: 'b',
          timestamp: Date.now(),
        },
        { id: 1, priority: 0, type: 'media_ingest', payload_json: '{}', status: 'running', attempts: 1, run_after: 0, last_error: null },
      ),
    ).rejects.toBeInstanceOf(PermanentJobError)
    expect(failedIds).toEqual([9])

    // 3. Vision/ASR enabled:false skips fetch; empty ASR "" hits cache
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new IridiumRepository(db)
    repo.upsertMediaAsset({
      sha256: 'empty-asr',
      category: 'chat',
      kind: 'audio',
      mime: 'audio/mpeg',
      localPath: 'em/pt/empty-asr.mp3',
      fileStatus: 'stored',
      transcriptText: '',
      asrStatus: 'done',
    })
    const fetchSpy = vi.fn()
    const visionDisabled = new VisionAnalyzer({
      config: { ...DEFAULT_CONFIG.vision, enabled: false, baseUrl: 'https://api.example.com/v1', model: 'm' },
      repo,
      mediaDir,
      fetchFn: fetchSpy,
    })
    expect(await visionDisabled.analyzeAsset('empty-asr')).toBeNull()
    const asrEnabled = new AsrTranscriber({
      config: { ...DEFAULT_CONFIG.asr, enabled: true, baseUrl: 'https://api.example.com/v1', model: 'm' },
      repo,
      mediaDir,
      fetchFn: fetchSpy,
    })
    expect(await asrEnabled.transcribeAsset('empty-asr')).toBe('')
    expect(fetchSpy).not.toHaveBeenCalled()

    // 4. Forward node idempotent retry + forward media hydration + findExpiredChatMediaForGuild
    const root = repo.ingestMessage({
      guildId: 'g1',
      msgId: 'fwd-root',
      channelId: 'g1',
      selfId: 'b',
      userId: 'u1',
      timestamp: 1000,
      segments: [{ type: 'forward', forward_id: 'f1' }],
      plainText: '[合并转发]',
      hasForward: true,
    })
    const nodes = [
      {
        parentIndex: null,
        forwardId: 'f1',
        depth: 0,
        nodeIndex: 0,
        senderId: 'u2',
        senderName: 'Carol',
        segments: [{ type: 'image' as const, summary: 'pic' }],
        plainText: 'inside forward pic',
        timestamp: 1000,
        links: [{ url: 'https://github.com/koishijs/koishi', domain: 'github.com', kind: 'url' as const }],
        mentions: ['u99'],
        mediaPlaceholders: [{ segIndex: 0, sourceUrl: 'https://example.com/f.png' }],
      },
    ]
    repo.insertForwardNodes(root.seq, nodes)
    const secondInsert = repo.insertForwardNodes(root.seq, nodes)
    expect(repo.getForwardTree(root.seq)).toHaveLength(1)
    repo.upsertMediaAsset({
      sha256: 'fwd-sha',
      category: 'chat',
      kind: 'image',
      localPath: 'fw/ds/fwd-sha.webp',
      fileStatus: 'stored',
      sizeBytes: 123,
      createdAt: 1000,
      lastUsedAt: 1000,
    })
    repo.linkMessageMedia(secondInsert.mediaPlaceholderIds[0], 'fwd-sha', true)

    const foundByDomain = repo.queryMessages({ guildIds: ['g1'], linkDomain: 'github.com', expand: { media: true } })
    expect(foundByDomain).toHaveLength(1)
    expect(foundByDomain[0].media?.map((m) => m.sha256)).toEqual(['fwd-sha'])
    expect(repo.findExpiredChatMediaForGuild('g1', 5000).map((a) => a.sha256)).toEqual(['fwd-sha'])

    // 5. Emoji keyword (2 emojis = UTF-16 length 4, codepoint length 2) uses LIKE fallback
    repo.ingestMessage({
      guildId: 'g1',
      msgId: 'emoji-msg',
      channelId: 'g1',
      selfId: 'b',
      userId: 'u1',
      timestamp: 2000,
      segments: [{ type: 'text', text: '测试🎉🎊表情' }],
      plainText: '测试🎉🎊表情',
    })
    expect(repo.queryMessages({ guildIds: ['g1'], keyword: '🎉🎊' })).toHaveLength(1)

    // 6. Out-of-order midpoint identity snapshot split keeps newest identity intact
    repo.ingestMessage({
      guildId: 'g1',
      msgId: 'id-1',
      channelId: 'g1',
      selfId: 'b',
      userId: 'u-split',
      timestamp: 1000,
      segments: [{ type: 'text', text: 'a' }],
      plainText: 'a',
      senderIdentity: { guildId: 'g1', userId: 'u-split', nickname: 'NameA', card: 'CardA' },
    })
    repo.ingestMessage({
      guildId: 'g1',
      msgId: 'id-3',
      channelId: 'g1',
      selfId: 'b',
      userId: 'u-split',
      timestamp: 3000,
      segments: [{ type: 'text', text: 'a2' }],
      plainText: 'a2',
      senderIdentity: { guildId: 'g1', userId: 'u-split', nickname: 'NameA', card: 'CardA' },
    })
    // Out-of-order midpoint T=2000 with NameB
    repo.ingestMessage({
      guildId: 'g1',
      msgId: 'id-2',
      channelId: 'g1',
      selfId: 'b',
      userId: 'u-split',
      timestamp: 2000,
      segments: [{ type: 'text', text: 'b' }],
      plainText: 'b',
      senderIdentity: { guildId: 'g1', userId: 'u-split', nickname: 'NameB', card: 'CardB' },
    })
    // Future message T=3500 must still resolve to NameA (NOT NameB)
    repo.ingestMessage({
      guildId: 'g1',
      msgId: 'id-4',
      channelId: 'g1',
      selfId: 'b',
      userId: 'u-split',
      timestamp: 3500,
      segments: [{ type: 'text', text: 'a3' }],
      plainText: 'a3',
    })
    const m4 = repo.queryMessages({ guildIds: ['g1'], userIds: ['u-split'], expand: { senderSnapshot: true } }).find((m) => m.msg_id === 'id-4')
    expect(m4?.senderSnapshot?.nickname).toBe('NameA')

    // 7. Eviction CAS race guard: if asset is concurrently re-stored during analyzeBeforeEvict, do NOT unlink!
    const raceFile = path.join(mediaDir, 'race.webp')
    await fs.writeFile(raceFile, Buffer.alloc(100))
    const cleanerRepo: RetentionRepository = {
      listGuildIds: () => ['g1'],
      findExpiredChatMedia: () => [
        { sha256: 'race-sha', category: 'chat', kind: 'image', local_path: 'race.webp', size_bytes: 100, last_used_at: 1, vision_status: 'none' },
      ],
      deleteExpiredMessages: vi.fn(),
      listOldestStoredChatMedia: () => [],
      markMediaEvicting: vi.fn(),
      evictMediaAssetIfStatus: () => false, // Simulate concurrent media_ingest setting status back to 'stored'
      markMediaEvicted: vi.fn(),
    }
    const cleaner = new RetentionCleaner({
      config: {
        scope: 'all',
        blacklist: [],
        whitelist: [],
        groupOverrides: {},
        dbPath: path.join(mediaDir, 'iridium.db'),
        mediaDir,
        maxDays: 1,
        cleanupMode: 'media_only',
        maxSizeMB: 0,
        analyzeBeforeEvict: { enabled: true, timeoutMs: 500, maxPerCleanup: 5 },
      },
      db: { incrementalVacuum: vi.fn(), checkpoint: vi.fn() },
      repo: cleanerRepo,
      preEvictAnalyze: async () => undefined,
    })
    const res = await cleaner.runOnce(10 * 86_400_000)
    expect(res.expiredMediaEvicted).toBe(0)
    expect((await fs.stat(raceFile)).isFile()).toBe(true)

    db.close()
  })

  it('guards Phase 2 review fixes: SSRF redirects/IPv6/fc2, avatar promotion, forward FTS retry, shutdown attempts', async () => {
    // 1. SSRF: blocks IPv4-mapped IPv6, CGNAT, and ::, allows public fc2.com / fd.nl
    expect(isPrivateOrLoopbackUrl('http://[::ffff:7f00:1]/x.png')).toBe(true)
    expect(isPrivateOrLoopbackUrl('http://[::ffff:127.0.0.1]/x.png')).toBe(true)
    expect(isPrivateOrLoopbackUrl('http://100.64.1.1/x.png')).toBe(true)
    expect(isPrivateOrLoopbackUrl('http://[::]/x.png')).toBe(true)
    expect(isPrivateOrLoopbackUrl('https://fc2.com/pic.jpg')).toBe(false)
    expect(isPrivateOrLoopbackUrl('https://fd.nl/pic.jpg')).toBe(false)

    // 2. SSRF manual redirect blocking 302 -> 127.0.0.1
    const mediaDir = await makeTempDir()
    const failedIds: number[] = []
    const ingest = createMediaIngestHandler({
      config: {
        mediaDir,
        media: { ...DEFAULT_CONFIG.media, allowPrivateUrls: false },
        vision: { enabled: false, triggerMode: 'all' },
        asr: { enabled: false },
        analyzeBotMedia: false,
      },
      repo: {
        getMediaAsset: () => null,
        upsertMediaAsset: vi.fn(),
        linkMessageMedia: vi.fn(),
        markMessageMediaFailed: (id) => failedIds.push(id),
      },
      fetchFn: vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } })) as unknown as typeof fetch,
    })
    await expect(
      ingest(
        {
          mediaRefId: 42,
          guildId: 'g1',
          kind: 'image',
          sourceUrl: 'https://example.com/start.jpg',
          isBot: false,
          selfId: 'b',
          timestamp: Date.now(),
        },
        { id: 1, priority: 0, type: 'media_ingest', payload_json: '{}', status: 'running', attempts: 1, run_after: 0, last_error: null },
      ),
    ).rejects.toBeInstanceOf(PermanentJobError)
    expect(failedIds).toEqual([42])

    // 3. Shared SHA-256 avatar promotion & chat non-downgrade
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new IridiumRepository(db)
    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const cryptoMod = await import('node:crypto')
    const sharedSha = cryptoMod.createHash('sha256').update(imgBytes).digest('hex')
    repo.upsertMediaAsset({
      sha256: sharedSha,
      category: 'chat',
      kind: 'image',
      mime: 'image/png',
      localPath: 'sh/ar/shared.png',
      fileStatus: 'stored',
      sizeBytes: imgBytes.length,
    })
    const handlers = createPhase1JobHandlers({
      getClient: () => ({ getForwardMsg: async () => ({ messages: [] }), getMsg: async () => ({}) }) as never,
      parseMessage: () => ({ segments: [], plainText: '' }),
      repo: {
        insertForwardNodes: () => 0,
        updateReplySnapshot: vi.fn(),
        getMediaAsset: (s) => repo.getMediaAsset(s),
        upsertMediaAsset: (a) => repo.upsertMediaAsset({ ...a, createdAt: a.now, lastUsedAt: a.now }),
        upsertAvatarHistory: (t, id, s, ts) => repo.upsertAvatarHistory(t, id, s, ts),
      },
      mediaDir,
      fetchFn: vi.fn(async () => new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch,
    })
    await handlers.avatar_check!(
      { entityType: 'user', entityId: 'u1', timestamp: 1000 },
      { id: 1, priority: 0, type: 'avatar_check', payload_json: '{}', status: 'running', attempts: 1, run_after: 0, last_error: null },
      new AbortController().signal,
    )
    expect(repo.getMediaAsset(sharedSha)?.category).toBe('avatar')
    repo.upsertMediaAsset({ sha256: sharedSha, category: 'chat', kind: 'image', fileStatus: 'stored' })
    expect(repo.getMediaAsset(sharedSha)?.category).toBe('avatar')

    // 4. insertForwardNodes retry does NOT duplicate FTS links_text and updates root flags
    const root = repo.ingestMessage({
      guildId: 'g1',
      msgId: 'fwd-r',
      channelId: 'g1',
      selfId: 'b',
      userId: 'u1',
      timestamp: 1000,
      segments: [{ type: 'forward', forward_id: 'f1' }],
      plainText: '[合并转发]',
      hasForward: true,
    })
    const fwdNodes = [
      {
        parentIndex: null,
        forwardId: 'f1',
        depth: 0,
        nodeIndex: 0,
        senderId: 'u2',
        senderName: 'Carol',
        segments: [{ type: 'text' as const, text: 'https://github.com/koishijs/koishi' }],
        plainText: 'https://github.com/koishijs/koishi',
        timestamp: 1000,
        links: [{ url: 'https://github.com/koishijs/koishi', domain: 'github.com', title: 'UniqueRepoTitle', kind: 'url' as const }],
        mediaPlaceholders: [{ segIndex: 0, fileName: 'spec.pdf' }],
      },
    ]
    repo.insertForwardNodes(root.seq, fwdNodes)
    repo.insertForwardNodes(root.seq, fwdNodes)
    const ftsRow = db.prepare('SELECT links_text, file_names FROM search_fts WHERE rowid = ?').get<{ links_text: string; file_names: string }>(root.seq)
    expect((ftsRow?.links_text.split('UniqueRepoTitle').length ?? 1) - 1).toBe(1)
    expect((ftsRow?.file_names.split('spec.pdf').length ?? 1) - 1).toBe(1)
    const rootRow = db.prepare('SELECT has_link, has_media, has_file FROM messages WHERE seq = ?').get<{ has_link: number; has_media: number; has_file: number }>(root.seq)
    expect(rootRow).toEqual({ has_link: 1, has_media: 1, has_file: 1 })

    // 5. JobQueue shutdown interruption decrements attempts back
    const q = new JobQueue({
      db,
      handlers: {
        reply_backfill: async (_p, _j, signal) => {
          await new Promise((_res, rej) => {
            signal?.addEventListener('abort', () => rej(new Error('aborted')))
          })
        },
      },
    })
    const jid = q.enqueue('reply_backfill', { seq: 1, guildId: 'g1', replyToMsgId: 'm1' })
    q.start()
    await wait(30)
    await q.stop(1000)
    const jobRow = db.prepare('SELECT status, attempts FROM jobs WHERE id = ?').get<{ status: string; attempts: number }>(jid)
    expect(jobRow).toEqual({ status: 'pending', attempts: 0 })

    db.close()
  })
})
