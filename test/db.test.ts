import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SqliteDatabase } from '../src/db/sqlite'
import { getUserVersion, LATEST_SCHEMA_VERSION, runMigrations } from '../src/db/migrations'
import { IridiumRepository } from '../src/db/repository'
import type { ImageSegment, StoredSegment } from '../src/types'

function createMemoryDb(): { db: SqliteDatabase; repo: IridiumRepository } {
  const db = new SqliteDatabase(':memory:')
  runMigrations(db)
  return { db, repo: new IridiumRepository(db) }
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iridium-db-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('SqliteDatabase & migrations', () => {
  it('opens in-memory db, normalizes params, and supports nested savepoint transactions', () => {
    const { db } = createMemoryDb()
    try {
      expect(['better-sqlite3', 'node:sqlite']).toContain(db.driverName)
      expect(getUserVersion(db)).toBe(LATEST_SCHEMA_VERSION)
      // Idempotent re-run
      expect(runMigrations(db)).toBe(LATEST_SCHEMA_VERSION)

      const fkRows = db.pragma('foreign_keys') as Array<{ foreign_keys: number }>
      expect(fkRows[0]?.foreign_keys).toBe(1)

      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT, flag INTEGER)')
      const ins = db.prepare('INSERT INTO t (val, flag) VALUES (?, ?)')

      // undefined -> null, boolean -> 0|1
      const r1 = ins.run(undefined, true)
      expect(r1.changes).toBe(1)
      expect(typeof r1.lastInsertRowid).toBe('number')

      const row1 = db.prepare('SELECT val, flag FROM t WHERE id = ?').get<{ val: string | null; flag: number }>(
        r1.lastInsertRowid,
      )
      expect(row1).toEqual({ val: null, flag: 1 })
      expect(Object.getPrototypeOf(row1)).toBe(Object.prototype)

      // Nested transaction: inner failure caught rolls back inner only
      db.transaction(() => {
        ins.run('outer-before', true)
        expect(() => {
          db.transaction(() => {
            ins.run('inner-fail', false)
            throw new Error('boom')
          })()
        }).toThrow('boom')
        ins.run('outer-after', false)
      })()

      const vals = db
        .prepare('SELECT val, flag FROM t WHERE val IS NOT NULL ORDER BY id ASC')
        .all<{ val: string; flag: number }>()
      expect(vals).toEqual([
        { val: 'outer-before', flag: 1 },
        { val: 'outer-after', flag: 0 },
      ])

      // Outer rollback reverts everything
      expect(() => {
        db.transaction(() => {
          ins.run('should-revert', true)
          throw new Error('outer-fail')
        })()
      }).toThrow('outer-fail')

      const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM t').get<{ cnt: number }>()
      expect(countRow?.cnt).toBe(3)

      // Double close is safe
      db.close()
      db.close()
    } finally {
      db.close()
    }
  })

  it('persists WAL db on disk, checkpoints, vacuums, and creates readable backups', async () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'nested', 'iridium.db')
    const backupPath = path.join(dir, 'backups', 'snapshot.db')

    const db = new SqliteDatabase(dbPath)
    try {
      const journal = db.pragma('journal_mode') as Array<{ journal_mode: string }>
      expect(String(journal[0]?.journal_mode).toLowerCase()).toBe('wal')

      const autoVacuum = db.pragma('auto_vacuum') as Array<{ auto_vacuum: number }>
      expect(autoVacuum[0]?.auto_vacuum).toBe(2) // INCREMENTAL = 2

      runMigrations(db)
      const repo = new IridiumRepository(db)
      repo.ingestMessage({
        guildId: 'g1',
        msgId: '-1049176166',
        messageSeq: 42,
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 1000,
        segments: [{ type: 'text', text: 'backup test message' }],
        plainText: 'backup test message',
      })

      db.checkpoint('TRUNCATE')
      db.incrementalVacuum(10)
      await db.backup(backupPath)
      expect(fs.existsSync(backupPath)).toBe(true)
    } finally {
      db.close()
    }

    const restored = new SqliteDatabase(backupPath)
    try {
      expect(getUserVersion(restored)).toBe(LATEST_SCHEMA_VERSION)
      const restoredRepo = new IridiumRepository(restored)
      const msg = restoredRepo.resolveRef({ guildId: 'g1', msgId: '-1049176166' })
      expect(msg?.plain_text).toBe('backup test message')
      expect(msg?.message_seq).toBe(42)
    } finally {
      restored.close()
    }
  })
})

describe('IridiumRepository', () => {
  it('ingests messages idempotently, patches media_ref_id, and supports recall/bot visibility', () => {
    const { db, repo } = createMemoryDb()
    try {
      const imgSeg: ImageSegment = { type: 'image', sub_type: 0, summary: '[猫猫]' }
      const origSegments: StoredSegment[] = [
        { type: 'text', text: 'hello world' },
        imgSeg,
      ]

      const first = repo.ingestMessage({
        guildId: 'g1',
        msgId: '-1049176166',
        messageSeq: 10,
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 1000,
        segments: origSegments,
        plainText: 'hello world',
        hasMedia: true,
        hasLink: true,
        mentions: ['u2', 'u2', 'all'],
        links: [
          {
            url: 'https://www.bilibili.com/video/BV123',
            domain: 'www.bilibili.com',
            title: '测试视频标题',
            desc: '简介内容',
            kind: 'json',
          },
        ],
        mediaPlaceholders: [
          {
            segIndex: 1,
            sourceUrl: 'https://example.com/cat.png',
            fileName: 'cat.png',
            sizeBytes: 12345,
            summaryHint: '[猫猫]',
          },
        ],
      })

      expect(first.inserted).toBe(true)
      expect(first.mediaPlaceholderIds).toHaveLength(1)
      // Caller object is not mutated
      expect(imgSeg.media_ref_id).toBeUndefined()

      // Duplicate (guild_id, msg_id) is ignored
      const dup = repo.ingestMessage({
        guildId: 'g1',
        msgId: '-1049176166',
        messageSeq: 10,
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 1000,
        segments: [{ type: 'text', text: 'changed' }],
        plainText: 'changed',
      })
      expect(dup).toEqual({ inserted: false, seq: first.seq, mediaPlaceholderIds: [] })

      // Verify segments_json patched with media_ref_id
      const saved = repo.resolveRef({ seq: first.seq })!
      const parsedSegs = JSON.parse(saved.segments_json)
      expect(parsedSegs[1].media_ref_id).toBe(first.mediaPlaceholderIds[0])

      // Bot message hidden by default
      repo.ingestMessage({
        guildId: 'g1',
        msgId: 'bot-msg-1',
        messageSeq: 11,
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'bot1',
        timestamp: 2000,
        segments: [{ type: 'text', text: 'bot reply' }],
        plainText: 'bot reply',
        isBot: true,
      })

      expect(repo.queryMessages({ guildIds: ['g1'] }).map((m) => m.seq)).toEqual([first.seq])
      expect(repo.queryMessages({ guildIds: ['g1'], includeBot: true })).toHaveLength(2)

      // Recall soft-mark
      const recalledSeq = repo.markRecalled('g1', '-1049176166', 'admin1', 3000)
      expect(recalledSeq).toBe(first.seq)
      expect(repo.markRecalled('g1', 'nonexistent', 'admin1', 3000)).toBeNull()

      expect(repo.queryMessages({ guildIds: ['g1'] })).toHaveLength(0)
      const withRecalled = repo.queryMessages({ guildIds: ['g1'], includeRecalled: true })
      expect(withRecalled).toHaveLength(1)
      expect(withRecalled[0].recalled).toBe(1)
      expect(withRecalled[0].recalled_by).toBe('admin1')
      expect(withRecalled[0].recalled_at).toBe(3000)

      expect(repo.getMaxMessageSeq('g1')).toBe(11)
      expect(repo.getMaxMessageSeq('missing')).toBeNull()
    } finally {
      db.close()
    }
  })

  it('tracks reactions incrementally and idempotently with absolute count override', () => {
    const { db, repo } = createMemoryDb()
    try {
      const m = repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm1',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 1000,
        segments: [{ type: 'text', text: 'nice' }],
        plainText: 'nice',
      })

      repo.recordReaction({
        guildId: 'g1',
        msgId: 'm1',
        emojiId: '66',
        userId: 'u2',
        action: 'add',
        timestamp: 1100,
      })
      repo.recordReaction({
        guildId: 'g1',
        msgId: 'm1',
        emojiId: '66',
        userId: 'u3',
        action: 'add',
        timestamp: 1200,
      })

      let rx = repo.getReactions({ seq: m.seq })
      expect(rx.counts).toEqual([
        { guild_id: 'g1', msg_id: 'm1', emoji_id: '66', count: 2, updated_at: 1200 },
      ])
      expect(rx.log).toHaveLength(2)

      // Absolute count overwrite
      repo.recordReaction({
        guildId: 'g1',
        msgId: 'm1',
        emojiId: '66',
        userId: 'u4',
        action: 'add',
        count: 5,
        timestamp: 1300,
      })
      expect(repo.queryMessages({ reactionEmoji: '66', minReactionCount: 5 })).toHaveLength(1)
      expect(repo.queryMessages({ reactionEmoji: '66', minReactionCount: 6 })).toHaveLength(0)

      // Count reaching 0 deletes count row
      repo.recordReaction({
        guildId: 'g1',
        msgId: 'm1',
        emojiId: '66',
        userId: 'u4',
        action: 'remove',
        count: 0,
        timestamp: 1400,
      })
      rx = repo.getReactions({ guildId: 'g1', msgId: 'm1' })
      expect(rx.counts).toEqual([])
      expect(rx.log).toHaveLength(4)
    } finally {
      db.close()
    }
  })

  it('handles out-of-order identity, guild name, and avatar snapshots accurately', () => {
    const { db, repo } = createMemoryDb()
    try {
      // Newer message arrives first
      repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm-new',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 3000,
        segments: [{ type: 'text', text: 'new msg' }],
        plainText: 'new msg',
        senderIdentity: { guildId: 'g1', userId: 'u1', nickname: 'Alice', card: 'NewCard', role: 'admin', title: 'Mod' },
        guildName: 'NewGuildName',
      })
      repo.upsertAvatarHistory('user', 'u1', 'sha-avatar-new', 3000)

      // Backfill older message out-of-order — must NOT overwrite newer row
      repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm-old',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 1000,
        segments: [{ type: 'text', text: 'old msg' }],
        plainText: 'old msg',
        senderIdentity: { guildId: 'g1', userId: 'u1', nickname: 'Alice', card: 'OldCard', role: 'member', title: '' },
        guildName: 'OldGuildName',
      })
      repo.upsertAvatarHistory('user', 'u1', 'sha-avatar-old', 1000)

      // Matching earlier row extends last_seen
      repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm-mid',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 2000,
        segments: [{ type: 'text', text: 'mid msg' }],
        plainText: 'mid msg',
        senderIdentity: { guildId: 'g1', userId: 'u1', nickname: 'Alice', card: 'OldCard', role: 'member', title: '' },
        guildName: 'OldGuildName',
      })
      repo.upsertAvatarHistory('user', 'u1', 'sha-avatar-old', 2000)

      const memberHist = repo.getMemberHistory('g1', 'u1')
      expect(memberHist.identities).toHaveLength(2)
      expect(memberHist.identities[0]).toMatchObject({ card: 'NewCard', first_seen: 3000, last_seen: 3000 })
      expect(memberHist.identities[1]).toMatchObject({ card: 'OldCard', first_seen: 1000, last_seen: 2000 })
      expect(memberHist.avatars).toHaveLength(2)
      expect(memberHist.avatars[1]).toMatchObject({ sha256: 'sha-avatar-old', first_seen: 1000, last_seen: 2000 })

      const guildHist = repo.getGuildHistory('g1')
      expect(guildHist.names).toHaveLength(2)
      expect(guildHist.names[0]).toMatchObject({ name: 'NewGuildName', first_seen: 3000 })
      expect(guildHist.names[1]).toMatchObject({ name: 'OldGuildName', first_seen: 1000, last_seen: 2000 })

      // Historical lookup by old card
      expect(repo.resolveUserByName('g1', 'OldCard')).toHaveLength(1)
      expect(repo.queryMessages({ guildIds: ['g1'], senderNameQuery: 'OldCard' })).toHaveLength(3)

      // senderSnapshot hydrated as-of each message's timestamp
      const msgs = repo.queryMessages({
        guildIds: ['g1'],
        order: 'asc',
        expand: { senderSnapshot: true },
      })
      expect(msgs[0].senderSnapshot).toMatchObject({ card: 'OldCard', avatar_sha256: 'sha-avatar-old' })
      expect(msgs[1].senderSnapshot).toMatchObject({ card: 'OldCard', avatar_sha256: 'sha-avatar-old' })
      expect(msgs[2].senderSnapshot).toMatchObject({ card: 'NewCard', avatar_sha256: 'sha-avatar-new' })
    } finally {
      db.close()
    }
  })

  it('supports nested forward trees, dual FTS5 + media_fts search, and 1-2 char LIKE fallback', () => {
    const { db, repo } = createMemoryDb()
    try {
      const m1 = repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm1',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 1000,
        segments: [{ type: 'forward', forward_id: 'fwd-root' }],
        plainText: '转发记录',
        hasForward: true,
      })

      const fwd = repo.insertForwardNodes(m1.seq, [
        {
          forwardId: 'fwd-root',
          depth: 0,
          nodeIndex: 0,
          senderId: 'u2',
          senderName: 'Bob',
          segments: [{ type: 'text', text: '外层转发内容' }],
          plainText: '外层转发内容',
          timestamp: 900,
        },
        {
          parentIndex: 0,
          forwardId: 'fwd-child',
          depth: 1,
          nodeIndex: 0,
          senderId: 'u3',
          senderName: 'Carol',
          segments: [
            { type: 'text', text: '量子纠缠讨论' },
            { type: 'image' },
          ],
          plainText: '量子纠缠讨论',
          timestamp: 950,
          mediaPlaceholders: [
            { segIndex: 1, sourceUrl: 'https://example.com/chart.png', fileName: '实验图表.pdf' },
          ],
        },
      ])

      expect(fwd.nodeIds).toHaveLength(2)
      expect(fwd.mediaPlaceholderIds).toHaveLength(1)

      // Link forward node media asset and update its analysis (triggers media_fts)
      repo.upsertMediaAsset({
        sha256: 'sha-fwd-img',
        category: 'chat',
        kind: 'image',
        localPath: 'ab/cd/sha-fwd-img.webp',
        fileStatus: 'stored',
        sizeBytes: 4096,
        createdAt: 1000,
        lastUsedAt: 1000,
      })
      repo.linkMessageMedia(fwd.mediaPlaceholderIds[0], 'sha-fwd-img', true)
      repo.updateMediaAnalysis('sha-fwd-img', {
        visionSummary: '一张蓝色的火箭发射照片',
        visionStatus: 'done',
        transcriptText: '倒计时开始点火',
        asrStatus: 'done',
      })

      // Direct message media + link
      const m2 = repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm2',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u2',
        timestamp: 2000,
        segments: [
          { type: 'text', text: '看这张图 100%_test' },
          { type: 'image' },
        ],
        plainText: '看这张图 100%_test',
        hasMedia: true,
        hasLink: true,
        links: [
          {
            url: 'https://docs.example.com/guide',
            domain: 'docs.example.com',
            title: '数据库迁移指南',
            desc: '零停机切换说明',
            kind: 'url',
          },
        ],
        mediaPlaceholders: [
          { segIndex: 1, sourceUrl: 'https://example.com/direct.png', sizeBytes: 999 },
        ],
      })

      repo.upsertMediaAsset({
        sha256: 'sha-direct-img',
        category: 'chat',
        kind: 'image',
        localPath: '12/34/sha-direct-img.webp',
        fileStatus: 'stored',
        sizeBytes: 2048,
        createdAt: 2000,
        lastUsedAt: 2000,
      })
      repo.linkMessageMedia(m2.mediaPlaceholderIds[0], 'sha-direct-img', true)
      repo.updateMediaAnalysis('sha-direct-img', {
        ocrText: 'ErrorCode_503_Timeout',
        ocrStatus: 'done',
      })

      // Re-upsert preserves existing analysis fields
      const preserved = repo.upsertMediaAsset({
        sha256: 'sha-direct-img',
        category: 'chat',
        kind: 'image',
        localPath: '12/34/sha-direct-img.webp',
        fileStatus: 'stored',
        sizeBytes: 2048,
        lastUsedAt: 5000,
      })
      expect(preserved.ocr_text).toBe('ErrorCode_503_Timeout')
      expect(preserved.ocr_status).toBe('done')
      expect(preserved.last_used_at).toBe(5000)

      // Source URL cleared on link
      const hydratedM2 = repo.queryMessages({
        guildIds: ['g1'],
        userIds: ['u2'],
        expand: { media: true },
      })
      expect(hydratedM2[0].media?.[0].source_url).toBeNull()
      expect(hydratedM2[0].media?.[0].size_bytes).toBe(999)
      expect(hydratedM2[0].media?.[0].asset?.size_bytes).toBe(2048)

      // Tree reconstruction
      const tree = repo.getForwardTree(m1.seq)
      expect(tree).toHaveLength(1)
      expect(tree[0].sender_name).toBe('Bob')
      expect(tree[0].children).toHaveLength(1)
      expect(tree[0].children[0].sender_name).toBe('Carol')

      // >=3 char FTS5 queries across forward_text, file_names, links_text, and media_fts
      expect(repo.queryMessages({ keyword: '量子纠缠' }).map((m) => m.seq)).toEqual([m1.seq])
      expect(repo.queryMessages({ keyword: '实验图表' }).map((m) => m.seq)).toEqual([m1.seq])
      expect(repo.queryMessages({ keyword: '火箭发射' }).map((m) => m.seq)).toEqual([m1.seq])
      expect(repo.queryMessages({ keyword: '倒计时开始' }).map((m) => m.seq)).toEqual([m1.seq])
      expect(repo.queryMessages({ keyword: '数据库迁移' }).map((m) => m.seq)).toEqual([m2.seq])
      expect(repo.queryMessages({ keyword: 'ErrorCode_503' }).map((m) => m.seq)).toEqual([m2.seq])

      // 1-2 char LIKE fallback across plain_text, forward, media_fts, and escaped wildcards
      expect(repo.queryMessages({ keyword: '量子' }).map((m) => m.seq)).toEqual([m1.seq])
      expect(repo.queryMessages({ keyword: '火箭' }).map((m) => m.seq)).toEqual([m1.seq])
      expect(repo.queryMessages({ keyword: '%_' }).map((m) => m.seq)).toEqual([m2.seq])

      // Link domain matching (exact and subdomain)
      expect(repo.queryMessages({ linkDomain: 'example.com' }).map((m) => m.seq)).toEqual([m2.seq])
      expect(repo.queryMessages({ linkDomain: 'docs.example.com' }).map((m) => m.seq)).toEqual([m2.seq])
      expect(repo.queryMessages({ linkDomain: 'other.com' })).toEqual([])

      // Updating media analysis replaces media_fts row cleanly (old text no longer hits)
      repo.updateMediaAnalysis('sha-fwd-img', { visionSummary: '绿色草原上的绵羊' })
      expect(repo.queryMessages({ keyword: '火箭发射' })).toEqual([])
      expect(repo.queryMessages({ keyword: '绿色草原' }).map((m) => m.seq)).toEqual([m1.seq])
    } finally {
      db.close()
    }
  })

  it('supports context window, reply chains, group events, incremental seq, and cleaner helpers', () => {
    const { db, repo } = createMemoryDb()
    try {
      const m1 = repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm1',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 1000,
        segments: [{ type: 'text', text: 'root' }],
        plainText: 'root',
      })
      const m2 = repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm2',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u2',
        timestamp: 2000,
        segments: [{ type: 'text', text: 'reply 1' }],
        plainText: 'reply 1',
        replyToMsgId: 'm1',
        replyToUserId: 'u1',
      })
      const m3 = repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm3',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u3',
        timestamp: 3000,
        segments: [{ type: 'text', text: 'reply 2' }],
        plainText: 'reply 2',
        replyToMsgId: 'm2',
        replyToUserId: 'u2',
      })

      // Context window
      const win = repo.getContextWindow({ seq: m2.seq }, 5, 5, { expand: { reply: true } })
      expect(win.map((m) => m.msg_id)).toEqual(['m1', 'm2', 'm3'])
      // Synthesized replySnapshot from local message
      expect(win[1].replySnapshot?.plainText).toBe('root')

      // Reply chain
      const chain = repo.getReplyChain({ seq: m3.seq }, 10)
      expect(chain.map((m) => m.msg_id)).toEqual(['m3', 'm2', 'm1'])
      expect(repo.getReplyChain({ seq: m3.seq }, 2).map((m) => m.msg_id)).toEqual(['m3', 'm2'])

      // Incremental cursor
      expect(repo.getMessagesAfterSeq(m1.seq, 10).map((m) => m.msg_id)).toEqual(['m2', 'm3'])

      // Group events
      repo.insertGroupEvent({
        guildId: 'g1',
        type: 'group_ban',
        operatorId: 'admin1',
        targetId: 'u2',
        payload: { duration: 60 },
        timestamp: 2500,
      })
      expect(repo.getGroupEvents({ guildIds: ['g1'], types: ['group_ban'], userId: 'u2' })).toHaveLength(1)

      // Media assets for cleaner (chat vs avatar)
      const mm = repo.ingestMessage({
        guildId: 'g1',
        msgId: 'm4',
        channelId: 'g1',
        selfId: 'bot1',
        userId: 'u1',
        timestamp: 4000,
        segments: [{ type: 'image' }],
        plainText: '',
        hasMedia: true,
        mediaPlaceholders: [{ segIndex: 0, sourceUrl: 'https://example.com/a.png' }],
      })
      repo.upsertMediaAsset({
        sha256: 'chat-old',
        category: 'chat',
        kind: 'image',
        localPath: 'ch/at/chat-old.webp',
        fileStatus: 'stored',
        sizeBytes: 1000,
        createdAt: 100,
        lastUsedAt: 100,
      })
      repo.linkMessageMedia(mm.mediaPlaceholderIds[0], 'chat-old', true)
      repo.upsertMediaAsset({
        sha256: 'avatar-old',
        category: 'avatar',
        kind: 'avatar',
        localPath: 'av/at/avatar-old.webp',
        fileStatus: 'stored',
        sizeBytes: 500,
        createdAt: 50,
        lastUsedAt: 50,
      })

      expect(repo.countTotalChatMedia()).toEqual({ count: 1, totalBytes: 1000 })
      expect(repo.findExpiredChatMediaForGuild('g1', 5000).map((a) => a.sha256)).toEqual(['chat-old'])
      expect(repo.getChatMediaForQuota(10).map((a) => a.sha256)).toEqual(['chat-old'])

      // Delete expired message m4 -> chat-old becomes orphan while avatar-old stays untouched
      const expiredMsgs = repo.getExpiredGuildMessages('g1', 2500)
      expect(expiredMsgs.map((x) => x.msg_id)).toEqual(['m1', 'm2'])
      expect(repo.deleteMessagesBySeq([mm.seq])).toBe(1)

      const orphanPaths = repo.deleteOrphanChatMedia()
      expect(orphanPaths).toEqual(['ch/at/chat-old.webp'])
      expect(repo.getMediaAsset('chat-old')).toBeNull()
      expect(repo.getMediaAsset('avatar-old')).not.toBeNull()

      // Verify recoverStaleStates & evictMediaAssetIfStatus
      repo.upsertMediaAsset({
        sha256: 'chat-cas',
        category: 'chat',
        kind: 'image',
        localPath: 'ch/ca/chat-cas.webp',
        fileStatus: 'stored',
        sizeBytes: 100,
        createdAt: 100,
        lastUsedAt: 100,
      })
      repo.markMediaEvicting('chat-cas')
      expect(repo.getMediaAsset('chat-cas')?.file_status).toBe('evicting')
      expect(repo.recoverStaleStates().evicting).toBe(1)
      expect(repo.getMediaAsset('chat-cas')?.file_status).toBe('stored')
      repo.markMediaEvicting('chat-cas')
      expect(repo.evictMediaAssetIfStatus('chat-cas', 'stored')).toBe(false)
      expect(repo.evictMediaAssetIfStatus('chat-cas', 'evicting')).toBe(true)
      expect(repo.getMediaAsset('chat-cas')?.file_status).toBe('evicted')

      // Evict test
      repo.upsertMediaAsset({
        sha256: 'chat-evict',
        category: 'chat',
        kind: 'image',
        localPath: 'ev/ic/chat-evict.webp',
        fileStatus: 'stored',
        sizeBytes: 300,
        lastUsedAt: 200,
      })
      repo.evictMediaAsset('chat-evict')
      expect(repo.getMediaAsset('chat-evict')).toMatchObject({
        file_status: 'evicted',
        local_path: null,
      })
      expect(repo.countTotalChatMedia()).toEqual({ count: 0, totalBytes: 0 })
    } finally {
      db.close()
    }
  })

  it('supports Phase 0 read-only APIs: getGuildActivityStats, queryLinks, searchMessageStats, findHotWindows, listGuilds, resolveGuildByName', () => {
    const { db, repo } = createMemoryDb()
    try {
      // Timestamps in UTC+8:
      // 2026-12-01 09:30+08 = 2026-12-01T01:30:00Z
      // 2026-12-01 21:15+08 = 2026-12-01T13:15:00Z
      // 2026-11-15 10:00+08 = 2026-11-15T02:00:00Z
      const tNov = Date.UTC(2026, 10, 15, 2, 0, 0)
      const tDecMorning = Date.UTC(2026, 11, 1, 1, 30, 0)
      const tDecNight = Date.UTC(2026, 11, 1, 13, 15, 0)

      const m1 = repo.ingestMessage({
        guildId: '1001',
        msgId: 's1',
        channelId: '1001',
        selfId: 'bot',
        userId: 'u1',
        timestamp: tNov,
        segments: [{ type: 'text', text: '旧消息 alpha_100%' }],
        plainText: '旧消息 alpha_100%',
        hasLink: true,
        links: [
          {
            url: 'https://github.com/koishijs/koishi?q=100%_test',
            domain: 'github.com',
            title: 'Koishi Framework 100%_test',
            desc: 'chatbot framework',
            kind: 'url',
          },
        ],
        senderIdentity: { guildId: '1001', userId: 'u1', nickname: 'AliceNick', card: 'AliceCard' },
        guildName: '旧摄影群',
      })

      const m2 = repo.ingestMessage({
        guildId: '1001',
        msgId: 's2',
        channelId: '1001',
        selfId: 'bot',
        userId: 'u1',
        timestamp: tDecMorning,
        segments: [{ type: 'text', text: '早安讨论 alpha' }],
        plainText: '早安讨论 alpha',
        hasMedia: true,
        hasForward: true,
        senderIdentity: { guildId: '1001', userId: 'u1', nickname: 'AliceNick', card: 'AliceNewCard' },
        guildName: '摄影交流群',
      })

      const m3 = repo.ingestMessage({
        guildId: '1001',
        msgId: 's3',
        channelId: '1001',
        selfId: 'bot',
        userId: 'u2',
        timestamp: tDecNight,
        segments: [{ type: 'text', text: '爆笑神图 alpha' }],
        plainText: '爆笑神图 alpha',
        hasFile: true,
        hasLink: true,
        links: [
          {
            url: 'https://docs.github.com/zh',
            domain: 'docs.github.com',
            title: 'GitHub Docs',
            kind: 'json',
          },
        ],
        senderIdentity: { guildId: '1001', userId: 'u2', nickname: 'BobNick', card: '' },
        guildName: '摄影交流群',
      })

      // Bot and recalled messages must be excluded by default
      repo.ingestMessage({
        guildId: '1001',
        msgId: 's-bot',
        channelId: '1001',
        selfId: 'bot',
        userId: 'bot',
        timestamp: tDecNight + 1000,
        segments: [{ type: 'text', text: 'bot alpha' }],
        plainText: 'bot alpha',
        isBot: true,
        hasLink: true,
        links: [{ url: 'https://github.com/bot', domain: 'github.com', title: 'Bot link', kind: 'url' }],
      })
      repo.ingestMessage({
        guildId: '1001',
        msgId: 's-rec',
        channelId: '1001',
        selfId: 'bot',
        userId: 'u2',
        timestamp: tDecNight + 2000,
        segments: [{ type: 'text', text: 'recalled alpha' }],
        plainText: 'recalled alpha',
        hasLink: true,
        links: [{ url: 'https://github.com/rec', domain: 'github.com', title: 'Recalled link', kind: 'url' }],
      })
      repo.markRecalled('1001', 's-rec', 'u2', tDecNight + 2500)

      // Another guild with full-width + zero-width name for fuzzy guild resolution
      repo.ingestMessage({
        guildId: '2002',
        msgId: 'o1',
        channelId: '2002',
        selfId: 'bot',
        userId: 'u9',
        timestamp: tDecNight,
        segments: [{ type: 'text', text: 'hello' }],
        plainText: 'hello',
        guildName: '\u200BＰｈｏｔｏ\u3164摄影二手群',
      })

      // Multiple distinct emoji reactions on m3 (must NOT double-count m3 in messageCount!)
      repo.recordReaction({
        guildId: '1001',
        msgId: 's3',
        msgSeq: m3.seq,
        emojiId: '424',
        userId: 'u1',
        action: 'add',
        timestamp: tDecNight + 500,
      })
      repo.recordReaction({
        guildId: '1001',
        msgId: 's3',
        msgSeq: m3.seq,
        emojiId: '66',
        userId: 'u3',
        action: 'add',
        timestamp: tDecNight + 600,
      })
      repo.recordReaction({
        guildId: '1001',
        msgId: 's3',
        msgSeq: m3.seq,
        emojiId: '66',
        userId: 'u4',
        action: 'add',
        timestamp: tDecNight + 700,
      })

      repo.insertGroupEvent({
        guildId: '1001',
        type: 'essence',
        operatorId: 'u1',
        targetId: 's3',
        payload: {},
        timestamp: tDecNight + 800,
      })

      // 1. getGuildActivityStats
      const stats = repo.getGuildActivityStats('1001', tNov - 1000, tDecNight + 10_000, {
        tzOffsetMinutes: 480,
      })
      expect(stats.totalMessages).toBe(3)
      expect(stats.activeUsers).toBe(2)
      expect(stats.mediaCount).toBe(1)
      expect(stats.linkCount).toBe(2)
      expect(stats.forwardCount).toBe(1)
      expect(stats.fileCount).toBe(1)
      expect(stats.hourlyDistribution).toHaveLength(24)
      expect(stats.hourlyDistribution[9]).toBe(1)
      expect(stats.hourlyDistribution[10]).toBe(1)
      expect(stats.hourlyDistribution[21]).toBe(1)
      expect(stats.topSpeakers[0]).toMatchObject({ userId: 'u1', count: 2, card: 'AliceNewCard' })
      expect(stats.topSpeakers[1]).toMatchObject({ userId: 'u2', count: 1, nickname: 'BobNick' })
      expect(stats.topReactedMessages).toHaveLength(1)
      expect(stats.topReactedMessages[0]).toMatchObject({ seq: m3.seq, msgId: 's3', totalReactions: 3 })
      expect(stats.eventCounts).toEqual({ essence: 1 })

      // 2. queryLinks
      expect(repo.queryLinks({ guildIds: [] })).toEqual([])
      const ghLinks = repo.queryLinks({ guildIds: ['1001'], domain: 'github.com' })
      expect(ghLinks.map((l) => l.msg_id)).toEqual(['s3', 's1'])
      expect(ghLinks[1].sender_card).toBe('AliceNewCard')
      expect(repo.queryLinks({ guildIds: ['1001'], keyword: '100%_test' }).map((l) => l.msg_id)).toEqual(['s1'])
      expect(repo.queryLinks({ guildIds: ['1001'], kind: 'json' }).map((l) => l.msg_id)).toEqual(['s3'])
      expect(
        repo.queryLinks({ guildIds: ['1001'], includeBot: true, includeRecalled: true }).map((l) => l.msg_id),
      ).toHaveLength(4)

      // 3. searchMessageStats
      expect(repo.searchMessageStats({ guildIds: [] })).toEqual({
        total: 0,
        earliestTimestamp: null,
        latestTimestamp: null,
        byMonth: [],
        byUser: [],
      })
      const searchStats = repo.searchMessageStats({ guildIds: ['1001'], keyword: 'alpha' })
      expect(searchStats.total).toBe(3)
      expect(searchStats.earliestTimestamp).toBe(tNov)
      expect(searchStats.latestTimestamp).toBe(tDecNight)
      expect(searchStats.byMonth).toEqual([
        { month: '2026-12', count: 2 },
        { month: '2026-11', count: 1 },
      ])
      expect(searchStats.byUser).toEqual([
        { userId: 'u1', count: 2 },
        { userId: 'u2', count: 1 },
      ])

      // 4. findHotWindows (must NOT inflate messageCount when s3 has 2 emoji rows)
      const hot = repo.findHotWindows('1001', tNov - 1000, tDecNight + 10_000, {
        bucketHours: 2,
        limit: 5,
      })
      expect(hot).toHaveLength(3)
      expect(hot[0].messageCount).toBe(1)
      expect(hot[0].reactionTotal).toBe(3)
      expect(hot[0].heatScore).toBe(1 + 3 * 3)
      expect(hot[0].sampleSeqs).toEqual([m3.seq])
      expect(hot.some((w) => w.sampleSeqs.includes(m1.seq))).toBe(true)
      expect(hot.some((w) => w.sampleSeqs.includes(m2.seq))).toBe(true)

      const midFrom = tDecNight - 100
      const midTo = tDecNight + 100
      const clampedHot = repo.findHotWindows('1001', midFrom, midTo, { bucketHours: 2, limit: 5 })
      expect(clampedHot).toHaveLength(1)
      expect(clampedHot[0].startTs).toBeGreaterThanOrEqual(midFrom)
      expect(clampedHot[0].endTs).toBeLessThanOrEqual(midTo)
      expect(clampedHot[0].sampleSeqs).toEqual([m3.seq])

      // 5. listGuilds & resolveGuildByName
      // listGuilds counts all persisted rows in messages (including bot + recalled)
      const guilds = repo.listGuilds()
      expect(guilds).toEqual([
        { guildId: '1001', latestName: '摄影交流群', messageCount: 5, lastMessageAt: tDecNight + 2000 },
        { guildId: '2002', latestName: '\u200BＰｈｏｔｏ\u3164摄影二手群', messageCount: 1, lastMessageAt: tDecNight },
      ])
      expect(repo.resolveGuildByName('1001')[0]).toMatchObject({ guildId: '1001', matchScore: 100 })
      expect(repo.resolveGuildByName('\u200B１００１')[0]).toMatchObject({ guildId: '1001', matchScore: 100 })
      expect(repo.resolveGuildByName('photo')[0]).toMatchObject({ guildId: '2002', matchScore: 80 })
      expect(repo.resolveGuildByName('摄影').map((m) => m.guildId)).toEqual(['1001', '2002'])
      expect(repo.resolveGuildByName('旧摄影群')[0]).toMatchObject({
        guildId: '1001',
        isLatestName: false,
        matchScore: 60,
      })
    } finally {
      db.close()
    }
  })
})
