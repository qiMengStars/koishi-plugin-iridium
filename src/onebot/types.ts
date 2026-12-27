export interface OneBotSegment {
  type: string
  data: Record<string, unknown>
}

export interface OneBotSender {
  user_id?: number | string
  nickname?: string
  card?: string
  role?: string
  title?: string
  sex?: string
  age?: number
}

export interface OneBotMessageEvent {
  post_type?: 'message' | 'message_sent'
  message_type?: 'group' | 'private' | 'guild'
  sub_type?: string
  self_id?: number | string
  time: number
  message_id: number | string
  message_seq?: number | string
  real_id?: number | string
  group_id?: number | string
  group_name?: string
  user_id?: number | string
  target_id?: number | string
  sender?: OneBotSender
  message: OneBotSegment[] | string
  raw_message?: string
}

export interface OneBotForwardNode {
  self_id?: number | string
  user_id?: number | string
  time?: number
  message_id?: number | string
  message_seq?: number | string
  sender?: OneBotSender
  message?: OneBotSegment[] | string
  content?: OneBotSegment[] | string
  raw_message?: string
  // Standard CQ/OneBot nested wrapper form: { type: 'node', data: { name, uin, content, time } }
  type?: string
  data?: {
    name?: string
    nickname?: string
    uin?: number | string
    user_id?: number | string
    time?: number
    content?: OneBotSegment[] | string
    message?: OneBotSegment[] | string
  }
}

export interface OneBotEmojiLikeItem {
  emoji_id: string | number
  count?: number
}

export interface OneBotEmojiLikeNotice {
  post_type: 'notice'
  notice_type: 'group_msg_emoji_like'
  sub_type?: 'add' | 'remove' | string
  time: number
  self_id?: number | string
  group_id: number | string
  user_id?: number | string
  operator_id?: number | string
  message_id: number | string
  message_seq?: number | string
  is_add?: boolean
  likes?: OneBotEmojiLikeItem[]
}

export interface OneBotRecallNotice {
  post_type: 'notice'
  notice_type: 'group_recall'
  time: number
  self_id?: number | string
  group_id: number | string
  user_id: number | string
  operator_id: number | string
  message_id: number | string
}

export interface OneBotGroupBanNotice {
  post_type: 'notice'
  notice_type: 'group_ban'
  sub_type: 'ban' | 'lift_ban' | string
  time: number
  self_id?: number | string
  group_id: number | string
  operator_id: number | string
  user_id: number | string
  duration: number
}

export interface OneBotGroupMemberNotice {
  post_type: 'notice'
  notice_type: 'group_increase' | 'group_decrease'
  sub_type: string
  time: number
  self_id?: number | string
  group_id: number | string
  operator_id?: number | string
  user_id: number | string
}

export interface OneBotGroupAdminNotice {
  post_type: 'notice'
  notice_type: 'group_admin'
  sub_type: 'set' | 'unset' | string
  time: number
  self_id?: number | string
  group_id: number | string
  user_id: number | string
}

export interface OneBotGroupCardNotice {
  post_type: 'notice'
  notice_type: 'group_card'
  time: number
  self_id?: number | string
  group_id: number | string
  user_id: number | string
  card_new?: string
  card_old?: string
}

export interface OneBotEssenceNotice {
  post_type: 'notice'
  notice_type: 'essence'
  sub_type: 'add' | 'delete' | string
  time: number
  self_id?: number | string
  group_id: number | string
  user_id?: number | string
  sender_id?: number | string
  operator_id?: number | string
  message_id: number | string
  message_seq?: number | string
}

export interface OneBotNotifyNotice {
  post_type: 'notice'
  notice_type: 'notify'
  sub_type: string
  time: number
  self_id?: number | string
  group_id?: number | string
  user_id?: number | string
  target_id?: number | string
  title?: string
  honor_type?: string
}

export interface OneBotGroupUploadNotice {
  post_type: 'notice'
  notice_type: 'group_upload'
  time: number
  self_id?: number | string
  group_id: number | string
  user_id: number | string
  file?: {
    id?: string
    name?: string
    size?: number
    busid?: number
    url?: string
  }
}

export type OneBotNoticeEvent =
  | OneBotEmojiLikeNotice
  | OneBotRecallNotice
  | OneBotGroupBanNotice
  | OneBotGroupMemberNotice
  | OneBotGroupAdminNotice
  | OneBotGroupCardNotice
  | OneBotEssenceNotice
  | OneBotNotifyNotice
  | OneBotGroupUploadNotice
  | ({ post_type: 'notice'; notice_type: string; time?: number; group_id?: number | string } & Record<string, unknown>)

export interface OneBotApiResponse<T = unknown> {
  status: string
  retcode: number
  data: T
  message?: string
  wording?: string
}

export interface OneBotRawRequester {
  _request(action: string, params?: Record<string, unknown>): Promise<OneBotApiResponse<unknown> | unknown>
}
