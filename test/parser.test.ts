import { describe, expect, it } from 'vitest'
import {
  extractDomain,
  normalizeMsgId,
  normalizeTimestamp,
  parseOneBotMessage,
} from '../src/onebot/parser'

describe('normalizeMsgId', () => {
  it('handles negative signed int32 and positive IDs as strings', () => {
    expect(normalizeMsgId(-1049176166)).toBe('-1049176166')
    expect(normalizeMsgId('-1049176166')).toBe('-1049176166')
    expect(normalizeMsgId(' 12345 ')).toBe('12345')
  })
})

describe('normalizeTimestamp', () => {
  it('converts unix seconds to milliseconds and preserves milliseconds', () => {
    expect(normalizeTimestamp(1735000000)).toBe(1735000000000)
    expect(normalizeTimestamp(1735000000123)).toBe(1735000000123)
    expect(normalizeTimestamp(1735000000.5)).toBe(1735000000500)
  })
})

describe('extractDomain', () => {
  it('returns lowercase hostname or empty string', () => {
    expect(extractDomain('https://WWW.Bilibili.com/video/BV1xx411c7mD?p=1')).toBe('www.bilibili.com')
    expect(extractDomain('http://Example.ORG:8080/path')).toBe('example.org')
    expect(extractDomain('not-a-url')).toBe('')
  })
})

describe('parseOneBotMessage', () => {
  it('preserves exact segment order and extracts reply, mentions, and flags', () => {
    const res = parseOneBotMessage([
      { type: 'reply', data: { id: -1049176166 } },
      { type: 'at', data: { qq: '123456', name: 'Alice' } },
      { type: 'text', data: { text: ' hello ' } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'at', data: { qq: '123456' } },
      { type: 'face', data: { id: '178' } },
      { type: 'forward', data: { id: 'fwd-abc' } },
    ])

    expect(res.segments.map((s) => s.type)).toEqual([
      'reply',
      'at',
      'text',
      'at',
      'at',
      'face',
      'forward',
    ])
    expect(res.replyToMsgId).toBe('-1049176166')
    expect(res.mentions).toEqual(['123456', 'all'])
    expect(res.forwardIds).toEqual(['fwd-abc'])
    expect(res.flags).toEqual({
      hasMedia: false,
      hasLink: false,
      hasForward: true,
      hasFile: false,
    })
    expect(res.plainText).toBe('@Alice hello @全体成员@123456[表情:178][合并转发]')
  })

  it('strips base64:// data URLs and omits query URLs from image segments', () => {
    const longUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abcdef&rkey=very_long_token'
    const res = parseOneBotMessage([
      {
        type: 'image',
        data: {
          file: 'base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
          summary: '测试图',
        },
      },
      {
        type: 'image',
        data: {
          file: 'cat.jpg',
          url: longUrl,
          file_size: 20480,
          sub_type: 0,
        },
      },
    ])

    expect(res.segments[0]).toMatchObject({
      type: 'image',
      base64_omitted: true,
    })
    expect(JSON.stringify(res.segments[0])).not.toContain('base64://')
    expect(res.mediaPlaceholders[0].sourceUrl).toBeNull()
    expect(res.mediaPlaceholders[0].kind).toBe('image')

    expect(res.segments[1]).toMatchObject({
      type: 'image',
      file: 'cat.jpg',
      url_omitted: true,
    })
    expect(JSON.stringify(res.segments[1])).not.toContain('rkey=very_long_token')
    expect(res.mediaPlaceholders[1]).toMatchObject({
      segIndex: 1,
      idx: 1,
      sourceUrl: longUrl,
      fileName: 'cat.jpg',
      sizeBytes: 20480,
      kind: 'image',
    })
    expect(res.flags.hasMedia).toBe(true)
  })

  it('detects sticker and animated image kinds accurately', () => {
    const res = parseOneBotMessage([
      { type: 'image', data: { file: 'a.png', url: 'https://example.com/a.png', sub_type: 1 } },
      { type: 'image', data: { file: 'b.png', url: 'https://example.com/b.png', sub_type: '1' } },
      { type: 'image', data: { file: 'c.png', url: 'https://example.com/c.png', summary: '[动画表情]' } },
      { type: 'image', data: { file: 'd.gif', url: 'https://example.com/d.gif?token=1', sub_type: 0 } },
      { type: 'mface', data: { emoji_id: 'e1', summary: '开心', url: 'https://example.com/mface.png' } },
    ])

    expect(res.mediaPlaceholders.map((m) => m.kind)).toEqual([
      'sticker',
      'sticker',
      'sticker',
      'animated',
      'sticker',
    ])
    expect(res.mediaPlaceholders[0].summaryHint).toBe('sticker')
    expect(res.mediaPlaceholders[2].summaryHint).toBe('[动画表情]')
    expect(res.plainText).toBe('[表情][表情][动画表情][图片][开心]')
  })

  it('keeps json card raw when <= 8KB and trims when > 8KB', () => {
    const smallRaw = JSON.stringify({
      app: 'com.tencent.structmsg',
      prompt: '[分享] 小卡片',
      meta: {
        news: {
          title: 'Small Title',
          desc: 'Small Desc',
          jumpUrl: 'https://example.com/small',
          preview: 'https://example.com/small.jpg',
        },
      },
    })

    const bigPadding = 'x'.repeat(9000)
    const bigRaw = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      prompt: '[QQ小程序] 大卡片',
      meta: {
        detail_1: {
          title: 'Big Title',
          desc: 'Big Desc',
          qqdocurl: 'https://example.com/big',
          preview: 'https://example.com/big.jpg',
          extra: bigPadding,
        },
      },
    })

    const res = parseOneBotMessage([
      { type: 'json', data: { data: smallRaw } },
      { type: 'json', data: { data: bigRaw } },
    ])

    expect(res.segments[0]).toMatchObject({
      type: 'json',
      app: 'com.tencent.structmsg',
      title: 'Small Title',
      desc: 'Small Desc',
      url: 'https://example.com/small',
      cover: 'https://example.com/small.jpg',
      raw: smallRaw,
      trimmed: false,
    })

    expect(res.segments[1]).toMatchObject({
      type: 'json',
      app: 'com.tencent.miniapp_01',
      title: 'Big Title',
      desc: 'Big Desc',
      url: 'https://example.com/big',
      cover: 'https://example.com/big.jpg',
      trimmed: true,
    })
    expect((res.segments[1] as { raw?: string }).raw).toBeUndefined()
    expect(res.links).toEqual([
      {
        url: 'https://example.com/small',
        domain: 'example.com',
        title: 'Small Title',
        desc: 'Small Desc',
        kind: 'json',
      },
      {
        url: 'https://example.com/big',
        domain: 'example.com',
        title: 'Big Title',
        desc: 'Big Desc',
        kind: 'json',
      },
    ])
  })

  it('extracts meta.feed/meta.news/meta.detail_1 URLs and deduplicates with text links', () => {
    const res = parseOneBotMessage([
      { type: 'text', data: { text: '看这里 https://example.com/feed，还有 (https://en.wikipedia.org/wiki/Foo_(bar))。' } },
      {
        type: 'json',
        data: {
          data: JSON.stringify({
            meta: {
              feed: {
                title: 'Feed Title',
                desc: 'Feed Desc',
                url: 'https://example.com/feed',
              },
            },
          }),
        },
      },
    ])

    expect(res.flags.hasLink).toBe(true)
    expect(res.links).toEqual([
      {
        url: 'https://example.com/feed',
        domain: 'example.com',
        title: 'Feed Title',
        desc: 'Feed Desc',
        kind: 'json',
      },
      {
        url: 'https://en.wikipedia.org/wiki/Foo_(bar)',
        domain: 'en.wikipedia.org',
        title: null,
        desc: null,
        kind: 'url',
      },
    ])
  })

  it('handles record, video, file, poke, markdown, and inline_keyboard', () => {
    const res = parseOneBotMessage([
      { type: 'record', data: { file: 'voice.amr', url: 'https://example.com/v.amr', duration: 3 } },
      { type: 'video', data: { file: 'clip.mp4', file_size: 102400, duration: 5 } },
      { type: 'file', data: { file_id: 'f1', file_name: 'report.pdf', file_size: 4096 } },
      { type: 'poke', data: { type: '1', id: '2' } },
      { type: 'markdown', data: { content: '文档 [链接](https://docs.example.com/guide])。' } },
      { type: 'inline_keyboard', data: { rows: [{ buttons: [{ text: 'OK' }] }] } },
    ])

    expect(res.flags).toEqual({
      hasMedia: true,
      hasLink: true,
      hasForward: false,
      hasFile: true,
    })
    expect(res.mediaPlaceholders.map((m) => m.kind)).toEqual(['audio', 'video', 'file'])
    expect(res.links).toEqual([
      {
        url: 'https://docs.example.com/guide',
        domain: 'docs.example.com',
        title: null,
        desc: null,
        kind: 'url',
      },
    ])
    expect(res.segments[5]).toEqual({
      type: 'inline_keyboard',
      data: { rows: [{ buttons: [{ text: 'OK' }] }] },
    })
    expect(res.plainText).toContain('[语音]')
    expect(res.plainText).toContain('[视频]')
    expect(res.plainText).toContain('[文件: report.pdf]')
    expect(res.plainText).toContain('[戳一戳]')
  })

  it('supports CQ-code fallback parsing and entity unescaping', () => {
    const cq =
      '[CQ:reply,id=-42][CQ:at,qq=999]A &#91;B&#93; &amp; C[CQ:image,file=pic.png,summary=a&#44;b,url=https://example.com/pic.png?k=1]'
    const res = parseOneBotMessage(cq)

    expect(res.replyToMsgId).toBe('-42')
    expect(res.mentions).toEqual(['999'])
    expect(res.segments[2]).toEqual({ type: 'text', text: 'A [B] & C' })
    expect(res.segments[3]).toMatchObject({
      type: 'image',
      file: 'pic.png',
      summary: 'a,b',
      url_omitted: true,
    })
    expect(res.mediaPlaceholders[0].sourceUrl).toBe('https://example.com/pic.png?k=1')
  })
})
