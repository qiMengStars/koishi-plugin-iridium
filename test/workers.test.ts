import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  JobQueue,
  PermanentJobError,
  isPermanentError,
  type JobQueueDatabase,
} from '../src/jobs/queue'
import {
  atomicWriteFile,
  createPhase1JobHandlers,
  getShardedMediaPath,
  type InsertForwardNodeInput,
  type UpsertMediaAssetInput,
  type WorkerRepository,
} from '../src/jobs/workers'
import type { OneBotForwardNode, OneBotMessageEvent, OneBotSegment } from '../src/onebot/types'
import type {
  ForwardReadyEvent,
  JobRecord,
  MediaAssetRecord,
  MediaReadyEvent,
  ReplySnapshot,
  StoredSegment,
} from '../src/types'

function createInMemoryJobDb() {
  const rows: JobRecord[] = []
  let nextId = 1

  const db: JobQueueDatabase = {
    prepare(sql: string) {
      const normalized = sql.replace(/\s+/g, ' ').trim()

      return {
        run(...params: any[]) {
          if (normalized.startsWith(`UPDATE jobs SET status = 'pending' WHERE status = 'running'`)) {
            let changes = 0
            for (const row of rows) {
              if (row.status === 'running') {
                row.status = 'pending'
                changes += 1
              }
            }
            return { changes, lastInsertRowid: 0 }
          }

          if (normalized.startsWith('INSERT INTO jobs')) {
            const [priority, type, payloadJson, runAfter] = params
            const id = nextId++
            rows.push({
              id,
              priority,
              type,
              payload_json: payloadJson,
              status: 'pending',
              attempts: 0,
              run_after: runAfter,
              last_error: null,
            })
            return { changes: 1, lastInsertRowid: id }
          }

          if (normalized.includes(`SET status = 'running', attempts = attempts + 1 WHERE id = ? AND status = 'pending'`)) {
            const [id] = params
            const row = rows.find((r) => r.id === id && r.status === 'pending')
            if (!row) return { changes: 0, lastInsertRowid: 0 }
            row.status = 'running'
            row.attempts += 1
            return { changes: 1, lastInsertRowid: 0 }
          }

          if (normalized.includes(`SET status = 'done', last_error = NULL WHERE id = ?`)) {
            const [id] = params
            const row = rows.find((r) => r.id === id)
            if (!row) return { changes: 0, lastInsertRowid: 0 }
            row.status = 'done'
            row.last_error = null
            return { changes: 1, lastInsertRowid: 0 }
          }

          if (normalized.includes(`SET status = 'failed', last_error = ? WHERE id = ?`)) {
            const [lastError, id] = params
            const row = rows.find((r) => r.id === id)
            if (!row) return { changes: 0, lastInsertRowid: 0 }
            row.status = 'failed'
            row.last_error = lastError
            return { changes: 1, lastInsertRowid: 0 }
          }

          if (normalized.includes(`SET status = 'pending', run_after = ?, last_error = ? WHERE id = ?`)) {
            const [runAfter, lastError, id] = params
            const row = rows.find((r) => r.id === id)
            if (!row) return { changes: 0, lastInsertRowid: 0 }
            row.status = 'pending'
            row.run_after = runAfter
            row.last_error = lastError
            return { changes: 1, lastInsertRowid: 0 }
          }

          throw new Error(`Unsupported SQL in fake DB: ${normalized}`)
        },

        get(...params: any[]) {
          if (normalized.includes(`FROM jobs WHERE status = 'pending' AND run_after <= ? ORDER BY priority DESC, id ASC LIMIT 1`)) {
            const [nowMs] = params
            const candidates = rows
              .filter((r) => r.status === 'pending' && r.run_after <= nowMs)
              .sort((a, b) => (b.priority - a.priority) || (a.id - b.id))
            return candidates[0] ? { ...candidates[0] } : undefined
          }

          if (normalized.startsWith(`SELECT id FROM jobs WHERE type = ? AND payload_json = ? AND status IN ('pending', 'running') LIMIT 1`)) {
            const [type, payloadJson] = params
            const found = rows.find(
              (r) =>
                r.type === type &&
                r.payload_json === payloadJson &&
                (r.status === 'pending' || r.status === 'running'),
            )
            return found ? { id: found.id } : undefined
          }

          if (normalized.startsWith(`SELECT id FROM jobs WHERE status = 'pending' AND run_after <= ? LIMIT 1`)) {
            const [nowMs] = params
            const found = rows.find((r) => r.status === 'pending' && r.run_after <= nowMs)
            return found ? { id: found.id } : undefined
          }

          throw new Error(`Unsupported SELECT in fake DB: ${normalized}`)
        },
      }
    },
  }

  return { db, rows }
}

function simpleParseMessage(message: OneBotSegment[] | string): {
  segments: StoredSegment[]
  plainText: string
  replyToMsgId: string | null
  forwardIds: string[]
} {
  if (typeof message === 'string') {
    return {
      segments: [{ type: 'text', text: message }],
      plainText: message,
      replyToMsgId: null,
      forwardIds: [],
    }
  }
  const segments: StoredSegment[] = []
  const textParts: string[] = []
  const forwardIds: string[] = []
  let replyToMsgId: string | null = null

  for (const seg of message) {
    if (seg.type === 'text') {
      const text = String(seg.data.text ?? '')
      segments.push({ type: 'text', text })
      textParts.push(text)
    } else if (seg.type === 'forward') {
      const fid = String(seg.data.id ?? '')
      segments.push({ type: 'forward', forward_id: fid })
      forwardIds.push(fid)
    } else if (seg.type === 'reply') {
      const mid = String(seg.data.id ?? '')
      segments.push({ type: 'reply', msg_id: mid })
      if (!replyToMsgId) replyToMsgId = mid
    } else {
      segments.push({ type: 'unknown', raw_type: seg.type, data: seg.data })
    }
  }

  return {
    segments,
    plainText: textParts.join(''),
    replyToMsgId,
    forwardIds,
  }
}

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iridium-workers-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('isPermanentError', () => {
  it('detects PermanentJobError, HTTP 403/404/410 status fields, and messages', () => {
    expect(isPermanentError(new PermanentJobError('gone', 410))).toBe(true)
    expect(isPermanentError({ status: 403 })).toBe(true)
    expect(isPermanentError({ statusCode: 404 })).toBe(true)
    expect(isPermanentError({ code: 410 })).toBe(true)
    expect(isPermanentError(new Error('HTTP 404 Not Found'))).toBe(true)
    expect(isPermanentError(new Error('消息不存在'))).toBe(true)

    expect(isPermanentError({ status: 500 })).toBe(false)
    expect(isPermanentError({ status: 429 })).toBe(false)
    expect(isPermanentError(new Error('network timeout'))).toBe(false)
    expect(isPermanentError(new Error('retcode 1404 unsupported'))).toBe(false)
  })
})

describe('JobQueue', () => {
  it('recovers running jobs back to pending on startup', () => {
    const { db, rows } = createInMemoryJobDb()
    rows.push(
      {
        id: 1,
        priority: 0,
        type: 'reply_backfill',
        payload_json: '{}',
        status: 'running',
        attempts: 1,
        run_after: 0,
        last_error: null,
      },
      {
        id: 2,
        priority: 0,
        type: 'reply_backfill',
        payload_json: '{}',
        status: 'done',
        attempts: 1,
        run_after: 0,
        last_error: null,
      },
    )

    const queue = new JobQueue({ db, handlers: {} })
    const recovered = queue.recoverRunning()
    expect(recovered).toBe(1)
    expect(rows[0].status).toBe('pending')
    expect(rows[1].status).toBe('done')
  })

  it('processes jobs in priority DESC, id ASC order', async () => {
    const { db } = createInMemoryJobDb()
    const order: string[] = []
    const queue = new JobQueue({
      db,
      concurrency: 1,
      pollIntervalMs: 20,
      handlers: {
        reply_backfill: async (payload: { label: string }) => {
          order.push(payload.label)
        },
      },
    })

    queue.enqueue('reply_backfill', { label: 'low-1' }, { priority: 1 })
    queue.enqueue('reply_backfill', { label: 'high-1' }, { priority: 10 })
    queue.enqueue('reply_backfill', { label: 'high-2' }, { priority: 10 })
    queue.enqueue('reply_backfill', { label: 'med-1' }, { priority: 5 })

    queue.start()
    await queue.drain()
    await queue.stop()

    expect(order).toEqual(['high-1', 'high-2', 'med-1', 'low-1'])
  })

  it('immediately fails permanent 4xx errors without retrying', async () => {
    const { db, rows } = createInMemoryJobDb()
    const handler = vi.fn(async () => {
      throw Object.assign(new Error('HTTP 404 Not Found'), { status: 404 })
    })

    const queue = new JobQueue({
      db,
      concurrency: 1,
      maxAttempts: 5,
      baseBackoffMs: 10,
      pollIntervalMs: 20,
      handlers: { avatar_check: handler },
    })

    const jobId = queue.enqueue('avatar_check', { entityId: '123' })
    queue.start()
    await queue.drain()
    await queue.stop()

    expect(handler).toHaveBeenCalledTimes(1)
    const row = rows.find((r) => r.id === jobId)!
    expect(row.status).toBe('failed')
    expect(row.attempts).toBe(1)
    expect(row.last_error).toContain('404')
  })

  it('applies exponential backoff for transient errors and stops at maxAttempts', async () => {
    let nowMs = 1_000_000
    const { db, rows } = createInMemoryJobDb()
    const handler = vi.fn(async () => {
      throw new Error('temporary network failure')
    })

    const queue = new JobQueue({
      db,
      concurrency: 1,
      maxAttempts: 3,
      baseBackoffMs: 5000,
      pollIntervalMs: 20,
      now: () => nowMs,
      handlers: { reply_backfill: handler },
    })

    const jobId = queue.enqueue('reply_backfill', {})
    const row = () => rows.find((r) => r.id === jobId)!

    queue.start()
    await queue.drain()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(row().status).toBe('pending')
    expect(row().run_after).toBe(1_000_000 + 5000)

    nowMs = row().run_after
    await queue.drain()
    expect(handler).toHaveBeenCalledTimes(2)
    expect(row().status).toBe('pending')
    expect(row().run_after).toBe(1_005_000 + 10000)

    nowMs = row().run_after
    await queue.drain()
    expect(handler).toHaveBeenCalledTimes(3)
    expect(row().status).toBe('failed')
    expect(row().attempts).toBe(3)
    await queue.stop()
  })

  it('deduplicates pending/running jobs when dedupe: true and allows re-enqueue after done', async () => {
    const { db, rows } = createInMemoryJobDb()
    const handler = vi.fn(async () => undefined)
    const queue = new JobQueue({
      db,
      concurrency: 1,
      pollIntervalMs: 20,
      handlers: { vision_summary: handler },
    })

    const id1 = queue.enqueue('vision_summary', { sha256: 'abc' }, { priority: 2, dedupe: true })
    const id2 = queue.enqueue('vision_summary', { sha256: 'abc' }, { priority: 2, dedupe: true })
    expect(id2).toBe(id1)
    expect(rows).toHaveLength(1)

    queue.start()
    await queue.drain()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(rows[0].status).toBe('done')

    const id3 = queue.enqueue('vision_summary', { sha256: 'abc' }, { priority: 2, dedupe: true })
    expect(id3).not.toBe(id1)
    expect(rows).toHaveLength(2)
    await queue.stop()
  })

  it('waits for in-flight jobs during graceful stop()', async () => {
    const { db } = createInMemoryJobDb()
    let finished = false
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })

    const queue = new JobQueue({
      db,
      concurrency: 1,
      pollIntervalMs: 20,
      handlers: {
        forward_expand: async () => {
          markStarted()
          await new Promise((resolve) => setTimeout(resolve, 60))
          finished = true
        },
      },
    })

    queue.enqueue('forward_expand', {})
    queue.start()
    await started
    await queue.stop(1000)
    expect(finished).toBe(true)
  })
})

describe('media path and atomic write helpers', () => {
  it('builds sharded paths and validates hex sha256 and extension', () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const result = getShardedMediaPath('/tmp/media', sha, '.PNG')
    expect(result).toBe(path.join('/tmp/media', 'a1', 'b2', `${sha}.png`))

    expect(() => getShardedMediaPath('/tmp/media', 'UPPERCASE', 'png')).toThrow()
    expect(() => getShardedMediaPath('/tmp/media', '../escape', 'png')).toThrow()
    expect(() => getShardedMediaPath('/tmp/media', sha, '../jpg')).toThrow()
  })

  it('writes files atomically without leaving temp files behind', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'ab', 'cd', 'test.bin')
    const data = Buffer.from('hello atomic world')

    await atomicWriteFile(target, data)

    expect(await fs.readFile(target)).toEqual(data)
    const files = await fs.readdir(path.dirname(target))
    expect(files).toEqual(['test.bin'])
  })
})

describe('Phase 1 job handlers', () => {
  function createMockRepo() {
    const forwardInserts: Array<{ rootMsgSeq: number; nodes: InsertForwardNodeInput[] }> = []
    const replySnapshots = new Map<number, ReplySnapshot>()
    const mediaAssets = new Map<string, MediaAssetRecord>()
    const avatarHistory: Array<{ entityType: 'user' | 'guild'; entityId: string; sha256: string; timestamp: number }> = []

    const repo: WorkerRepository = {
      insertForwardNodes(rootMsgSeq, nodes) {
        forwardInserts.push({ rootMsgSeq, nodes })
        return nodes.length
      },
      updateReplySnapshot(msgSeq, snapshot) {
        replySnapshots.set(msgSeq, snapshot)
      },
      getMediaAsset(sha256) {
        return mediaAssets.get(sha256) ?? null
      },
      upsertMediaAsset(asset: UpsertMediaAssetInput) {
        mediaAssets.set(asset.sha256, {
          sha256: asset.sha256,
          category: asset.category,
          kind: asset.kind,
          mime: asset.mime,
          local_path: asset.localPath,
          file_status: asset.fileStatus,
          size_bytes: asset.sizeBytes,
          width: null,
          height: null,
          duration_ms: null,
          vision_summary: null,
          vision_status: 'none',
          transcript_text: null,
          asr_status: 'none',
          ocr_text: null,
          ocr_status: 'none',
          created_at: asset.now ?? 0,
          last_used_at: asset.now ?? 0,
        })
      },
      upsertAvatarHistory(entityType, entityId, sha256, timestamp) {
        avatarHistory.push({ entityType, entityId, sha256, timestamp })
      },
    }

    return { repo, forwardInserts, replySnapshots, mediaAssets, avatarHistory }
  }

  it('expands nested forwards (flat & CQ wrapped), enforces depth cap = 2, guards cycles, and falls back on failed child nodes', async () => {
    const mediaDir = await makeTempDir()
    const { repo } = createMockRepo()
    const emitted: ForwardReadyEvent[] = []
    const requestedFids: string[] = []

    const forwardMap: Record<string, OneBotForwardNode[] | Error> = {
      root: [
        {
          sender: { user_id: 1001, card: 'Alice' },
          time: 1700000001,
          message: [
            { type: 'text', data: { text: 'nested ok' } },
            { type: 'forward', data: { id: 'child-ok' } },
          ],
        },
        {
          type: 'node',
          data: {
            uin: '1002',
            name: 'Bob',
            time: 1700000002,
            content: [{ type: 'forward', data: { id: 'child-fail' } }],
          },
        },
        {
          sender: { user_id: 1003, nickname: 'Carol' },
          time: 1700000003,
          message: [{ type: 'forward', data: { id: 'root' } }],
        },
      ],
      'child-ok': [
        {
          sender: { user_id: 2001, nickname: 'Deep' },
          time: 1700000004,
          message: [
            { type: 'text', data: { text: 'depth 1' } },
            { type: 'forward', data: { id: 'grandchild-capped' } },
          ],
        },
      ],
      'child-fail': new Error('forward expired'),
      'grandchild-capped': [
        { sender: { user_id: 3001 }, time: 1700000005, message: 'should not be fetched' },
      ],
    }

    const handlers = createPhase1JobHandlers({
      repo,
      mediaDir,
      maxForwardDepth: 2,
      parseMessage: simpleParseMessage,
      getClient: () => ({
        async getForwardMsg(fid) {
          requestedFids.push(fid)
          const entry = forwardMap[fid]
          if (entry instanceof Error) throw entry
          return entry ?? []
        },
        async getMsg() {
          return null
        },
      }),
      emitForwardReady: (event) => emitted.push(event),
    })

    const savedNodes: InsertForwardNodeInput[] = []
    repo.insertForwardNodes = (_rootSeq, nodes) => {
      savedNodes.push(...nodes)
    }

    await handlers.forward_expand!(
      { rootMsgSeq: 42, guildId: 'g1', msgId: '-123', selfId: 'bot1', forwardId: 'root' },
      {} as JobRecord,
    )

    expect(requestedFids).toEqual(['root', 'child-ok', 'child-fail'])
    expect(requestedFids).not.toContain('grandchild-capped')
    expect(savedNodes.map((n) => ({ depth: n.depth, parentNodeIndex: n.parentNodeIndex, text: n.plainText }))).toEqual([
      { depth: 0, parentNodeIndex: null, text: 'nested ok' },
      { depth: 1, parentNodeIndex: 0, text: 'depth 1' },
      { depth: 0, parentNodeIndex: null, text: '' },
      { depth: 1, parentNodeIndex: 2, text: '[合并转发展开失败: forward expired]' },
      { depth: 0, parentNodeIndex: null, text: '' },
      { depth: 1, parentNodeIndex: 4, text: '[合并转发循环或重复节点已跳过: root]' },
    ])
    expect(emitted).toEqual([{ rootMsgSeq: 42, guildId: 'g1', msgId: '-123', nodeCount: 6 }])
  })

  it('backfills reply snapshots and marks missing replied messages as permanent errors', async () => {
    const mediaDir = await makeTempDir()
    const { repo, replySnapshots } = createMockRepo()
    const handlers = createPhase1JobHandlers({
      repo,
      mediaDir,
      parseMessage: simpleParseMessage,
      getClient: () => ({
        async getForwardMsg() {
          return []
        },
        async getMsg(id) {
          if (String(id) === '-99') {
            return {
              time: 1700001000,
              message_id: -99,
              user_id: 555,
              sender: { user_id: 555, card: 'AliceCard', nickname: 'Alice' },
              message: [{ type: 'text', data: { text: 'quoted body' } }],
            }
          }
          return null
        },
      }),
    })

    await handlers.reply_backfill!(
      { msgSeq: 7, guildId: 'g1', replyToMsgId: '-99', selfId: 'bot1' },
      {} as JobRecord,
    )
    expect(replySnapshots.get(7)).toEqual({
      msgId: '-99',
      userId: '555',
      senderName: 'AliceCard',
      plainText: 'quoted body',
      timestamp: 1700001000_000,
    })

    await expect(
      handlers.reply_backfill!(
        { msgSeq: 8, guildId: 'g1', replyToMsgId: '-404', selfId: 'bot1' },
        {} as JobRecord,
      ),
    ).rejects.toBeInstanceOf(PermanentJobError)
  })

  it('backfills sent bot messages via getMsg and ingestOneBotMessage(..., true)', async () => {
    const mediaDir = await makeTempDir()
    const { repo } = createMockRepo()
    const sentMsg: OneBotMessageEvent = {
      time: 1700002000,
      message_id: -777,
      group_id: 'g1',
      user_id: 999,
      message: [{ type: 'text', data: { text: 'bot reply' } }],
    }
    const ingestOneBotMessage = vi.fn()

    const handlers = createPhase1JobHandlers({
      repo,
      mediaDir,
      parseMessage: simpleParseMessage,
      ingestOneBotMessage,
      getClient: () => ({
        async getForwardMsg() {
          return []
        },
        async getMsg() {
          return sentMsg
        },
      }),
    })

    await handlers.send_backfill!(
      { guildId: 'g1', msgId: '-777', selfId: 'bot1' },
      {} as JobRecord,
    )
    expect(ingestOneBotMessage).toHaveBeenCalledWith('bot1', sentMsg, true)
  })

  it('deduplicates avatars by SHA-256, writes sharded paths, and throttles per entity for 24h', async () => {
    const mediaDir = await makeTempDir()
    const { repo, mediaAssets, avatarHistory } = createMockRepo()
    const mediaEvents: MediaReadyEvent[] = []
    let nowMs = 1_700_000_000_000

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const expectedSha = crypto.createHash('sha256').update(pngBytes).digest('hex')
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('404user')) {
        return new Response('missing', { status: 404 })
      }
      return new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'content-type': 'image/png' } })
    }) as unknown as typeof globalThis.fetch

    const handlers = createPhase1JobHandlers({
      repo,
      mediaDir,
      avatarCheckIntervalHours: 24,
      fetchFn,
      now: () => nowMs,
      parseMessage: simpleParseMessage,
      getClient: () => null,
      emitMediaReady: (event) => mediaEvents.push(event),
    })

    await handlers.avatar_check!(
      { entityType: 'user', entityId: '10001', timestamp: nowMs },
      {} as JobRecord,
    )
    const expectedPath = getShardedMediaPath(mediaDir, expectedSha, 'png')
    expect(await fs.readFile(expectedPath)).toEqual(pngBytes)
    expect(mediaAssets.get(expectedSha)?.category).toBe('avatar')
    expect(mediaEvents).toHaveLength(1)
    expect(avatarHistory).toHaveLength(1)

    // Same user within 24h -> throttled (no extra fetch)
    nowMs += 3_600_000
    await handlers.avatar_check!(
      { entityType: 'user', entityId: '10001', timestamp: nowMs },
      {} as JobRecord,
    )
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // Different user with identical avatar bytes -> fetches once, dedups file & asset, records history
    await handlers.avatar_check!(
      { entityType: 'user', entityId: '10002', timestamp: nowMs },
      {} as JobRecord,
    )
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(mediaEvents).toHaveLength(1)
    expect(avatarHistory).toHaveLength(2)

    // First user after 24h -> fetches again
    nowMs += 24 * 3_600_000
    await handlers.avatar_check!(
      { entityType: 'user', entityId: '10001', timestamp: nowMs },
      {} as JobRecord,
    )
    expect(fetchFn).toHaveBeenCalledTimes(3)

    // 404 avatar -> PermanentJobError
    await expect(
      handlers.avatar_check!(
        { entityType: 'user', entityId: '404user', timestamp: nowMs },
        {} as JobRecord,
      ),
    ).rejects.toBeInstanceOf(PermanentJobError)
  })
})
