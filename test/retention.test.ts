import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RetentionCleaner,
  getDatabaseTotalBytes,
  getDirectoryBytes,
  resolveGroupPolicy,
  type EvictableMediaAsset,
  type RetentionRepository,
} from '../src/retention/cleaner'
import type { QuotaWarningEvent } from '../src/types'

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iridium-retention-'))
  tempDirs.push(dir)
  return dir
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('resolveGroupPolicy', () => {
  it('applies scope, blacklist/whitelist, and groupOverrides correctly', () => {
    const allConfig = {
      scope: 'all' as const,
      blacklist: ['g-blocked'],
      whitelist: [],
      groupOverrides: {
        'g-blocked': { enabled: true, maxDays: 7, cleanupMode: 'all' as const },
        'g-custom': { maxDays: 30 },
      },
      maxDays: 90,
      cleanupMode: 'media_only' as const,
    }

    expect(resolveGroupPolicy(allConfig, 'g-normal')).toEqual({
      enabled: true,
      maxDays: 90,
      cleanupMode: 'media_only',
    })
    expect(resolveGroupPolicy(allConfig, 'g-blocked')).toEqual({
      enabled: true,
      maxDays: 7,
      cleanupMode: 'all',
    })
    expect(resolveGroupPolicy(allConfig, 'g-custom')).toEqual({
      enabled: true,
      maxDays: 30,
      cleanupMode: 'media_only',
    })

    const whitelistConfig = {
      ...allConfig,
      scope: 'whitelist' as const,
      blacklist: [],
      whitelist: ['g-allowed'],
      groupOverrides: { 'g-extra': { enabled: true, maxDays: 14 } },
    }
    expect(resolveGroupPolicy(whitelistConfig, 'g-other').enabled).toBe(false)
    expect(resolveGroupPolicy(whitelistConfig, 'g-allowed').enabled).toBe(true)
    expect(resolveGroupPolicy(whitelistConfig, 'g-extra')).toEqual({
      enabled: true,
      maxDays: 14,
      cleanupMode: 'media_only',
    })
  })
})

describe('size measurement helpers', () => {
  it('sums db, wal, shm files and recursive media directory sizes', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'iridium.db')
    const mediaDir = path.join(dir, 'media')

    expect(getDatabaseTotalBytes(dbPath)).toBe(0)
    expect(getDirectoryBytes(mediaDir)).toBe(0)

    await fs.writeFile(dbPath, Buffer.alloc(100))
    await fs.writeFile(`${dbPath}-wal`, Buffer.alloc(50))
    await fs.writeFile(`${dbPath}-shm`, Buffer.alloc(25))
    expect(getDatabaseTotalBytes(dbPath)).toBe(175)

    await fs.mkdir(path.join(mediaDir, 'aa', 'bb'), { recursive: true })
    await fs.writeFile(path.join(mediaDir, 'aa', 'bb', 'one.bin'), Buffer.alloc(200))
    await fs.writeFile(path.join(mediaDir, 'two.bin'), Buffer.alloc(75))
    expect(getDirectoryBytes(mediaDir)).toBe(275)
  })
})

describe('RetentionCleaner', () => {
  it('handles maxDays in media_only vs all mode while preserving avatars', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'iridium.db')
    const mediaDir = path.join(dir, 'media')
    await fs.mkdir(mediaDir, { recursive: true })
    await fs.writeFile(dbPath, Buffer.alloc(64))

    const mediaOnlyFile = path.join(mediaDir, 'chat-old-1.webp')
    const orphanAllFile = path.join(mediaDir, 'chat-old-2.webp')
    const avatarFile = path.join(mediaDir, 'avatar-keep.webp')
    await fs.writeFile(mediaOnlyFile, Buffer.alloc(100))
    await fs.writeFile(orphanAllFile, Buffer.alloc(100))
    await fs.writeFile(avatarFile, Buffer.alloc(100))

    const evicted: string[] = []
    const dbOps = { incrementalVacuum: vi.fn(), checkpoint: vi.fn() }
    const deleteExpiredMessages = vi.fn(() => ({
      deletedMessages: 12,
      orphanMedia: [
        { sha256: 'orphan-chat', category: 'chat' as const, local_path: orphanAllFile, size_bytes: 100, last_used_at: 1 },
        { sha256: 'avatar-1', category: 'avatar' as const, local_path: avatarFile, size_bytes: 100, last_used_at: 1 },
      ],
    }))

    const repo: RetentionRepository = {
      listGuildIds: () => ['g-media', 'g-all', 'g-keep'],
      findExpiredChatMedia: (guildId) => {
        if (guildId === 'g-media') {
          return [
            { sha256: 'expired-chat', category: 'chat', local_path: mediaOnlyFile, size_bytes: 100, last_used_at: 1 },
            { sha256: 'avatar-1', category: 'avatar', local_path: avatarFile, size_bytes: 100, last_used_at: 1 },
          ]
        }
        return []
      },
      deleteExpiredMessages,
      listOldestStoredChatMedia: () => [],
      markMediaEvicted: (sha) => {
        evicted.push(sha)
      },
    }

    const cleaner = new RetentionCleaner({
      config: {
        scope: 'all',
        blacklist: [],
        whitelist: [],
        groupOverrides: {
          'g-media': { maxDays: 10, cleanupMode: 'media_only' },
          'g-all': { maxDays: 5, cleanupMode: 'all' },
          'g-keep': { maxDays: 0 },
        },
        maxDays: 0,
        cleanupMode: 'media_only',
        maxSizeMB: 0,
        dbPath,
        mediaDir,
      },
      db: dbOps,
      repo,
    })

    const result = await cleaner.runOnce(1_700_000_000_000)

    expect(result.expiredMessagesDeleted).toBe(12)
    expect(result.expiredMediaEvicted).toBe(2)
    expect(result.quotaMediaEvicted).toBe(0)
    expect(evicted).toEqual(['expired-chat', 'orphan-chat'])
    expect(deleteExpiredMessages).toHaveBeenCalledTimes(1)
    expect(await exists(mediaOnlyFile)).toBe(false)
    expect(await exists(orphanAllFile)).toBe(false)
    expect(await exists(avatarFile)).toBe(true)
    expect(dbOps.incrementalVacuum).toHaveBeenCalledWith(200)
    expect(dbOps.checkpoint).toHaveBeenCalledWith('TRUNCATE')
  })

  it('evicts oldest chat media under maxSizeMB, exempts avatars, never deletes text', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'iridium.db')
    const mediaDir = path.join(dir, 'media')
    await fs.mkdir(mediaDir, { recursive: true })
    await fs.writeFile(dbPath, Buffer.alloc(1024))

    // Total budget = 1 MB (1,048,576 bytes). Write 3 chat files of 400KB each + 1 avatar of 300KB = ~1.5MB.
    const oldChatPath = path.join(mediaDir, 'old.webp')
    const midChatPath = path.join(mediaDir, 'mid.webp')
    const newChatPath = path.join(mediaDir, 'new.webp')
    const avatarPath = path.join(mediaDir, 'avatar.webp')

    await fs.writeFile(oldChatPath, Buffer.alloc(400 * 1024))
    await fs.writeFile(midChatPath, Buffer.alloc(400 * 1024))
    await fs.writeFile(newChatPath, Buffer.alloc(400 * 1024))
    await fs.writeFile(avatarPath, Buffer.alloc(300 * 1024))

    const storedChat: EvictableMediaAsset[] = [
      { sha256: 'sha-old', category: 'chat', local_path: oldChatPath, size_bytes: 400 * 1024, last_used_at: 10 },
      { sha256: 'sha-mid', category: 'chat', local_path: midChatPath, size_bytes: 400 * 1024, last_used_at: 20 },
      { sha256: 'sha-new', category: 'chat', local_path: newChatPath, size_bytes: 400 * 1024, last_used_at: 30 },
    ]
    const evicted = new Set<string>()
    const deleteExpiredMessages = vi.fn()
    const emitQuotaWarning = vi.fn()

    const repo: RetentionRepository = {
      listGuildIds: () => [],
      findExpiredChatMedia: () => [],
      deleteExpiredMessages,
      listOldestStoredChatMedia: (limit) =>
        storedChat.filter((a) => !evicted.has(a.sha256)).slice(0, limit),
      markMediaEvicted: (sha) => {
        evicted.add(sha)
      },
    }

    const cleaner = new RetentionCleaner({
      config: {
        scope: 'all',
        blacklist: [],
        whitelist: [],
        groupOverrides: {},
        maxDays: 0,
        cleanupMode: 'media_only',
        maxSizeMB: 1,
        dbPath,
        mediaDir,
      },
      db: { incrementalVacuum: vi.fn(), checkpoint: vi.fn() },
      repo,
      emitQuotaWarning,
    })

    const result = await cleaner.runOnce()

    // Deleting sha-old (400KB) and sha-mid (400KB) brings total from ~1501KB to ~701KB <= 1024KB.
    expect(result.quotaMediaEvicted).toBe(2)
    expect(result.expiredMessagesDeleted).toBe(0)
    expect(result.quotaExceededAfterCleanup).toBe(false)
    expect(deleteExpiredMessages).not.toHaveBeenCalled()
    expect(emitQuotaWarning).not.toHaveBeenCalled()
    expect(await exists(oldChatPath)).toBe(false)
    expect(await exists(midChatPath)).toBe(false)
    expect(await exists(newChatPath)).toBe(true)
    expect(await exists(avatarPath)).toBe(true)
  })

  it('emits quota-warning when total size still exceeds maxSizeMB after all chat media is evicted', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'iridium.db')
    const mediaDir = path.join(dir, 'media')
    await fs.mkdir(mediaDir, { recursive: true })
    // DB + avatar alone exceed 1 MB
    await fs.writeFile(dbPath, Buffer.alloc(900 * 1024))
    const avatarPath = path.join(mediaDir, 'avatar.webp')
    await fs.writeFile(avatarPath, Buffer.alloc(300 * 1024))

    const chatPath = path.join(mediaDir, 'chat.webp')
    await fs.writeFile(chatPath, Buffer.alloc(100 * 1024))

    const evicted = new Set<string>()
    const warnings: QuotaWarningEvent[] = []
    const repo: RetentionRepository = {
      listGuildIds: () => [],
      findExpiredChatMedia: () => [],
      deleteExpiredMessages: vi.fn(),
      listOldestStoredChatMedia: () =>
        evicted.has('chat-1')
          ? []
          : [{ sha256: 'chat-1', category: 'chat', local_path: chatPath, size_bytes: 100 * 1024, last_used_at: 1 }],
      markMediaEvicted: (sha) => {
        evicted.add(sha)
      },
    }

    const cleaner = new RetentionCleaner({
      config: {
        scope: 'all',
        blacklist: [],
        whitelist: [],
        groupOverrides: {},
        maxDays: 0,
        cleanupMode: 'all',
        maxSizeMB: 1,
        dbPath,
        mediaDir,
      },
      db: { incrementalVacuum: vi.fn(), checkpoint: vi.fn() },
      repo,
      emitQuotaWarning: (event) => warnings.push(event),
    })

    const result = await cleaner.runOnce()

    expect(result.expiredMessagesDeleted).toBe(0)
    expect(result.quotaMediaEvicted).toBe(1)
    expect(result.quotaExceededAfterCleanup).toBe(true)
    expect(await exists(chatPath)).toBe(false)
    expect(await exists(avatarPath)).toBe(true)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].evictedCount).toBe(1)
    expect(warnings[0].totalBytes).toBeGreaterThan(warnings[0].maxBytes)
  })

  it('runs analyzeBeforeEvict with evicting state, maxPerCleanup cap, and error guardrail', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'iridium.db')
    const mediaDir = path.join(dir, 'media')
    await fs.mkdir(mediaDir, { recursive: true })
    await fs.writeFile(dbPath, Buffer.alloc(1024))

    const p1 = path.join(mediaDir, 'img1.webp')
    const p2 = path.join(mediaDir, 'img2.webp')
    const p3 = path.join(mediaDir, 'img3.webp')
    await fs.writeFile(p1, Buffer.alloc(500))
    await fs.writeFile(p2, Buffer.alloc(500))
    await fs.writeFile(p3, Buffer.alloc(500))

    const events: string[] = []
    const assets: EvictableMediaAsset[] = [
      { sha256: 'img-1', category: 'chat', kind: 'image', local_path: p1, size_bytes: 500, last_used_at: 1, vision_status: 'none' },
      { sha256: 'img-2', category: 'chat', kind: 'image', local_path: p2, size_bytes: 500, last_used_at: 2, vision_status: 'none' },
      { sha256: 'img-3', category: 'chat', kind: 'image', local_path: p3, size_bytes: 500, last_used_at: 3, vision_status: 'none' },
    ]
    const repo: RetentionRepository = {
      listGuildIds: () => ['g1'],
      findExpiredChatMedia: () => assets,
      deleteExpiredMessages: vi.fn(),
      listOldestStoredChatMedia: () => [],
      markMediaEvicting: (sha) => {
        events.push(`evicting:${sha}`)
      },
      markMediaEvicted: (sha) => {
        events.push(`evicted:${sha}`)
      },
    }

    const cleaner = new RetentionCleaner({
      config: {
        scope: 'all',
        blacklist: [],
        whitelist: [],
        groupOverrides: {},
        maxDays: 1,
        cleanupMode: 'media_only',
        maxSizeMB: 0,
        dbPath,
        mediaDir,
        analyzeBeforeEvict: {
          enabled: true,
          timeoutMs: 1000,
          maxPerCleanup: 2,
        },
      },
      db: { incrementalVacuum: vi.fn(), checkpoint: vi.fn() },
      repo,
      preEvictAnalyze: async (asset) => {
        events.push(`analyze:${asset.sha256}`)
        if (asset.sha256 === 'img-2') {
          throw new Error('upstream API down')
        }
      },
    })

    const result = await cleaner.runOnce(10 * 86_400_000)
    expect(result.expiredMediaEvicted).toBe(3)
    expect(events).toEqual([
      'evicting:img-1',
      'analyze:img-1',
      'evicted:img-1',
      'evicting:img-2',
      'analyze:img-2',
      'evicted:img-2',
      'evicted:img-3',
    ])
    // All 3 files evicted even though img-2 failed and img-3 exceeded maxPerCleanup
    expect(await exists(p1)).toBe(false)
    expect(await exists(p2)).toBe(false)
    expect(await exists(p3)).toBe(false)
  })
})
