import type { OneBotForwardNode, OneBotMessageEvent, OneBotRawRequester } from './types'

export interface OneBotBotLike {
  internal?: OneBotRawRequester
  selfId?: string | number
}

export class OneBotApiError extends Error {
  readonly action: string
  readonly retcode?: number
  readonly response?: unknown

  constructor(action: string, message: string, retcode?: number, response?: unknown) {
    super(
      retcode !== undefined
        ? `OneBot API "${action}" failed (retcode=${retcode}): ${message}`
        : `OneBot API "${action}" failed: ${message}`,
    )
    this.name = 'OneBotApiError'
    this.action = action
    this.retcode = retcode
    this.response = response
  }
}

export function unwrapResponse<T = unknown>(res: unknown, action = 'unknown'): T {
  if (res !== null && typeof res === 'object') {
    const obj = res as Record<string, unknown>
    const hasEnvelope = 'retcode' in obj || 'status' in obj
    if (hasEnvelope) {
      const status = typeof obj.status === 'string' ? obj.status : undefined
      const retcode = typeof obj.retcode === 'number' ? obj.retcode : undefined
      const failed = status === 'failed' || (retcode !== undefined && retcode !== 0)
      if (failed) {
        const msg =
          (typeof obj.wording === 'string' && obj.wording) ||
          (typeof obj.message === 'string' && obj.message) ||
          (typeof obj.msg === 'string' && obj.msg) ||
          (status ? `status=${status}` : 'unknown error')
        throw new OneBotApiError(action, msg, retcode, res)
      }
      if ('data' in obj) {
        return obj.data as T
      }
    }
  }
  return res as T
}

function toSafeIntOrString(value: string | number): string | number {
  if (typeof value === 'number') return value
  const trimmed = value.trim()
  if (/^-?\d+$/.test(trimmed)) {
    const num = Number(trimmed)
    if (Number.isSafeInteger(num)) return num
  }
  return value
}

export class OneBotClient {
  constructor(private readonly bot: OneBotBotLike) {}

  private async request<T>(action: string, params?: Record<string, unknown>): Promise<T> {
    const requester = this.bot?.internal
    if (!requester || typeof requester._request !== 'function') {
      throw new OneBotApiError(action, 'bot.internal._request is not available')
    }
    const raw = await requester._request(action, params)
    return unwrapResponse<T>(raw, action)
  }

  async getMsg(msgId: string | number): Promise<OneBotMessageEvent> {
    return this.request<OneBotMessageEvent>('get_msg', {
      message_id: toSafeIntOrString(msgId),
    })
  }

  async getForwardMsg(forwardId: string): Promise<OneBotForwardNode[]> {
    const data = await this.request<unknown>('get_forward_msg', {
      id: forwardId,
      message_id: forwardId,
    })
    if (Array.isArray(data)) return data as OneBotForwardNode[]
    if (data && typeof data === 'object') {
      const obj = data as Record<string, unknown>
      if (Array.isArray(obj.messages)) return obj.messages as OneBotForwardNode[]
      if (Array.isArray(obj.nodes)) return obj.nodes as OneBotForwardNode[]
    }
    return []
  }

  async getGroupMsgHistory(
    groupId: string,
    options?: { messageSeq?: number; count?: number },
  ): Promise<{ messages: OneBotMessageEvent[] }> {
    const params: Record<string, unknown> = {
      group_id: toSafeIntOrString(groupId),
    }
    if (options?.messageSeq !== undefined) params.message_seq = options.messageSeq
    if (options?.count !== undefined) params.count = options.count

    const data = await this.request<unknown>('get_group_msg_history', params)
    if (Array.isArray(data)) return { messages: data as OneBotMessageEvent[] }
    if (data && typeof data === 'object') {
      const obj = data as Record<string, unknown>
      if (Array.isArray(obj.messages)) return { messages: obj.messages as OneBotMessageEvent[] }
    }
    return { messages: [] }
  }

  async fetchEmojiLike(
    msgId: string | number,
    emojiId: string,
    emojiType?: string,
  ): Promise<unknown> {
    const params: Record<string, unknown> = {
      message_id: toSafeIntOrString(msgId),
      emoji_id: emojiId,
    }
    if (emojiType !== undefined) params.emoji_type = emojiType
    return this.request<unknown>('fetch_emoji_like', params)
  }

  async getGroupList(): Promise<Array<Record<string, unknown>>> {
    const data = await this.request<unknown>('get_group_list')
    return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : []
  }

  async getGroupMemberInfo(groupId: string, userId: string): Promise<Record<string, unknown>> {
    const data = await this.request<unknown>('get_group_member_info', {
      group_id: toSafeIntOrString(groupId),
      user_id: toSafeIntOrString(userId),
      no_cache: false,
    })
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  }

  async getRecord(file: string, outFormat?: string): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { file }
    if (outFormat) params.out_format = outFormat
    const data = await this.request<unknown>('get_record', params)
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  }
}
