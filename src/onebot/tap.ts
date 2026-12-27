import type { Context } from 'koishi'
import type { OneBotMessageEvent, OneBotNoticeEvent } from './types'

export interface OneBotTapHandlers {
  onNotice?: (bot: unknown, event: OneBotNoticeEvent) => void | Promise<void>
  onRawMessage?: (bot: unknown, event: OneBotMessageEvent) => void | Promise<void>
  onBotSent?: (bot: unknown, guildId: string, msgId: string) => void | Promise<void>
}

export interface OneBotTapLogger {
  debug?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
}

interface SocketLike {
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
}

const SKIP_PROP_KEYS = new Set([
  'ctx',
  'root',
  'parent',
  'caller',
  'bots',
  'config',
  'logger',
  'internal',
  'http',
  'server',
  'database',
  'model',
])

function isSocketLike(value: unknown): value is SocketLike {
  if (!value || typeof value !== 'object') return false
  // Skip Cordis Context/service proxies by checking WebSocket characteristics safely
  const obj = value as Record<string, unknown>
  if (typeof obj.send !== 'function' && typeof obj.readyState !== 'number') {
    return false
  }
  return (
    typeof obj.addEventListener === 'function' &&
    typeof obj.removeEventListener === 'function'
  )
}

function findSockets(bot: unknown): SocketLike[] {
  if (!bot || typeof bot !== 'object') return []
  const found = new Set<SocketLike>()
  const tryAdd = (val: unknown) => {
    try {
      if (isSocketLike(val)) {
        found.add(val)
      }
    } catch {
      // ignore throwing getter
    }
  }

  const botRec = bot as Record<PropertyKey, unknown>
  // Inspect bot.adapter (where WsClient stores socket) skipping Cordis Context properties
  let adapter: unknown
  try {
    adapter = botRec.adapter
  } catch {
    adapter = undefined
  }
  if (adapter && typeof adapter === 'object') {
    const adapterRec = adapter as Record<PropertyKey, unknown>
    try {
      tryAdd(adapterRec.socket)
    } catch {
      // ignore
    }
    for (const key of Object.getOwnPropertyNames(adapter)) {
      if (SKIP_PROP_KEYS.has(key)) continue
      try {
        tryAdd(adapterRec[key])
      } catch {
        // ignore
      }
    }
    for (const sym of Object.getOwnPropertySymbols(adapter)) {
      try {
        tryAdd(adapterRec[sym])
      } catch {
        // ignore
      }
    }
  }

  // On bot itself, ONLY inspect own Symbols (where adapter-onebot WsServer stores kSocket)
  for (const sym of Object.getOwnPropertySymbols(bot)) {
    try {
      tryAdd(botRec[sym])
    } catch {
      // ignore
    }
  }

  return Array.from(found)
}

function decodeWsPayload(data: unknown): string | null {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  }
  return null
}

function invokeSafely(
  fn: (() => void | Promise<void>) | undefined,
  logger: OneBotTapLogger,
  label: string,
): void {
  if (!fn) return
  try {
    const res = fn()
    if (res && typeof (res as Promise<void>).catch === 'function') {
      (res as Promise<void>).catch((err) => {
        logger.warn?.(`[iridium:tap] ${label} handler error:`, err)
      })
    }
  } catch (err) {
    logger.warn?.(`[iridium:tap] ${label} handler threw:`, err)
  }
}

export function attachOneBotTap(
  ctx: Context,
  handlers: OneBotTapHandlers,
  logger: OneBotTapLogger = {},
): () => void {
  const attachedSockets = new WeakSet<object>()
  const socketCleanups = new Set<() => void>()
  let disposed = false

  const attachToBot = (bot: unknown) => {
    if (disposed || !bot || typeof bot !== 'object') return
    const b = bot as { platform?: string; selfId?: string }
    if (b.platform !== 'onebot') return

    for (const socket of findSockets(bot)) {
      if (attachedSockets.has(socket)) continue
      attachedSockets.add(socket)

      const listener = (wsEvent: unknown) => {
        if (disposed) return
        const rawData =
          wsEvent && typeof wsEvent === 'object' && 'data' in wsEvent
            ? (wsEvent as { data: unknown }).data
            : wsEvent
        const text = decodeWsPayload(rawData)
        if (!text) return

        let parsed: Record<string, unknown>
        try {
          const obj = JSON.parse(text)
          if (!obj || typeof obj !== 'object' || !('post_type' in obj)) return
          parsed = obj as Record<string, unknown>
        } catch {
          return
        }

        const postType = parsed.post_type
        if (postType === 'notice') {
          invokeSafely(
            () => handlers.onNotice?.(bot, parsed as unknown as OneBotNoticeEvent),
            logger,
            'onNotice',
          )
        } else if (
          (postType === 'message' || postType === 'message_sent') &&
          parsed.message_type === 'group'
        ) {
          invokeSafely(
            () => handlers.onRawMessage?.(bot, parsed as unknown as OneBotMessageEvent),
            logger,
            'onRawMessage',
          )
        }
      }

      const cleanupSocket = () => {
        socketCleanups.delete(cleanupSocket)
        try {
          socket.removeEventListener('message', listener)
        } catch {
          // socket already closed/disposed
        }
        try {
          socket.removeEventListener('close', onClose)
        } catch {
          // socket already closed/disposed
        }
      }

      const onClose = () => {
        cleanupSocket()
      }

      socket.addEventListener('message', listener)
      socket.addEventListener('close', onClose)
      socketCleanups.add(cleanupSocket)
      logger.debug?.(`[iridium:tap] attached WebSocket tap for onebot:${b.selfId ?? 'unknown'}`)
    }
  }

  const scanAllBots = () => {
    if (disposed) return
    const bots = ctx.bots
    if (!bots) return
    for (const bot of bots) {
      attachToBot(bot)
    }
  }

  scanAllBots()

  const offBotAdded = ctx.on('bot-added', (bot) => attachToBot(bot))
  const offBotStatus = ctx.on('bot-status-updated', (bot) => attachToBot(bot))
  const offSend = ctx.on('send', (session) => {
    if (disposed || !session) return
    if (
      session.platform === 'onebot' &&
      session.guildId &&
      session.messageId &&
      !session.isDirect
    ) {
      invokeSafely(
        () => handlers.onBotSent?.(session.bot, String(session.guildId), String(session.messageId)),
        logger,
        'onBotSent',
      )
    }
  })

  return () => {
    if (disposed) return
    disposed = true
    offBotAdded()
    offBotStatus()
    offSend()
    for (const cleanup of Array.from(socketCleanups)) {
      cleanup()
    }
  }
}
