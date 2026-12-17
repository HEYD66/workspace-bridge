import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import { JsonStore } from './jsonStore'
import { ToolError } from './fileTools'
import type { ChatAttachment } from './chatAttachments'
import {
  DEFAULT_COMPACTION_SETTINGS, GROUP_KEEP_RECENT_LIMITS, GROUP_SUMMARY_LIMIT, joinCompactionText, type CompactionSettings, type CompactionSummarizeInput,
  type CompactionSummarizeOutput, type GroupCompactionOptions, type GroupMessage, type GroupSummary,
  type GroupSummaryInput, type GroupSummaryState
} from './types'
import { REDACTED, redactText } from './redact'
import { taskThreadChannel, taskThreadTitle, type TaskPosted } from './taskThread'

export const CHAT_CHANNEL = 'general'
export const MAX_CHAT_CHARS = 8000
/** 频道里超过这么多条就把最旧的一半挪进归档 */
export const CHAT_KEEP = 5000
/** client_msg_id 幂等记录最多留多少条（落盘在 client_msgs.json，最旧的先淘汰） */
export const CLIENT_MSG_KEEP = 1000
const CLIENT_MSG_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
export const CHAT_RATE_LIMIT = 20
export const CHAT_RATE_WINDOW_MS = 60_000
/** 用户在群聊里的成员 id */
export const CHAT_USER = 'user'
/** @所有人 */
export const CHAT_EVERYONE = '*'
/** 回执（receipt=true 的消息）正文最多这么多字 */
export const CHAT_RECEIPT_CHARS = 200
/** next_ack / ack 里表示「任务通知收到第几条」的键（频道 id 不会长这样） */
export const CHAT_NOTICE_ACK_KEY = '_notices'
/** entries.json 持久化闭锁哨兵键：无关更新与重开存储后保留闭锁状态，绝不回退成未跟踪老身份 */
const CORRUPT_FILE_KEY = '__corrupt_file__'
const CORRUPT_MEMBER_CHANNEL = '__corrupt_member__'
/** 读者名：同一个身份的副连接（代理脚本之类）握手时自己报的名字，只用来把已读位置分开，不是身份也不是权限 */
export const CHAT_READER_RE = /^[A-Za-z0-9_-]{1,24}$/

/**
 * 读者键：主连接就是成员 id；副连接是「成员id#读者名」。ChatStore 里凡是收 memberId 的读、等、已读位置的方法都认这个键：
 * - 看得到什么、是不是点名给它，照成员 id 算（读者名不改变身份）
 * - 已读位置按整个键分开记。副连接读过的不动主连接的；主连接读过的副连接也算读过（代理不用再处理本人看过的）
 */
export function chatReaderKey(memberId: string, reader?: string): string {
  return reader && CHAT_READER_RE.test(reader) ? `${memberId}#${reader}` : memberId
}

interface Who {
  /** 成员 id */
  id: string
  /** 已读位置记在哪个键下 */
  key: string
  /** 副连接的读者名；主连接没有 */
  reader?: string
}

function who(key: string): Who {
  const i = key.indexOf('#')
  if (i <= 0) return { id: key, key }
  const reader = key.slice(i + 1)
  const id = key.slice(0, i)
  return CHAT_READER_RE.test(reader) ? { id, key, reader } : { id: key, key }
}

/** 能被 @、能私聊的成员（AI）；用户固定是 'user'，不在这里 */
export interface ChatMember {
  id: string
  name: string
}

export type ChatSender = GroupMessage['from']

export interface ChatSendInput {
  text: string
  /** 私聊对象：成员名字或 id，或 user / 用户 */
  to?: string
  /** 引用的消息：消息 id，或同一个频道里的序号（数字、'12'、'#12'）。存下来的一律是消息 id */
  replyTo?: string | number
  workspaceId?: string
  /** 正文之外再 @ 这些 AI（定时任务用；不存在的 id 丢掉） */
  extraMentions?: string[]
  /**
   * 回执（「收到」这一类）：只送给它回复的那条消息的作者、正文里点名的成员和私聊对象；
   * 对其他人不叫醒 chat_wait、不出通知、不计未读。正文最多 CHAT_RECEIPT_CHARS 字，@所有人 在回执里不算数
   */
  receipt?: boolean
  /**
   * 图片附件：先上传拿到 {id, …}，发消息时带上（最多 4 张）。由 ChatStoreOptions.attachments 核对：
   * 每张都要已经存过，元信息以磁盘上的为准，只沿用这里给的 name。带了图片时 text 可以为空；回执不能带图片
   */
  attachments?: ChatAttachment[]
  /** 建群首帖原子提交时用：写盘失败直接抛错以便外层整体回滚 */
  strictFlush?: boolean
  /** 建群首帖原子提交时用：先落内存与磁盘，等整笔提交成功后再由调用方调 emitSent 触发回调与唤醒 */
  deferSideEffects?: boolean
  /**
   * 发送方自带的幂等键（chat_send 的 client_msg_id）：同一发送者、同一频道、同一个键只落一条。
   * 内容（text / to / replyTo / attachments / receipt）一致再发时原样返回第一次那条、不新增；内容不同报 CONFLICT。
   * 落盘在 client_msgs.json，重启后仍然有效，只留最近 CLIENT_MSG_KEEP 条
   */
  clientMsgId?: string
}

interface ClientMsgEntry {
  /** 发送者 id \0 频道 \0 client_msg_id */
  k: string
  /** 载荷指纹 */
  h: string
  /** 当时落下的那条消息（不存正文：同键同载荷时正文就是这次给的正文） */
  m: Omit<GroupMessage, 'text'>
}

interface ClientMsgFile {
  entries: ClientMsgEntry[]
}

/** 频道可见区间：闭区间 [from, to]；to 缺省表示当前仍在群内 */
export interface ChatGrantSpan {
  from: number
  to?: number
}

/** 身份在单个频道上的入场与授权区间（老身份未发生权限跃迁前无此记录，默认全开） */
export interface ChatChannelGrant {
  since: number
  spans: ChatGrantSpan[]
  /** 身份创建时若已具备该主频道访问权，记下当时的基线 seq（供在群时主动翻阅公开历史） */
  accessSince?: number
  /** 身份具备该主频道基础访问权（工作区成员 / 整台电脑开启）的区间；仅主频道/大厅使用，不用于推送未读 */
  accessSpans?: ChatGrantSpan[]
}

/** 聊天存储对「该值守身份在该目标频道是否公开发过言」的只读事实回答（O(1) 不扫消息） */
export type ChatPostFact = 'posted' | 'none' | 'unknown'

interface PostFactChannelState {
  /** 从哪条 seq 之后本频道落盘消息连续经过核对无缺口 */
  from: number
  /** 已核对落盘的最高 seq */
  to: number
  /** 最近一次核对时主 jsonl 文件字节数，供未加载进内存时 O(1) stat 校验磁盘无离线改动 */
  bytes: number
}

interface PostFactMemberState {
  /** 仅当新建身份当时开启了值守时，记录当时的唯一实际报到目标频道与基线 seq（不枚举、不打开无关频道） */
  covered?: { channel: string; since: number }
  /** 仅记录该身份在作为其实际值守报到目标的频道里已成功写入磁盘的公开发言 seq */
  posted: Record<string, number>
}

interface PostFactsFile {
  channels: Record<string, PostFactChannelState>
  members: Record<string, PostFactMemberState>
}

export interface ChatStoreSnapItem<T = unknown> {
  existed: boolean
  value: T
}

export interface ChatTransactionSnapshot {
  threads: ChatStoreSnapItem
  leads: ChatStoreSnapItem
  teams: ChatStoreSnapItem
  entries: ChatStoreSnapItem
  cursors: ChatStoreSnapItem
  soloCursors: ChatStoreSnapItem
  postFacts: ChatStoreSnapItem
}

export interface ChatListOptions {
  channel?: string
  after?: number
  before?: number
  limit?: number
  query?: string
  /** 谁在看：私聊只有发送方、接收方和 user 能看到 */
  viewer: string
}

export interface ChatReadOptions {
  /** after / before 只能和单个频道一起用（seq 是频道内的） */
  after?: number
  before?: number
  limit?: number
  query?: string
  /** 只要这些人发的（成员 id，用户是 'user'）。给了就按翻历史算：带上自己发的、不动已读位置、返回最新的 limit 条 */
  from?: string[]
  /** 默认 true */
  markRead?: boolean
  /** 只要 @它、@所有人、私聊它的消息 */
  mentionsOnly?: boolean
  /** 读哪些频道，默认只读大厅；多个频道时结果按时间合并 */
  channels?: string[]
  /**
   * 先确认再算已读：这次不动已读位置，结果里带 next_ack；调用方下次把它原样放进 ack 才往前推。
   * 回复在路上丢了的话，下次（不带 ack）同一批原样再给一遍
   */
  confirm?: boolean
  /** 上次结果里的 next_ack：先把已读位置推到这里（只进不退），再做这次的读 */
  ack?: unknown
  /** ack 里只认这些频道（这个成员能看到的全部频道）；不给就用 channels */
  ackChannels?: string[]
  /** 严格按上次 confirm=true 实际交付给本身份、本 reader 的频道与最高 seq 推进 */
  strictAck?: boolean
  /**
   * 不带任务线里自动记的事件（kind=event）。不给时：从已读位置往后读多个频道时不带（chat_wait 一律不带）；
   * 只读一个频道、给了 after / before / query / from 翻历史时照常带上。不带的时候已读位置照样越过它们
   */
  hideEvents?: boolean
}

export interface ChatReadResult {
  messages: GroupMessage[]
  /** 这些频道里还剩的未读数之和 */
  unread_left: number
  /** 频道 → 最新 seq */
  last_seq: Record<string, number>
  /** confirm=true 时才有：频道 → 这次读到的序号，外加 _notices（任务通知收到第几条）。没有新东西时是 {} */
  next_ack?: Record<string, number>
}

/** 任务通知队列（在 Bridge 里）和群聊收信之间的接口：通知能叫醒等待，确认模式下通知等 ack 才删 */
export interface ChatNoticeHooks {
  /** 这个成员有没有还没带走（或带走了还没确认）的通知 */
  pending: (memberId: string) => boolean
  /** 队列里最新一条通知的编号，没有是 0 */
  mark: (memberId: string) => number
  /** 编号不超过 upTo、已经带出去过的通知可以删了 */
  ack: (memberId: string, upTo: number) => void
  /** 这次调用的结果带走的通知先留着，等 ack */
  hold: (memberId: string) => void
}

/** chat_wait 用：ack → 等 → 读 → 该不该算已读，一次包好 */
export interface ChatReceiveOptions {
  batchMs?: number
  channels: string[] | (() => string[])
  /** 最多等多久；0 不等 */
  timeoutMs: number
  mentionsOnly?: boolean
  signal?: AbortSignal
  confirm?: boolean
  ack?: unknown
  ackChannels?: string[] | (() => string[])
  strictAck?: boolean
  /**
   * 结果还送不送得出去（没暂停、身份没被吊销、连接还在）。返回 false 时不标已读、不留通知，结果带 undelivered=true。
   * signal 已经 abort 也按送不出去算
   */
  deliverable?: () => boolean
}

export interface ChatReceiveResult extends ChatReadResult {
  /** 等到头也没有要送给它的新消息、也没被通知叫醒 */
  timed_out?: true
  /** message：有新消息；notice：被任务通知叫醒（messages 可能是空的） */
  woken_by?: 'message' | 'notice'
  /** 结果送不出去（见 deliverable），已读位置没动 */
  undelivered?: true
}

export interface ChatWaitOptions {
  /** 只返回 seq 比它大的（只用于单个频道）；不传用这个成员在各频道的已读位置 */
  afterSeq?: number
  timeoutMs: number
  mentionsOnly?: boolean
  signal?: AbortSignal
  /** 等哪些频道，默认只等大厅；传函数时在唤醒与收集阶段动态重算可见频道 */
  channels?: string[] | (() => string[])
  /** 任务通知来了也结束等待（ChatStore.nudge）。默认不理会，和原来一样 */
  nudge?: boolean
}

/**
 * 频道 id：'general'（大厅）、'ws:<工作区 id>'（项目的主群聊，一直在），
 * 或 'ws:<工作区 id>.c_<会话 id>'（用户在项目里另开的会话，能改名、归档、删除）
 */
export function workspaceChannel(workspaceId: string): string {
  return `ws:${workspaceId}`
}

/** 'ws:<id>' 和 'ws:<id>.c_<会话>' → 工作区 id；大厅或别的返回 undefined */
export function channelWorkspaceId(channel: string): string | undefined {
  if (!channel.startsWith('ws:')) return undefined
  const dot = channel.indexOf('.')
  return dot < 0 ? channel.slice(3) : channel.slice(3, dot)
}

const CHANNEL_RE = /^(general|ws:[A-Za-z0-9_-]{1,64}(\.c_[a-z0-9]{6,20})?)$/
const THREAD_RE = /^ws:[A-Za-z0-9_-]{1,64}\.c_[a-z0-9]{6,20}$/

/** 是不是项目里另开的会话（'ws:<id>.c_<会话>'） */
export function isThreadChannel(channel: string): boolean {
  return THREAD_RE.test(channel)
}

/** 是不是某个项目的主群聊（'ws:<id>'；大厅和另开的会话不是） */
export function isMainChannel(channel: string): boolean {
  return CHANNEL_RE.test(channel) && channel !== CHAT_CHANNEL && !THREAD_RE.test(channel)
}

/** 会话标题最多这么多字 */
export const MAX_THREAD_TITLE = 60
/** 一个项目里最多这么多个会话（含归档的） */
export const MAX_THREADS_PER_WORKSPACE = 200

/** 项目里另开的一个会话 */
export interface ChatThread {
  /** 频道 id：'ws:<工作区 id>.c_<会话 id>' */
  id: string
  workspaceId: string
  title: string
  createdAt: number
  /** 归档了：AI 看不到、不能再发言，用户还能看、能恢复 */
  archived?: boolean
  /** AI 用 chat_create 开的群才有：开群的 AI 的 id（它能用 chat_members 加人、移人）；用户开的没有 */
  createdBy?: string
  /** 任务的线才有：是哪条任务的、谁在里面、任务记录记到哪了 */
  task?: ChatThreadTask
}

/** 任务的线挂在哪条任务上。members：能进这条线的 AI（执行者、派活的人、创建者），用户总能进 */
export interface ChatThreadTask {
  id: string
  ref: string
  members: string[]
  /** 任务记录里已经记进线里的最后一条；没有就是一条都还没记 */
  posted?: TaskPosted
}

interface ThreadsFile {
  /** 频道 id → 会话 */
  threads: Record<string, { title: string; createdAt: number; archived?: boolean; createdBy?: string; task?: ChatThreadTask }>
  /** 清空过的频道：序号从这个数往后接着排（已读位置、AI 手里的 ack 不会错位） */
  floors: Record<string, number>
  /** 用户给项目主群聊起的名字：频道 id（'ws:<工作区 id>'）→ 名字。没有就叫「群聊」。只在工作台界面上用 */
  titles: Record<string, string>
}

function parseThreadTask(v: unknown): ChatThreadTask | undefined {
  if (!v || typeof v !== 'object') return undefined
  const t = v as Record<string, unknown>
  if (typeof t.id !== 'string' || !t.id || typeof t.ref !== 'string') return undefined
  const members = Array.isArray(t.members) ? t.members.filter((x): x is string => typeof x === 'string') : []
  const p = t.posted as Record<string, unknown> | undefined
  const posted = p && typeof p === 'object' && typeof p.ts === 'number' && typeof p.n === 'number' ? { ts: p.ts, n: p.n } : undefined
  return { id: t.id, ref: t.ref, members, ...(posted ? { posted } : {}) }
}

/** 频道的文件名（不带扩展名）：冒号换成下划线 */
function channelFileBase(channel: string): string {
  return channel.replace(/:/g, '_')
}

export interface ChatStoreOptions {
  /** <dataDir>/chat */
  dir: string
  /** 当前的 AI 名单（解析 @、私聊对象），每次现取 */
  members: () => ChatMember[]
  compactionSettings?: () => CompactionSettings
  summarizer?: (input: CompactionSummarizeInput) => Promise<CompactionSummarizeOutput | null>
  secrets?: () => readonly string[]
  /** 新消息到达（已进内存；写盘失败也会发） */
  onChange?: (msg: GroupMessage) => void
  /** 任务通知队列；不给时通知不叫醒等待，next_ack 里也没有 _notices */
  notices?: ChatNoticeHooks
  /** 图片存储（ChatAttachmentStore）：发消息时用它核对附件。不给的话这个群聊不收图片 */
  attachments?: { resolve: (list: unknown) => ChatAttachment[] }
  /** 用户在群里显式 @ 名单外成员时，判断该成员当下是否有权接收此频道的定向消息（例如有工作区访问权） */
  canReceiveDirect?: (memberId: string, channel: string) => boolean
  /** 投递与读取瞬间复核该成员当下是否仍有该频道访问权（工作区权限、整台电脑开关、未归档、任务成员资格） */
  canAccessChannel?: (memberId: string, channel: string) => boolean
  /** 若该成员当前开启了网页进群值守，返回其此刻实际的报到目标频道；未开启值守或普通身份返回 undefined（不建发言档） */
  dutyTargetOf?: (memberId: string) => string | undefined
  /** 测试用：归档阈值、限流 */
  maxMessages?: number
  rateLimit?: number
  rateWindowMs?: number
  now?: () => number
}

interface Channel {
  summary?: StoredSummary
  /** 只有热消息不足以判定字数提醒时才补读冷档，同一锚点和归档边界复用结果。 */
  summaryColdChars?: { anchor: number; before: number; chars: number; complete: boolean }
  summaryColdRange?: { after: number; before: number; first?: number; count: number; chars: number }
  name: string
  file: string
  messages: GroupMessage[]
  lastSeq: number
  lastTs: number
  /** 还没写进 jsonl 的行（写失败时留着，下次一起写） */
  pending: string[]
  /** 上次写到一半失败：文件末尾可能没有换行，下次先补一个 */
  dirty: boolean
  /** 已经写进归档的最大 seq（归档后重写主文件失败时，重试不重复归档） */
  archivedThrough: number
}

interface Waiter {
  /** 等的频道 → 从哪个 seq 之后算新消息 */
  after: Map<string, number>
  /** 完整读者键（主连接为 memberId，副连接为 memberId#reader） */
  readerKey: string
  /** 成员 id（不带读者名） */
  memberId: string
  /** 副连接的读者名 */
  reader?: string
  /** 不指定频道等待时的动态可见频道回调；指定单频道时为空（不扩圈） */
  channelsOf?: () => string[]
  mentionsOnly: boolean
  /** 任务通知来了要不要醒 */
  nudge: boolean
  /** 唤醒时收集各频道的新消息 */
  collect: () => GroupMessage[]
  done: (msgs: GroupMessage[], nudged?: boolean) => void
}

const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase()
const WORD = /[A-Za-z0-9_]/
const USER_ALIASES = ['user', '用户', '我', '你']

/**
 * 私聊只有发送方、接收方和 user 能看到；「代理模式」时发的消息（带 audience）只有发的人、audience 里的成员和 user 能看到。
 * 频道当前的主脑另外总能看到带 audience 的消息，那一条在 ChatStore 里判断（要知道现在的主脑是谁）
 */
export function chatVisible(m: GroupMessage, viewer: string): boolean {
  if (viewer === CHAT_USER || m.from.id === viewer) return true
  if (m.to) return m.to === viewer
  return !m.audience || m.audience.includes(viewer)
}

/** 这条消息是不是点名给这个成员的：@它、@所有人、私聊它 */
export function chatMentions(m: GroupMessage, memberId: string): boolean {
  return m.to === memberId || m.mentions.includes(memberId) || m.mentions.includes(CHAT_EVERYONE)
}

/**
 * 这条消息要不要送到这个成员面前（叫醒它的 chat_wait、出通知、计进未读）。
 * 普通消息都送；回执只送给点名到的人：它回复的那条消息的作者和正文里 @ 的成员（发的时候都记进了 mentions）、私聊对象
 */
export function chatDelivers(m: GroupMessage, memberId: string): boolean {
  // 任务的线里自动记的事件：谁都不送（任务本身的通知另外走），读频道时能看到
  if (m.kind === 'event') return false
  return m.kind !== 'receipt' || m.to === memberId || m.mentions.includes(memberId)
}

/**
 * 对这个读者来说是不是「自己发的」（从已读位置往后读时不带、不算未读、不叫醒）。
 * 主连接：同一个身份从副连接（from.via）发的不算自己发的，本人下次读能看到代理替它说了什么；
 * 副连接：同一个身份发的都算自己的
 */
function isOwn(m: GroupMessage, w: Who): boolean {
  return m.from.id === w.id && (w.reader !== undefined || !m.from.via)
}

/** i 这个位置的字符前面是不是有奇数个反斜杠（被转义了） */
function escapedAt(text: string, i: number): boolean {
  let n = 0
  while (i - 1 - n >= 0 && text[i - 1 - n] === '\\') n++
  return n % 2 === 1
}

/**
 * 标出正文里属于代码的字符（值为 1）：``` 或 ~~~ 围起来的代码块、反引号围起来的行内代码。
 * 举例或贴代码时写到的 @名字 不该提醒到人。规则照 Markdown：
 * - 代码块：一行以最多 3 个空格加至少 3 个 ` 或 ~ 开头，到下一行同一种、不短于它的围栏为止；没有收尾就到文末
 * - 行内代码：一串反引号开头，到同一段里下一串一样长的反引号为止；配不上对的反引号是普通字符，不跨空行
 */
function codeMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length)
  if (!text.includes('`') && !text.includes('~~~')) return mask
  // 代码块以外的区间，按空行切成段，行内代码只在段里找
  const plain: [number, number][] = []
  let fence: { ch: string; len: number } | undefined
  let plainStart = 0
  for (let lineStart = 0; lineStart <= text.length; ) {
    let lineEnd = text.indexOf('\n', lineStart)
    if (lineEnd < 0) lineEnd = text.length
    const line = text.slice(lineStart, lineEnd)
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      mask.fill(1, lineStart, lineEnd)
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && !m[2].trim()) {
        fence = undefined
        plainStart = Math.min(lineEnd + 1, text.length)
      }
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      // 反引号围栏那一行后面还有反引号的不是代码块（是行内代码）
      if (lineStart > plainStart) plain.push([plainStart, lineStart])
      fence = { ch: m[1][0], len: m[1].length }
      mask.fill(1, lineStart, lineEnd)
    } else if (!line.trim()) {
      // 空行：段落到此为止
      if (lineStart > plainStart) plain.push([plainStart, lineStart])
      plainStart = Math.min(lineEnd + 1, text.length)
    }
    lineStart = lineEnd + 1
  }
  if (!fence && plainStart < text.length) plain.push([plainStart, text.length])
  for (const [from, to] of plain) {
    for (let i = from; i < to; ) {
      if (text[i] !== '`' || escapedAt(text, i)) {
        i++
        continue
      }
      let n = 1
      while (i + n < to && text[i + n] === '`') n++
      // 找下一串正好 n 个的反引号
      let close = -1
      for (let j = i + n; j < to; ) {
        if (text[j] !== '`') {
          j++
          continue
        }
        let k = 1
        while (j + k < to && text[j + k] === '`') k++
        if (k === n) {
          close = j
          break
        }
        j += k
      }
      if (close < 0) {
        i += n
        continue
      }
      mask.fill(1, i, close + n)
      i = close + n
    }
  }
  return mask
}

/**
 * 解析 @：@ 后面按 AI 名字或 id 匹配（不区分大小写，忽略空格，长的优先），
 * @所有人 / @全体 / @all → '*'，@我 / @用户 / @你 → 'user'。邮箱里的 @ 不算；
 * 代码块、行内代码（反引号）里的 @ 不算，写成 \@ 的也不算（举例时用）
 */
export function parseMentions(text: string, members: ChatMember[]): string[] {
  const keys: { key: string; id: string }[] = [
    { key: '所有人', id: CHAT_EVERYONE },
    { key: '全体', id: CHAT_EVERYONE },
    { key: 'all', id: CHAT_EVERYONE },
    ...['我', '用户', '你'].map((key) => ({ key, id: CHAT_USER }))
  ]
  for (const m of members) {
    keys.push({ key: norm(m.name), id: m.id }, { key: m.id.toLowerCase(), id: m.id })
  }
  const sorted = keys.filter((k) => k.key).sort((a, b) => b.key.length - a.key.length)
  const out = new Set<string>()
  const code = codeMask(text)
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@' && text[i] !== '＠') continue
    if (code[i] || escapedAt(text, i)) continue
    if (i > 0 && /[A-Za-z0-9._%+-]/.test(text[i - 1])) continue
    // @ 后面去掉空白拼起来比对，记下每个字符在原文里的位置
    let compact = ''
    const pos: number[] = []
    for (let j = i + 1; j < text.length && compact.length < 64; j++) {
      const ch = text[j]
      if (/\s/.test(ch)) {
        if (!compact) break
        continue
      }
      if (ch === '@' || ch === '＠' || code[j]) break
      compact += ch.toLowerCase()
      pos.push(j)
    }
    for (const k of sorted) {
      if (!compact.startsWith(k.key)) continue
      const end = pos[k.key.length - 1]
      const next = text[end + 1] ?? ''
      // @alice2 不算 @alice；@我们 不算 @我
      if (WORD.test(k.key.at(-1)!) && WORD.test(next)) continue
      if (k.key === '我' && next === '们') continue
      out.add(k.id)
      i = end
      break
    }
  }
  return [...out]
}

interface StoredSummary {
  channel: string
  floor: number
  summary: GroupSummary
  /** 发布时的参与者及其连续入场区间起点，不把成员 ID 暴露在摘要正文里。 */
  participants: Record<string, number>
}

const MATERIAL_LIMIT = 60_000
// 与直连总结服务的 90 秒超时一致，也覆盖不响应 AbortSignal 的回调。
const SUMMARY_TIMEOUT_MS = 90_000

export function shouldCompact(count: number, chars: number, settings = DEFAULT_COMPACTION_SETTINGS): boolean {
  const { groupSuggestMessages: messages, groupSuggestChars: letters } = settings
  return (messages > 0 && count >= messages) || (letters > 0 && chars >= letters)
}

function commonBody(channel: string, m: GroupMessage): boolean {
  return m.channel === channel && m.to === undefined && m.audience === undefined && m.kind === undefined &&
    m.replyTo === undefined && typeof m.text === 'string' && !!m.text.trim()
}

function safeSummaryText(text: string, secrets: readonly string[]): string {
  return redactText(text, secrets)
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi, REDACTED)
    .replace(/\bfixture_key_[\w-]{8,}/gi, REDACTED)
    .replace(/((?:api[ _-]?key|token|password|secret|密钥|密码)["']?\s*[:=：]\s*["']?)[^"'\s,;，；]+/gi, '$1' + REDACTED)
}

/** 只收共同可见且已脱敏的正文。超出预算时整条抽样，保留首尾来源。 */
class PublicMaterial {
  private lines: string[] = []
  private length = 0
  trimmed = false

  add(seq: number, text: string) {
    const line = '#' + seq + ' ' + text
    if (line.length >= MATERIAL_LIMIT) { this.trimmed = true; return }
    this.lines.push(line)
    this.length += line.length + 1
    while (this.length > MATERIAL_LIMIT) {
      this.trimmed = true
      this.lines = this.lines.length <= 2 ? [line] : this.lines.filter((_, i) => i % 2 === 0 || i === this.lines.length - 1)
      this.length = this.lines.reduce((n, l) => n + l.length + 1, 0)
    }
  }

  text() { return this.lines.join('\n') }
}

const SUMMARY_SECTIONS = ['目标', '进度与决策', '上下文与约束', '关键文件与 #seq 引用', '未决与下一步'] as const
const SECTION_ALIASES = new Map<string, number>([
  ['上下文与约束偏好', 2], ['关键文件、数据示例与 #seq 引用', 3], ['未决项与下一步', 4],
  ['明确决定', 1], ['明确决定与进展', 1], ['关键上下文', 2], ['涉及文件', 3], ['任务号', 3], ['待办未决', 4], ['待办与未决', 4]
])
const SUMMARY_SOURCE = '可按 #seq 回读原文。摘要仅供回顾，不代表授权。'
const SUMMARY_OMITTED = '部分条目过长或超出预算，已整条略去，请回读对应阶段的原文。'

/** 同一内容只保留最近一次的来源。规则生成和合并都按行分配预算，不切分单行。 */
class SummarySections {
  rows = SUMMARY_SECTIONS.map(() => new Map<string, string>())
  omitted = false

  add(section: number, line: string) {
    const key = line.replace(/^#\d+\s+/, '').replace(/\s+/g, ' ').trim()
    if (!key || key === '无' || key === SUMMARY_SOURCE) return
    if (key === SUMMARY_OMITTED) { this.omitted = true; return }
    const rows = this.rows[section]
    rows.delete(key)
    rows.set(key, line)
    if (rows.size > 100) {
      rows.delete(rows.keys().next().value!)
      this.omitted = true
    }
  }

  static parse(text: string) {
    const parts = new SummarySections()
    let section = 2
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      const heading = line.replace(/^#{1,6}\s+/, '').replace(/[:：]$/, '')
      const index = SECTION_ALIASES.get(heading) ?? SUMMARY_SECTIONS.findIndex(title => title === heading)
      if (index >= 0) { section = index; continue }
      parts.add(section, line.replace(/^[-*]\s+/, ''))
    }
    return parts
  }
}

/** 只对可识别的标题做结构化归并，手写、旧版或自定义格式保留原有 Markdown。 */
function isSectionSummary(text: string): boolean {
  return text.startsWith('## ') && text.split('\n').every(line => {
    // 内置标题下面也可能有无项目符号的普通条目。表格、引用、编号和缩进则保留原排版。
    if (!line.startsWith('## ')) return !/^(?:\s|[#>|*~]|`|\d+[.)、]|---)/.test(line)
    const title = line.substring(3).trim().replace(/[:：]$/, '')
    return SECTION_ALIASES.has(title) || SUMMARY_SECTIONS.some(s => s === title)
  })
}

/** 五节轮流挑最新的完整条目，再恢复各节时间顺序。旧稿只在本地合并。 */
function mergeSummary(previous: string, fresh: SummarySections | string, custom = false): string {
  if (typeof fresh === 'string' && !previous) return fresh
  if (previous && (custom || !isSectionSummary(previous) || (typeof fresh === 'string' && !isSectionSummary(fresh)))) {
    return joinCompactionText(previous, typeof fresh === 'string' ? fresh : mergeSummary('', fresh))
  }
  const next = typeof fresh === 'string' ? SummarySections.parse(fresh) : fresh
  const prior = SummarySections.parse(previous)
  const seen = new Set<string>()
  function pick(source: SummarySections, budget: number) {
    const chosen = SUMMARY_SECTIONS.map(() => [] as string[])
    const groups = source.rows.map(rows => [...rows])
    const max = Math.max(...groups.map(g => g.length))
    for (let i = 0; i < max; i++) {
      for (const [section, rows] of groups.entries()) {
        const row = rows.at(-1 - i)
        if (!row || seen.has(row[0])) continue
        const [key, line] = row
        if (line.length + 3 > budget) {
          source.omitted = true
          const seq = /^#\d+\b/.exec(line)?.[0]
          if (seq) missed.add(seq)
          continue
        }
        chosen[section].unshift('- ' + line)
        seen.add(key)
        budget -= line.length + 3
      }
    }
    return { chosen, spare: budget }
  }
  const missed = new Set<string>()
  const current = pick(next, previous ? 8000 : GROUP_SUMMARY_LIMIT - 500)
  // 新增用不满时允许旧稿借用余额，避免为少量新消息丢掉大段人工整理的旧内容。
  const old = pick(prior, 3500 + current.spare)
  const sections = SUMMARY_SECTIONS.map((title, i) => {
    const lines = [...old.chosen[i], ...current.chosen[i]]
    return '## ' + title + '\n' + (lines.join('\n') || '- 无')
  })
  if (prior.omitted || next.omitted) {
    sections.push(SUMMARY_OMITTED)
    const anchors = [...missed].filter((_, i) => i < 8)
    if (anchors.length) sections.push('回读位置 ' + anchors.join('、'))
  }
  return [...sections, SUMMARY_SOURCE].join('\n\n')
}

function draftSummary(channel: string, previous: string, messages: Iterable<GroupMessage>, secrets: readonly string[], material?: PublicMaterial) {
  const fresh = new SummarySections()
  const people = new Set<string>()
  let first: number | undefined
  for (const m of messages) {
    if (!commonBody(channel, m)) continue
    first ??= m.seq
    const text = safeSummaryText(m.text, secrets).trim()
    material?.add(m.seq, text)
    if (people.size < 16) people.add(safeSummaryText(m.from.name, secrets).replace(/\s+/g, ' '))
    const source = '#' + m.seq + ' '
    for (const match of text.matchAll(/\bT-\d+\b|(?<![\w@./\\-])(?:[a-z]:)?[\w@./\\-]+\.(?:[cm]?[jt]sx?|py|go|rs|md|json|yml|yaml|css|html|sh|vue|java|txt|toml|sql|cpp|h)\b/gi)) {
      fresh.add(3, source + match[0])
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      const section = /[?？]|待办|待定|待确认|未决|尚未|阻塞|TODO|FIXME|下一步|建议|是否|可能|不确定|猜测/i.test(line) ? 4
        : /目标|需求|计划实现|本次要|希望/.test(line) ? 0
          : /决定|决议|拍板|已确认|确认采用|最终采用|一致同意|确定使用|已完成|已通过|已解决|进度/.test(line) ? 1 : 2
      fresh.add(section, source + line)
    }
  }
  if (first === undefined) return { first, text: previous }
  fresh.add(2, '参与者：' + [...people].join('、'))
  return { first, text: mergeSummary(previous, fresh) }
}

/** 日归档可能很大，按字节块读到页满即停。先拼齐一行再解码，避免拆坏多字节文字。 */
function* archiveLines(file: string, reverse: boolean): Generator<string> {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    let pos = reverse ? size : 0
    let rest = Buffer.alloc(0)
    while (reverse ? pos > 0 : pos < size) {
      const len = Math.min(64 * 1024, reverse ? pos : size - pos)
      const chunk = Buffer.alloc(len)
      if (reverse) pos -= len
      if (fs.readSync(fd, chunk, 0, len, pos) !== len) throw new Error('归档文件读取不完整')
      if (!reverse) pos += len
      const buf = reverse ? Buffer.concat([chunk, rest]) : Buffer.concat([rest, chunk])
      const split = reverse ? buf.indexOf(10) : buf.lastIndexOf(10)
      if (split < 0) {
        if (buf.length > 4 * 1024 * 1024) throw new Error('归档单行过长')
        rest = buf
        continue
      }
      const rows = (reverse ? buf.subarray(split + 1) : buf.subarray(0, split)).toString('utf8').split('\n')
      rest = reverse ? buf.subarray(0, split) : buf.subarray(split + 1)
      yield* reverse ? rows.reverse() : rows
    }
    if (rest.length) yield rest.toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 群聊存储：热消息驻内存，显式翻页或生成摘要时按需读取日归档。
 * 写盘失败不丢消息：消息照样进内存、照样通知，没写进去的行留着下次一起写。
 * 已读游标存在 cursors.json：{ [memberId]: { [channel]: seq } }；副连接的记在「memberId#读者名」下
 */
export class ChatStore {
  private readonly channels = new Map<string, Channel>()
  private readonly cursors: JsonStore<Record<string, Record<string, number>>>
  /** 干活方式，存在 modes.json：{ [频道]: 主脑的成员 id }。有主脑是「代理模式」，没有记录是「灵感激荡」 */
  private readonly leads: JsonStore<Record<string, string>>
  /**
   * 用户给频道挑的人，存在 teams.json：{ [频道]: 成员 id[] }。「代理模式」时是子代理（不含主脑），「灵感激荡」时是参与讨论的 AI。
   * 没有记录是没挑过：频道里的成员都算。单独一个文件，modes.json 的格式不变（旧版本照样读得懂）
   */
  private readonly teams: JsonStore<Record<string, string[]>>
  /** 会话和清空记录，存在 threads.json */
  private readonly threadStore: JsonStore<ThreadsFile>
  /** 入场起点与可见区间记录，存在 entries.json：{ [memberId]: { [channel]: { since, spans } } } */
  private readonly entries: JsonStore<Record<string, Record<string, ChatChannelGrant>>>
  /** entries.json 在磁盘上整体损坏时置 true：全部非用户身份按闭锁处理，绝不当成无记录老身份放开 */
  private entriesFileCorrupt = false
  /** 离群期间确认过的合法单点消息序号，存在 solo_cursors.json：{ [readerKey]: { [channel]: seq[] } }，不跨区间推进主游标吞掉旧未读 */
  private readonly soloCursors: JsonStore<Record<string, Record<string, number[]>>>
  /** 值守报到目标公开发言事实记录，存在 post_facts.json：仅围绕开启值守的身份 × 当时实际报到目标记录最少事实，普通身份与无关群零建档 */
  private readonly postFacts: JsonStore<PostFactsFile>
  /** client_msg_id 幂等记录，存在 client_msgs.json */
  private readonly clientMsgs: JsonStore<ClientMsgFile>
  private postFactsCorrupt = false
  /** 进程内已成功写入 jsonl 的值守目标公开发言兜底：即便 post_facts.json 紧随其后落盘失败也不误答 none */
  private readonly memoryPosted = new Map<string, Set<string>>()
  /** 受监控的值守目标频道若发生 jsonl 未刷盘或 post_facts.json 写入失败：在恢复核对前禁止答 none */
  private readonly unverifiedPostChannels = new Set<string>()
  /** 目标频道的 jsonl 或归档出现非 ENOENT 读取失败、坏行或脏尾：一律按缺口处理，保留已证 posted，其余答 unknown */
  private readonly incompletePostChannels = new Set<string>()
  /** jsonl 暂未刷盘期间挂起的值守目标公开发言作者：等后续 flush 真正落盘成功后再转入 posted */
  private readonly pendingPostSenders = new Map<string, Set<string>>()
  /** confirm=true 向某读者键（memberId 或 memberId#reader）按批次实际交付过的各频道消息序号（ackSeq -> 实际交付 seq 列表） */
  private readonly deliveredAck = new Map<string, Record<string, Map<number, number[]>>>()
  /** confirm=true 最近实际向主连接交付过的最高任务通知编号 */
  private readonly deliveredNotices = new Map<string, number>()
  private readonly waiters = new Set<Waiter>()
  /** agentId → 最近一分钟内发消息的时间 */
  private readonly sent = new Map<string, number[]>()
  private readonly max: number
  private readonly rateLimit: number
  private readonly rateWindow: number
  private readonly now: () => number

  constructor(private readonly opts: ChatStoreOptions) {
    fs.mkdirSync(opts.dir, { recursive: true })
    this.max = opts.maxMessages ?? CHAT_KEEP
    this.rateLimit = opts.rateLimit ?? CHAT_RATE_LIMIT
    this.rateWindow = opts.rateWindowMs ?? CHAT_RATE_WINDOW_MS
    this.now = opts.now ?? Date.now
    this.cursors = new JsonStore(path.join(opts.dir, 'cursors.json'), () => ({}))
    this.leads = new JsonStore(path.join(opts.dir, 'modes.json'), () => ({}))
    this.teams = new JsonStore(path.join(opts.dir, 'teams.json'), () => ({}))
    this.threadStore = new JsonStore<ThreadsFile>(path.join(opts.dir, 'threads.json'), () => ({ threads: {}, floors: {}, titles: {} }))
    const entriesPath = path.join(opts.dir, 'entries.json')
    this.entriesFileCorrupt = ChatStore.detectEntriesFileCorrupt(opts.dir, entriesPath)
    this.entries = new JsonStore(entriesPath, () => ({}))
    this.soloCursors = new JsonStore(path.join(opts.dir, 'solo_cursors.json'), () => ({}))
    const postFactsPath = path.join(opts.dir, 'post_facts.json')
    this.postFactsCorrupt = ChatStore.detectPostFactsFileCorrupt(opts.dir, postFactsPath)
    this.postFacts = new JsonStore<PostFactsFile>(postFactsPath, () => ({ channels: {}, members: {} }))
    this.clientMsgs = new JsonStore<ClientMsgFile>(path.join(opts.dir, 'client_msgs.json'), () => ({ entries: [] }))
    this.channel(CHAT_CHANNEL)
  }

  // ========== 会话 ==========
  // 每个项目有一个主群聊（'ws:<id>'，一直在），用户可以另开任意多个会话（'ws:<id>.c_<会话>'）。
  // 会话和主群聊一样是一个频道：谁能进看的是工作区的访问权，干活方式各管各的。
  // 归档的会话 AI 看不到也发不了言；删除是把消息文件挪进 deleted/ 再从列表里拿掉

  private threadData(): ThreadsFile {
    const raw: unknown = this.threadStore.get()
    // 存的对象没换就用上次校验过的（任务一多，频道列表里每个频道都要查一次，不能每次重新校验）
    if (this.threadCache && this.threadCache.raw === raw) return this.threadCache.data
    const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const threads: ThreadsFile['threads'] = {}
    if (o.threads && typeof o.threads === 'object') {
      for (const [id, v] of Object.entries(o.threads as Record<string, unknown>)) {
        if (!THREAD_RE.test(id) || !v || typeof v !== 'object') continue
        const t = v as Record<string, unknown>
        if (typeof t.title !== 'string' || !t.title) continue
        const task = parseThreadTask(t.task)
        threads[id] = {
          title: t.title,
          createdAt: typeof t.createdAt === 'number' ? t.createdAt : 0,
          ...(t.archived === true ? { archived: true } : {}),
          ...(typeof t.createdBy === 'string' && t.createdBy && !task ? { createdBy: t.createdBy } : {}),
          ...(task ? { task } : {})
        }
      }
    }
    const floors: ThreadsFile['floors'] = {}
    if (o.floors && typeof o.floors === 'object') {
      for (const [id, v] of Object.entries(o.floors as Record<string, unknown>)) if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) floors[id] = v
    }
    const titles: ThreadsFile['titles'] = {}
    if (o.titles && typeof o.titles === 'object') {
      for (const [id, v] of Object.entries(o.titles as Record<string, unknown>)) {
        if (isMainChannel(id) && typeof v === 'string' && v && v.length <= MAX_THREAD_TITLE) titles[id] = v
      }
    }
    const data = { threads, floors, titles }
    this.threadCache = { raw, data }
    return data
  }
  private threadCache: { raw: unknown; data: ThreadsFile } | undefined

  private static detectPostFactsFileCorrupt(dir: string, filePath: string): boolean {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.startsWith('post_facts.json.corrupt-'))) {
        return true
      }
    } catch {
      return true
    }
    if (!fs.existsSync(filePath)) return false
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true
      const o = parsed as Record<string, unknown>
      if (o.channels !== undefined && (!o.channels || typeof o.channels !== 'object' || Array.isArray(o.channels))) return true
      if (o.members !== undefined && (!o.members || typeof o.members !== 'object' || Array.isArray(o.members))) return true
      return false
    } catch {
      return true
    }
  }

  private static detectEntriesFileCorrupt(dir: string, entriesPath: string): boolean {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.startsWith('entries.json.corrupt-'))) {
        return true
      }
    } catch {
      return true
    }
    if (!fs.existsSync(entriesPath)) return false
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(entriesPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true
      return CORRUPT_FILE_KEY in (parsed as Record<string, unknown>)
    } catch {
      return true
    }
  }

  /** 严格原子写 JsonStore：写盘失败时必须把 JsonStore 已被提前替换的内存还原并向上抛错，绝不留半套状态 */
  private writeStoreStrict<T>(store: JsonStore<T>, next: T): void {
    const prev = structuredClone(store.get())
    try {
      store.set(next)
    } catch (e) {
      ;(store as unknown as { data: T }).data = prev
      throw new ToolError('INTERNAL', `保存群聊元数据失败（${path.basename(store.file)}）：${(e as Error).message}`)
    }
  }

  private snapStore<T>(store: JsonStore<T>): ChatStoreSnapItem<T> {
    return {
      existed: fs.existsSync(store.file),
      value: structuredClone(store.get())
    }
  }

  private restoreStore<T>(store: JsonStore<T>, item: ChatStoreSnapItem<T>): void {
    const target = structuredClone(item.value)
    if (!item.existed) {
      ;(store as unknown as { data: T }).data = target
      try {
        if (fs.existsSync(store.file)) fs.unlinkSync(store.file)
      } catch {
        // ignore
      }
      return
    }
    const sameMem = JSON.stringify(store.get()) === JSON.stringify(target)
    if (sameMem && fs.existsSync(store.file)) {
      try {
        const onDisk = JSON.parse(fs.readFileSync(store.file, 'utf8'))
        if (JSON.stringify(onDisk) === JSON.stringify(target)) return
      } catch {
        // rewrite below
      }
    }
    ;(store as unknown as { data: T }).data = target
    try {
      store.set(structuredClone(item.value))
    } catch {
      ;(store as unknown as { data: T }).data = target
    }
  }

  private saveThreads(next: ThreadsFile): void {
    this.threadCache = undefined
    this.writeStoreStrict(this.threadStore, next)
  }

  /** 这个频道是会话的话返回它；主群聊、大厅、不存在的返回 undefined */
  thread(channel: string): ChatThread | undefined {
    if (!THREAD_RE.test(channel)) return undefined
    const t = this.threadData().threads[channel]
    return t ? { id: channel, workspaceId: channelWorkspaceId(channel)!, ...t } : undefined
  }

  /** 这个频道清空过的话，返回清掉的最大序号；没清过是 0 */
  floor(channel: string): number {
    return this.threadData().floors[channel] ?? 0
  }

  /** 会话列表，按创建时间排（旧的在前）；给了工作区 id 只列它的。含归档的 */
  threads(workspaceId?: string): ChatThread[] {
    return Object.entries(this.threadData().threads)
      .map(([id, t]) => ({ id, workspaceId: channelWorkspaceId(id)!, ...t }))
      .filter((t) => workspaceId === undefined || t.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }

  private threadTitle(title: unknown): string {
    const t = String(title ?? '').replace(/\s+/g, ' ').trim()
    if (!t) throw new ToolError('INVALID_ARGS', '会话标题不能为空')
    if (t.length > MAX_THREAD_TITLE) throw new ToolError('TOO_LARGE', `会话标题不能超过 ${MAX_THREAD_TITLE} 字`)
    return t
  }

  /** 在一个项目里新开会话。调用方先确认工作区存在；createdBy 是开群的 AI（用户开的不传） */
  createThread(workspaceId: string, title: string, createdBy?: string): ChatThread {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId)) throw new ToolError('INVALID_ARGS', `工作区 ${workspaceId} 不合法`)
    const name = this.threadTitle(title)
    const data = this.threadData()
    // 任务的线跟着任务走，不占这个名额
    if (Object.keys(data.threads).filter((id) => channelWorkspaceId(id) === workspaceId && !data.threads[id].task).length >= MAX_THREADS_PER_WORKSPACE) {
      throw new ToolError('TOO_LARGE', `一个项目最多 ${MAX_THREADS_PER_WORKSPACE} 个会话，先删掉不用的`)
    }
    let id = ''
    do id = `ws:${workspaceId}.c_${crypto.randomBytes(5).toString('hex')}`
    while (data.threads[id])
    const meta = { title: name, createdAt: this.now(), ...(createdBy ? { createdBy } : {}) }
    this.saveThreads({ ...data, threads: { ...data.threads, [id]: meta } })
    return { id, workspaceId, ...meta }
  }

  // ---------- 任务的线 ----------
  // 每条任务自带一个会话：id 由任务 id 算出来，标题跟着任务，谁能进看任务的执行者 / 派活的人 / 创建者

  /**
   * 确保这条任务有它的线：没有就开（posted 是开的时候任务记录已经到哪了，之前的不补记；不给就是从头记），
   * 有了就把标题、成员对齐。返回频道 id、是不是新开的、有没有改动；任务 id 不合规返回 undefined
   */
  ensureTaskThread(workspaceId: string, task: { id: string; ref: string; title: string }, members: string[], posted?: TaskPosted): { id: string; created: boolean; changed: boolean } | undefined {
    const id = taskThreadChannel(workspaceId, task.id)
    if (!id) return undefined
    const title = taskThreadTitle(task.ref, task.title)
    const mem = [...new Set(members)].sort()
    const data = this.threadData()
    const cur = data.threads[id]
    if (cur) {
      if (!cur.task) {
        // 这一项没有任务信息：退回过旧版本，旧版本一改会话列表就把它不认识的 task 丢了，这条线成了普通会话。
        // 'c_t…' 这种 id 只有任务的线会用（用户开的会话是十六进制，没有 t），所以认回来；归档标记去掉（任务的线不能归档），以前的记录不补记
        const { archived: _archived, ...rest } = cur
        this.saveThreads({ ...data, threads: { ...data.threads, [id]: { ...rest, title, task: { id: task.id, ref: task.ref, members: mem, ...(posted ? { posted } : {}) } } } })
        return { id, created: false, changed: true }
      }
      if (cur.title === title && cur.task.ref === task.ref && cur.task.members.join('\n') === mem.join('\n')) return { id, created: false, changed: false }
      this.saveThreads({ ...data, threads: { ...data.threads, [id]: { ...cur, title, task: { ...cur.task, ref: task.ref, members: mem } } } })
      return { id, created: false, changed: true }
    }
    const meta = { title, createdAt: this.now(), task: { id: task.id, ref: task.ref, members: mem, ...(posted ? { posted } : {}) } }
    this.saveThreads({ ...data, threads: { ...data.threads, [id]: meta } })
    return { id, created: true, changed: true }
  }

  /** 记下任务记录已经记到哪了 */
  setTaskPosted(channel: string, posted: TaskPosted): void {
    const data = this.threadData()
    const cur = data.threads[channel]
    if (!cur?.task) return
    this.saveThreads({ ...data, threads: { ...data.threads, [channel]: { ...cur, task: { ...cur.task, posted } } } })
  }

  /**
   * 往频道里记一条事件（任务的线里的派活、交付、审查……）。不是谁说的话：不解析 @、不限频、不分干活方式，
   * 对谁都不叫醒、不通知、不计未读，读这个频道时能看到。正文为空不记，返回 undefined
   */
  postEvent(channel: string, from: ChatSender, text: string, workspaceId?: string): GroupMessage | undefined {
    const body = String(text ?? '').trim().slice(0, MAX_CHAT_CHARS)
    if (!body) return undefined
    const ch = this.channel(channel)
    const ts = Math.max(this.now(), ch.lastTs + 1)
    const msg: GroupMessage = {
      id: `m_${ts.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      seq: ch.lastSeq + 1,
      channel: ch.name,
      ts,
      from: { kind: from.kind, id: from.id, name: from.name, ...(from.color ? { color: from.color } : {}) },
      text: body,
      mentions: [],
      kind: 'event',
      ...(workspaceId ? { workspaceId } : {})
    }
    const prevLastSeq = ch.lastSeq
    ch.messages.push(msg)
    ch.lastSeq = msg.seq
    ch.lastTs = ts
    ch.pending.push(JSON.stringify(msg) + '\n')
    const flushed = this.flush(ch)
    this.recordMessagePostFact(ch, prevLastSeq, msg, flushed)
    this.maybeArchive(ch)
    try {
      this.opts.onChange?.(msg)
    } catch (e) {
      console.warn(`[chat] 通知新消息失败：${(e as Error).message}`)
    }
    return msg
  }

  /** 改会话的标题。返回有没有变 */
  renameThread(channel: string, title: string): boolean {
    const cur = this.thread(channel)
    if (!cur) throw new ToolError('NOT_FOUND', '这个会话不存在，可能已被删除')
    const name = this.threadTitle(title)
    if (name === cur.title) return false
    const data = this.threadData()
    this.saveThreads({ ...data, threads: { ...data.threads, [channel]: { ...data.threads[channel], title: name } } })
    return true
  }

  /** 用户给项目主群聊起的名字；没起过是 undefined（界面上叫「群聊」） */
  mainTitle(channel: string): string | undefined {
    return isMainChannel(channel) ? this.threadData().titles[channel] : undefined
  }

  /** 给项目的主群聊起名字；空的是恢复默认（「群聊」）。只是界面上的名字，AI 那边看到的还是工作区名。返回有没有变 */
  renameMain(channel: string, title: string): boolean {
    if (!isMainChannel(channel)) throw new ToolError('INVALID_ARGS', '只有项目的主群聊能这样改名')
    const blank = !String(title ?? '').replace(/\s+/g, ' ').trim()
    const name = blank ? undefined : this.threadTitle(title)
    const data = this.threadData()
    if (data.titles[channel] === name) return false
    const { [channel]: _old, ...rest } = data.titles
    this.saveThreads({ ...data, titles: name ? { ...rest, [channel]: name } : rest })
    return true
  }

  /** 归档 / 恢复会话。返回有没有变 */
  setThreadArchived(channel: string, archived: boolean): boolean {
    const cur = this.thread(channel)
    if (!cur) throw new ToolError('NOT_FOUND', '这个会话不存在，可能已被删除')
    if (!!cur.archived === archived) return false
    const data = this.threadData()
    const { archived: _old, ...rest } = data.threads[channel]
    this.saveThreads({ ...data, threads: { ...data.threads, [channel]: archived ? { ...rest, archived: true } : rest } })
    return true
  }

  /**
   * 删掉一个频道的全部消息：主文件和归档文件挪进 deleted/<时间>-<频道>/（不直接删，误删还能手动找回）。
   * 会话：连同它的记录、已读位置、干活方式一起去掉，频道不再存在。
   * 主群聊、大厅：只清空消息，频道还在，序号接着原来的往后排。
   * 文件挪不动时抛错，什么都不改。返回清掉了几条（只数还在主文件里的）
   */
  removeChannel(channel: string): number {
    const ch = this.channel(channel)
    const isThread = THREAD_RE.test(ch.name)
    const base = channelFileBase(ch.name)
    const files: { from: string; name: string }[] = []
    if (fs.existsSync(ch.file)) files.push({ from: ch.file, name: path.basename(ch.file) })
    const sidecar = ch.file + '.summary.json'
    if (fs.existsSync(sidecar)) files.push({ from: sidecar, name: path.basename(sidecar) })
    try {
      for (const f of fs.readdirSync(this.archiveDir())) {
        if (f.startsWith(`${base}-`) && /^\d{8}\.jsonl$/.test(f.slice(base.length + 1))) files.push({ from: path.join(this.archiveDir(), f), name: `archive-${f}` })
      }
    } catch {
      // 没有归档目录
    }
    if (files.length) {
      const d = new Date(this.now())
      const p2 = (n: number): string => String(n).padStart(2, '0')
      const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`
      let dir = path.join(this.opts.dir, 'deleted', `${stamp}-${base}`)
      for (let i = 2; fs.existsSync(dir); i++) dir = path.join(this.opts.dir, 'deleted', `${stamp}-${base}-${i}`)
      try {
        fs.mkdirSync(dir, { recursive: true })
        for (const f of files) fs.renameSync(f.from, path.join(dir, f.name))
      } catch (e) {
        throw new ToolError('INTERNAL', `消息文件挪不动，没有删：${(e as Error).message}`)
      }
    }
    const count = ch.messages.length
    const lastSeq = ch.lastSeq
    this.channels.delete(ch.name)
    const data = this.threadData()
    if (isThread) {
      const { [ch.name]: _gone, ...threads } = data.threads
      const { [ch.name]: _floor, ...floors } = data.floors
      this.saveThreads({ ...data, threads, floors })
      // 已读位置、干活方式、子代理名单里这个频道的记录一起去掉
      const cursors = this.cursors.get()
      if (Object.values(cursors).some((c) => c && typeof c === 'object' && ch.name in c)) {
        const next: Record<string, Record<string, number>> = {}
        for (const [k, c] of Object.entries(cursors)) {
          const { [ch.name]: _c, ...rest } = c ?? {}
          next[k] = rest
        }
        try {
          this.cursors.set(next)
        } catch (e) {
          console.warn(`[chat] 保存已读位置失败：${(e as Error).message}`)
        }
      }
      const entries = this.entryData()
      if (Object.values(entries).some((e) => e && ch.name in e)) {
        const nextEntries: Record<string, Record<string, ChatChannelGrant>> = {}
        for (const [k, e] of Object.entries(entries)) {
          const { [ch.name]: _e, ...rest } = e
          if (Object.keys(rest).length) nextEntries[k] = rest
        }
        this.saveEntries(nextEntries)
      }
      const solos = this.soloData()
      if (Object.values(solos).some((s) => s && ch.name in s)) {
        const nextSolos: Record<string, Record<string, number[]>> = {}
        for (const [k, s] of Object.entries(solos)) {
          const { [ch.name]: _s, ...rest } = s
          if (Object.keys(rest).length) nextSolos[k] = rest
        }
        this.saveSolos(nextSolos)
      }
      for (const [, ackMap] of this.deliveredAck) delete ackMap[ch.name]
      this.cleanupPostFactsChannel(ch.name, true, lastSeq)
      for (const store of [this.leads, this.teams] as JsonStore<Record<string, unknown>>[]) {
        const cur: unknown = store.get()
        if (!cur || typeof cur !== 'object' || !(ch.name in (cur as object))) continue
        const { [ch.name]: _m, ...rest } = cur as Record<string, unknown>
        try {
          store.set(rest)
        } catch (e) {
          console.warn(`[chat] 保存干活方式失败：${(e as Error).message}`)
        }
      }
    } else {
      if (lastSeq > 0) this.saveThreads({ ...data, floors: { ...data.floors, [ch.name]: lastSeq } })
      this.cleanupPostFactsChannel(ch.name, false, lastSeq)
    }
    return count
  }

  // ========== 干活方式 ==========
  // 灵感激荡（默认）：频道里的人都看得到每条消息。
  // 代理模式：频道有一个主脑。别的成员发的消息只有主脑和用户能看到；主脑和用户 @谁就只送给谁，@所有人 才是全员；
  // 谁都不 @ 的只有主脑和用户看到。谁能看到在发的时候记进消息的 audience，之后改方式不影响已经发出去的
  // 子代理可以由用户选：选了以后，主脑和选中的子代理是这次分工的人，@所有人 只到他们；没选中的成员不参与——
  // 主脑 @ 不到他们，他们在这个频道发的只有用户看到（用户点名他们照样送到）
  // 「灵感激荡」也可以挑人（参与讨论的 AI）：挑了以后只有他们看得到这个频道的消息，@所有人 只到他们；
  // 没选中的成员看不到（用户点名它的那条除外），别人 @ 不到它，它在这里发的只有用户看到。
  // 这里看的是现在的名单，不是发的时候的：后来加进来的 AI 能看到之前的讨论。
  // 名单跟着干活方式走：改成「代理模式」时参与的人（除了主脑）就是子代理，改回来时主脑和子代理就是参与的人

  /** 这个频道的主脑（成员 id）；「灵感激荡」时是 undefined。记着的主脑已经不在名单里（被吊销）也算没有 */
  lead(channel = CHAT_CHANNEL): string | undefined {
    const data: unknown = this.leads.get()
    const id = data && typeof data === 'object' ? (data as Record<string, unknown>)[channel] : undefined
    return typeof id === 'string' && id && this.opts.members().some((m) => m.id === id) ? id : undefined
  }

  /** 设主脑（改成「代理模式」或换主脑）；leadId 给 undefined 是改回「灵感激荡」。返回有没有变 */
  setLead(channel: string, leadId: string | undefined): boolean {
    const ch = this.channel(channel)
    if (leadId !== undefined && !this.opts.members().some((m) => m.id === leadId)) throw new ToolError('NOT_FOUND', '找不到这个成员，可能已被吊销')
    if (this.lead(ch.name) === leadId) return false
    const data: unknown = this.leads.get()
    const next: Record<string, string> = {}
    // 顺手丢掉坏数据和主脑已经不在的记录
    if (data && typeof data === 'object') {
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) if (k !== ch.name && typeof v === 'string' && this.opts.members().some((m) => m.id === v)) next[k] = v
    }
    // 挑过人的：换主脑时新主脑从名单里出来，原主脑留在这次分工里（进名单）；
    // 改回灵感激荡时主脑和子代理就是参与讨论的人；从灵感激荡改过来时参与的人（除了主脑）就是子代理
    const prev = this.lead(ch.name)
    const picked = this.picked(ch.name)
    const prevLeads = this.snapStore(this.leads)
    if (leadId) next[ch.name] = leadId
    this.writeStoreStrict(this.leads, next)
    if (picked) {
      try {
        this.saveSubs(ch.name, [...new Set([...(prev ? [prev] : []), ...picked])].filter((id) => id !== leadId))
      } catch (e) {
        this.restoreStore(this.leads, prevLeads)
        throw e
      }
    }
    return true
  }

  /** teams.json 里这个频道记着的人（已经不在的成员不算）；没记过是 undefined */
  private picked(channel: string): string[] | undefined {
    const data: unknown = this.teams.get()
    const list = data && typeof data === 'object' ? (data as Record<string, unknown>)[channel] : undefined
    if (!Array.isArray(list)) return undefined
    const known = new Set(this.opts.members().map((m) => m.id))
    return [...new Set(list.filter((id): id is string => typeof id === 'string' && known.has(id)))]
  }

  /**
   * 「灵感激荡」时用户挑的参与讨论的 AI（成员 id）。undefined：没挑过（频道里的成员都参与），或者频道是「代理模式」。
   * 名单里的人都不在了也算没挑过
   */
  participants(channel = CHAT_CHANNEL): string[] | undefined {
    if (this.lead(channel)) return undefined
    const list = this.picked(channel)
    return list && list.length ? list : undefined
  }

  /** 挑参与讨论的 AI：ids 给 undefined 是「不挑，都参与」；至少要有一个。频道得是「灵感激荡」。返回有没有变 */
  setParticipants(channel: string, ids: string[] | undefined): boolean {
    const ch = this.channel(channel)
    if (this.lead(ch.name)) throw new ToolError('INVALID_ARGS', '这个频道现在是「代理模式」，参与的 AI 在子代理里选')
    let next: string[] | undefined
    if (ids !== undefined) {
      const known = new Set(this.opts.members().map((m) => m.id))
      const missing = ids.find((id) => !known.has(id))
      if (missing !== undefined) throw new ToolError('NOT_FOUND', '找不到这个成员，可能已被吊销')
      next = [...new Set(ids)]
      if (!next.length) throw new ToolError('INVALID_ARGS', '至少选一个 AI；要让频道里的 AI 都参与，选「全选」')
    }
    const cur = this.participants(ch.name)
    const same = cur === undefined || next === undefined ? cur === next : cur.length === next.length && cur.every((id) => next!.includes(id))
    if (same) return false
    this.saveSubs(ch.name, next)
    return true
  }

  /**
   * 这个成员现在是不是被挑在这个频道外面：频道挑过人（子代理或参与讨论的 AI）而它不在里面、也不是主脑。
   * 没挑过人的频道谁都不在外面
   */
  sitsOut(channel: string, memberId: string): boolean {
    if (memberId === CHAT_USER) return false
    const data: unknown = this.teams.get()
    const list = data && typeof data === 'object' ? (data as Record<string, unknown>)[channel] : undefined
    if (!Array.isArray(list) || list.includes(memberId)) return false
    const leadId = this.lead(channel)
    if (leadId) return leadId !== memberId
    // 灵感激荡：名单里的人都不在了算没挑过
    return !!this.participants(channel)
  }

  /**
   * 被挑在外面的成员看不到的消息：频道里普通的、没有记 audience 的消息（灵感激荡时发的），
   * 除非是它自己发的或者点了它的名。带 audience 的和私聊照原来的规则
   */
  hiddenFromOutsider(m: GroupMessage, viewer: string): boolean {
    if (m.to || m.audience || m.from.id === viewer || m.mentions.includes(viewer)) return false
    return this.sitsOut(m.channel, viewer)
  }

  /**
   * 用户选的子代理（成员 id）。undefined：频道是「灵感激荡」，或者没选过（主脑以外的成员都算子代理）。
   * 名单里已经不在的成员、主脑自己不算
   */
  subs(channel = CHAT_CHANNEL): string[] | undefined {
    const leadId = this.lead(channel)
    if (!leadId) return undefined
    return this.picked(channel)?.filter((id) => id !== leadId)
  }

  /**
   * 选子代理：ids 给 undefined 是「不挑，主脑以外都算」；给空数组是主脑一个人干。频道要先有主脑。返回有没有变
   */
  setSubs(channel: string, ids: string[] | undefined): boolean {
    const ch = this.channel(channel)
    const leadId = this.lead(ch.name)
    if (!leadId) throw new ToolError('INVALID_ARGS', '这个频道现在是「灵感激荡」，先选主脑再选子代理')
    let next: string[] | undefined
    if (ids !== undefined) {
      const known = new Set(this.opts.members().map((m) => m.id))
      const missing = ids.find((id) => !known.has(id))
      if (missing !== undefined) throw new ToolError('NOT_FOUND', '找不到这个成员，可能已被吊销')
      next = [...new Set(ids)].filter((id) => id !== leadId)
    }
    const cur = this.subs(ch.name)
    const same = cur === undefined || next === undefined ? cur === next : cur.length === next.length && cur.every((id) => next!.includes(id))
    if (same) return false
    this.saveSubs(ch.name, next)
    return true
  }

  private saveSubs(channel: string, ids: string[] | undefined): void {
    const data: unknown = this.teams.get()
    const next: Record<string, string[]> = {}
    // 顺手丢掉坏数据
    if (data && typeof data === 'object') {
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
        if (k !== channel && Array.isArray(v)) next[k] = v.filter((id): id is string => typeof id === 'string')
      }
    }
    if (ids) next[channel] = ids
    const before: unknown = this.teams.get()
    if (JSON.stringify(before) === JSON.stringify(next)) return
    this.writeStoreStrict(this.teams, next)
  }

  /** 成员在这个频道的分工里是什么：lead 主脑、sub 子代理、out 没选中（不参与）；「灵感激荡」时是 undefined */
  role(channel: string, memberId: string): 'lead' | 'sub' | 'out' | undefined {
    const leadId = this.lead(channel)
    if (!leadId) return undefined
    if (memberId === leadId) return 'lead'
    const picked = this.subs(channel)
    return !picked || picked.includes(memberId) ? 'sub' : 'out'
  }

  /** 正文里 @ 了、但这条消息没有送到的成员（代理模式时被去掉的点名）；给 chat_send 的结果用 */
  droppedMentions(m: GroupMessage, anyMode = false): string[] {
    if (!m.audience && !anyMode) return []
    return parseMentions(m.text, this.opts.members()).filter((id) => id !== CHAT_USER && id !== CHAT_EVERYONE && id !== m.from.id && !m.mentions.includes(id))
  }

  // ========== 入场起点与可见区间 ==========

  private entryCache:
    | {
        raw: unknown
        map: Record<string, Record<string, ChatChannelGrant>>
        corruptMembers: Set<string>
      }
    | undefined

  private entryParsed(): { map: Record<string, Record<string, ChatChannelGrant>>; corruptMembers: Set<string> } {
    const raw: unknown = this.entries.get()
    if (this.entryCache && this.entryCache.raw === raw) return this.entryCache
    const map: Record<string, Record<string, ChatChannelGrant>> = {}
    const corruptMembers = new Set<string>()
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.entriesFileCorrupt = true
    } else {
      for (const [memberId, chMap] of Object.entries(raw as Record<string, unknown>)) {
        if (!memberId) continue
        if (memberId === CORRUPT_FILE_KEY) {
          this.entriesFileCorrupt = true
          continue
        }
        if (!chMap || typeof chMap !== 'object' || Array.isArray(chMap)) {
          // 已有成员记录结构损坏：打上持久化闭锁哨兵，无关成员写入与重开存储后仍保持闭锁，绝不回退成未跟踪老身份
          corruptMembers.add(memberId)
          map[memberId] = { [CORRUPT_MEMBER_CHANNEL]: { since: 0, spans: [] } }
          continue
        }
        const cleanMap: Record<string, ChatChannelGrant> = {}
        for (const [ch, g] of Object.entries(chMap as Record<string, unknown>)) {
          if (ch === CORRUPT_MEMBER_CHANNEL) {
            corruptMembers.add(memberId)
            cleanMap[CORRUPT_MEMBER_CHANNEL] = { since: 0, spans: [] }
            continue
          }
          if (!CHANNEL_RE.test(ch)) {
            // 频道键本身损坏：整成员打上闭锁哨兵，防止被损坏覆盖的那个原频道变成无记录全开
            corruptMembers.add(memberId)
            cleanMap[CORRUPT_MEMBER_CHANNEL] = { since: 0, spans: [] }
            continue
          }
          if (!g || typeof g !== 'object' || Array.isArray(g)) {
            cleanMap[ch] = { since: 0, spans: [] }
            continue
          }
          const obj = g as Record<string, unknown>
          const validSince = typeof obj.since === 'number' && Number.isSafeInteger(obj.since) && obj.since >= 0
          if (!validSince || !Array.isArray(obj.spans)) {
            cleanMap[ch] = { since: 0, spans: [] }
            continue
          }
          const parseSpans = (arr: unknown[]): ChatGrantSpan[] | undefined => {
            const out: ChatGrantSpan[] = []
            for (const item of arr) {
              if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
              const s = item as Record<string, unknown>
              if (typeof s.from !== 'number' || !Number.isSafeInteger(s.from) || s.from < 1) return undefined
              if (s.to !== undefined) {
                if (typeof s.to !== 'number' || !Number.isSafeInteger(s.to) || s.to < s.from) return undefined
                out.push({ from: s.from, to: s.to })
              } else {
                out.push({ from: s.from })
              }
            }
            return out
          }
          const spans = parseSpans(obj.spans)
          let badAccess = false
          let accessSince: number | undefined
          let accessSpans: ChatGrantSpan[] | undefined
          if (obj.accessSince !== undefined) {
            if (typeof obj.accessSince === 'number' && Number.isSafeInteger(obj.accessSince) && obj.accessSince >= 0) {
              accessSince = obj.accessSince
            } else {
              badAccess = true
            }
          }
          if (obj.accessSpans !== undefined) {
            if (Array.isArray(obj.accessSpans)) {
              const parsedAcc = parseSpans(obj.accessSpans)
              if (parsedAcc) accessSpans = parsedAcc
              else badAccess = true
            } else {
              badAccess = true
            }
          }
          cleanMap[ch] =
            !spans || badAccess
              ? { since: 0, spans: [], accessSince: 0, accessSpans: [] }
              : {
                  since: obj.since as number,
                  spans,
                  ...(accessSince !== undefined ? { accessSince } : {}),
                  ...(accessSpans !== undefined ? { accessSpans } : {})
                }
        }
        map[memberId] = cleanMap
      }
    }
    this.entryCache = { raw, map, corruptMembers }
    return this.entryCache
  }

  private entryData(): Record<string, Record<string, ChatChannelGrant>> {
    return this.entryParsed().map
  }

  /** 取成员在某频道的授权记录；entries.json 整体损坏或该成员记录损坏时对未显式重授频道一律返回空闭锁区间，绝不放开 */
  private grantOf(memberId: string, channel: string): ChatChannelGrant | undefined {
    if (memberId === CHAT_USER) return undefined
    if (this.entriesFileCorrupt) return { since: 0, spans: [] }
    const parsed = this.entryParsed()
    const memberMap = parsed.map[memberId]
    if (parsed.corruptMembers.has(memberId)) {
      return memberMap?.[channel] ?? { since: 0, spans: [] }
    }
    return memberMap?.[channel]
  }

  private saveEntries(next: Record<string, Record<string, ChatChannelGrant>>, removedMemberId?: string): void {
    const prevCorrupt = this.entryParsed().corruptMembers
    const persisted: Record<string, Record<string, ChatChannelGrant>> = { ...next }
    if (this.entriesFileCorrupt) {
      persisted[CORRUPT_FILE_KEY] = { [CORRUPT_MEMBER_CHANNEL]: { since: 0, spans: [] } }
    }
    for (const badId of prevCorrupt) {
      if (badId === removedMemberId) continue
      persisted[badId] = {
        ...(persisted[badId] ?? {}),
        [CORRUPT_MEMBER_CHANNEL]: { since: 0, spans: [] }
      }
    }
    this.entryCache = undefined
    this.writeStoreStrict(this.entries, persisted)
  }

  private soloData(): Record<string, Record<string, number[]>> {
    const raw: unknown = this.soloCursors.get()
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, Record<string, number[]>> = {}
    for (const [key, chMap] of Object.entries(raw as Record<string, unknown>)) {
      if (!key || !chMap || typeof chMap !== 'object' || Array.isArray(chMap)) continue
      const clean: Record<string, number[]> = {}
      for (const [ch, arr] of Object.entries(chMap as Record<string, unknown>)) {
        if (!CHANNEL_RE.test(ch) || !Array.isArray(arr)) continue
        const nums = [...new Set(arr.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0))].sort((a, b) => a - b)
        if (nums.length) clean[ch] = nums
      }
      if (Object.keys(clean).length) out[key] = clean
    }
    return out
  }

  private saveSolos(next: Record<string, Record<string, number[]>>): void {
    try {
      this.soloCursors.set(next)
    } catch (e) {
      console.warn(`[chat] 保存单点已读位置失败：${(e as Error).message}`)
    }
  }

  private soloList(readerKey: string, channel: string): number[] | undefined {
    return this.soloData()[readerKey]?.[channel]
  }

  /** 这条序号对某个读者是否已经读过（含连续主游标与离群期间单独确认过的单点消息） */
  isSeqRead(memberId: string, channel: string, seq: number): boolean {
    if (seq <= this.cursor(memberId, channel)) return true
    const w = who(memberId)
    const list = this.soloList(w.key, channel)
    return !!list && list.includes(seq)
  }

  /** 供群聊未读摘要去重：连续游标与单点确认数之和，只要有新确认就会前进 */
  readProgress(memberId: string, channel = CHAT_CHANNEL): number {
    const w = who(memberId)
    return this.cursor(memberId, channel) + (this.soloList(w.key, channel)?.length ?? 0)
  }

  private findMessageBySeq(ch: Channel, seq: number): GroupMessage | undefined {
    let lo = 0
    let hi = ch.messages.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const s = ch.messages[mid].seq
      if (s === seq) return ch.messages[mid]
      if (s < seq) lo = mid + 1
      else hi = mid - 1
    }
    return undefined
  }

  private static openSpanAt(rawSpans: ChatGrantSpan[], seq: number): ChatGrantSpan[] {
    const spans = rawSpans.map((s) => ({ ...s }))
    if (spans.length > 0 && spans[spans.length - 1].to === undefined) return spans
    const nextFrom = Math.max(1, seq + 1)
    if (spans.length > 0) {
      const last = spans[spans.length - 1]
      if (last.to !== undefined && last.to + 1 >= nextFrom) {
        spans[spans.length - 1] = { from: last.from }
      } else {
        spans.push({ from: nextFrom })
      }
    } else {
      spans.push({ from: nextFrom })
    }
    return spans
  }

  private static closeSpanAt(rawSpans: ChatGrantSpan[], seq: number): ChatGrantSpan[] {
    if (!rawSpans.length) return []
    const last = rawSpans[rawSpans.length - 1]
    if (last.to !== undefined) return rawSpans.map((s) => ({ ...s }))
    return seq < last.from ? rawSpans.slice(0, -1) : [...rawSpans.slice(0, -1), { from: last.from, to: seq }]
  }

  /** 新建身份时一次性记下当前各频道的起点：active 管推送/未读区间 spans，canAccess 管主频道基础访问区间 accessSpans */
  initMemberGrants(memberId: string, list: { channel: string; active: boolean; canAccess?: boolean; atSeq?: number }[]): void {
    if (!memberId || memberId === CHAT_USER) return
    const data = this.entryData()
    const chMap: Record<string, ChatChannelGrant> = { ...(data[memberId] ?? {}) }
    for (const item of list) {
      if (!CHANNEL_RE.test(item.channel)) continue
      const seq = item.atSeq ?? this.lastSeq(item.channel)
      const isThread = THREAD_RE.test(item.channel)
      const hasAcc = isThread ? item.active : (item.canAccess ?? item.active)
      chMap[item.channel] = {
        since: item.active ? seq : 0,
        spans: item.active ? [{ from: seq + 1 }] : [],
        ...(isThread
          ? {}
          : {
              accessSince: hasAcc ? seq : 0,
              accessSpans: hasAcc ? [{ from: seq + 1 }] : []
            })
      }
    }
    this.saveEntries({ ...data, [memberId]: chMap })
  }

  /** 新建会话/任务线或新增受限工作区时，对当前不在群里的既有身份记下空区间 []（避免当作老频道无记录全开） */
  initChannelClosed(memberId: string, channel: string, since = 0, canAccess = false): void {
    if (!memberId || memberId === CHAT_USER || !CHANNEL_RE.test(channel)) return
    const data = this.entryData()
    if (data[memberId]?.[channel]) return
    const isThread = THREAD_RE.test(channel)
    const chMap = {
      ...(data[memberId] ?? {}),
      [channel]: {
        since: Math.max(0, since),
        spans: [],
        ...(isThread
          ? {}
          : {
              accessSince: canAccess ? Math.max(0, since) : 0,
              accessSpans: canAccess ? [{ from: Math.max(1, since + 1) }] : []
            })
      }
    }
    this.saveEntries({ ...data, [memberId]: chMap })
  }

  /** 身份在该频道从不参与变为参与（false → true）：从 atSeq + 1 起开放推送区间 */
  enterChannel(memberId: string, channel: string, atSeq?: number): void {
    if (!memberId || memberId === CHAT_USER || !CHANNEL_RE.test(channel)) return
    const seq = atSeq ?? this.lastSeq(channel)
    const data = this.entryData()
    const cur = data[memberId]?.[channel]
    const since = cur ? cur.since : 0
    const spans = ChatStore.openSpanAt(cur ? cur.spans : [], seq)
    const isThread = THREAD_RE.test(channel)
    const nextGrant: ChatChannelGrant = {
      ...(cur ?? {}),
      since,
      spans,
      ...(isThread
        ? {}
        : cur?.accessSpans !== undefined
          ? { accessSince: cur.accessSince ?? since, accessSpans: cur.accessSpans }
          : { accessSince: since, accessSpans: ChatStore.openSpanAt([], seq) })
    }
    this.saveEntries({ ...data, [memberId]: { ...(data[memberId] ?? {}), [channel]: nextGrant } })
  }

  /** 身份在该频道从参与变为不参与（true → false）：收口推送区间 spans；若仅退出灵感激荡仍保住主频道基础访问区间 accessSpans */
  leaveChannel(memberId: string, channel: string, atSeq?: number): void {
    if (!memberId || memberId === CHAT_USER || !CHANNEL_RE.test(channel)) return
    const seq = atSeq ?? this.lastSeq(channel)
    const data = this.entryData()
    const cur = data[memberId]?.[channel]
    const isThread = THREAD_RE.test(channel)
    if (!cur) {
      const spans: ChatGrantSpan[] = seq >= 1 ? [{ from: 1, to: seq }] : []
      const nextGrant: ChatChannelGrant = {
        since: 0,
        spans,
        ...(isThread ? {} : { accessSince: seq, accessSpans: [{ from: Math.max(1, seq + 1) }] })
      }
      this.saveEntries({ ...data, [memberId]: { ...(data[memberId] ?? {}), [channel]: nextGrant } })
      return
    }
    const spans = ChatStore.closeSpanAt(cur.spans, seq)
    this.saveEntries({ ...data, [memberId]: { ...(data[memberId] ?? {}), [channel]: { ...cur, spans } } })
  }

  /** 身份在主频道上的基础访问权（工作区成员 / 整台电脑）从无变有（false → true） */
  enterChannelAccess(memberId: string, channel: string, atSeq?: number): void {
    if (!memberId || memberId === CHAT_USER || !CHANNEL_RE.test(channel) || THREAD_RE.test(channel)) return
    const seq = atSeq ?? this.lastSeq(channel)
    const data = this.entryData()
    const cur = data[memberId]?.[channel]
    const accessSpans = ChatStore.openSpanAt(cur?.accessSpans ?? (cur ? cur.spans : []), seq)
    const nextGrant: ChatChannelGrant = {
      since: cur ? cur.since : 0,
      spans: cur ? cur.spans : [],
      accessSince: cur ? (cur.accessSince ?? cur.since) : 0,
      accessSpans
    }
    this.saveEntries({ ...data, [memberId]: { ...(data[memberId] ?? {}), [channel]: nextGrant } })
  }

  /** 身份在主频道上的基础访问权（工作区成员 / 整台电脑）从有变无（true → false） */
  leaveChannelAccess(memberId: string, channel: string, atSeq?: number): void {
    if (!memberId || memberId === CHAT_USER || !CHANNEL_RE.test(channel) || THREAD_RE.test(channel)) return
    const seq = atSeq ?? this.lastSeq(channel)
    const data = this.entryData()
    const cur = data[memberId]?.[channel]
    if (!cur) {
      const closed: ChatGrantSpan[] = seq >= 1 ? [{ from: 1, to: seq }] : []
      this.saveEntries({
        ...data,
        [memberId]: {
          ...(data[memberId] ?? {}),
          [channel]: { since: 0, spans: closed, accessSince: 0, accessSpans: closed.map((s) => ({ ...s })) }
        }
      })
      return
    }
    const baseAccess = cur.accessSpans ?? (cur.accessSince !== undefined ? [{ from: Math.max(1, cur.accessSince + 1) }] : cur.spans)
    const accessSpans = ChatStore.closeSpanAt(baseAccess, seq)
    this.saveEntries({
      ...data,
      [memberId]: {
        ...(data[memberId] ?? {}),
        [channel]: { ...cur, accessSince: cur.accessSince ?? cur.since, accessSpans }
      }
    })
  }

  /** 群外获准收到的私聊或用户显式 @定向消息：补记单点闭区间 [seq, seq]，不放开周围群聊 */
  private grantDirectSeq(memberId: string, channel: string, seq: number): void {
    if (!memberId || memberId === CHAT_USER || seq < 1 || this.entriesFileCorrupt) return
    const parsed = this.entryParsed()
    if (parsed.corruptMembers.has(memberId)) return
    const data = parsed.map
    const cur = data[memberId]?.[channel]
    if (!cur) return
    if (cur.spans.some((s) => seq >= s.from && (s.to === undefined || seq <= s.to))) return
    const spans = [...cur.spans.map((s) => ({ ...s })), { from: seq, to: seq }].sort((a, b) => a.from - b.from)
    const merged: ChatGrantSpan[] = []
    for (const s of spans) {
      const prev = merged[merged.length - 1]
      if (prev && prev.to !== undefined && s.to !== undefined && prev.to + 1 >= s.from) {
        prev.to = Math.max(prev.to, s.to)
      } else {
        merged.push(s)
      }
    }
    this.saveEntries({ ...data, [memberId]: { ...(data[memberId] ?? {}), [channel]: { ...cur, spans: merged } } })
  }

  private grantDirectForMessage(channel: string, m: GroupMessage): void {
    if (m.to && m.to !== CHAT_USER) {
      this.grantDirectSeq(m.to, channel, m.seq)
      return
    }
    if (!m.to && m.from.kind === 'user') {
      for (const id of m.mentions) {
        if (id === CHAT_USER || id === CHAT_EVERYONE) continue
        if (this.opts.canReceiveDirect && !this.opts.canReceiveDirect(id, channel)) continue
        this.grantDirectSeq(id, channel, m.seq)
      }
    }
  }

  /** 这条消息序号是否处于该成员在该频道的授权区间内 */
  allowsSeq(memberId: string, channel: string, seq: number): boolean {
    if (memberId === CHAT_USER) return true
    const rec = this.grantOf(memberId, channel)
    if (!rec) return true
    if (seq <= rec.since) return false
    return rec.spans.some((s) => seq >= s.from && (s.to === undefined || seq <= s.to))
  }

  /** 通知出队与投递瞬间复核：同时核验未读、当下频道权限、当下分工/参与受众（visible）与授权区间；合法用户单点照常放行 */
  canDeliverSeq(memberId: string, channel: string, seq: number): boolean {
    const w = who(memberId)
    if (this.isSeqRead(memberId, channel, seq)) return false
    if (THREAD_RE.test(channel) && !this.threadData().threads[channel]) return false
    const ch = this.channel(channel)
    const m = this.findMessageBySeq(ch, seq)
    if (!m || isOwn(m, w)) return false
    return this.visible(m, w.id) && this.inGrant(w.id, ch.name, m) && chatDelivers(m, w.id)
  }

  private inGrant(memberId: string, channel: string, m: GroupMessage): boolean {
    if (memberId === CHAT_USER) return true
    const rec = this.grantOf(memberId, channel)
    if (!rec) return true
    if (m.seq <= rec.since) return false
    if (m.from.id === memberId || m.to === memberId) return true
    return rec.spans.some((s) => m.seq >= s.from && (s.to === undefined || m.seq <= s.to))
  }

  private grantFloor(memberId: string, channel: string): number {
    if (memberId === CHAT_USER) return 0
    const rec = this.grantOf(memberId, channel)
    if (!rec) return 0
    return rec.spans.length ? Math.max(rec.since, rec.spans[0].from - 1) : rec.since
  }

  /** 成员当下是否处于该频道的开放可见状态（离群/未选中时不跨区间推进连续游标吞掉离群前未读） */
  private currentlyOpen(memberId: string, channel: string): boolean {
    if (memberId === CHAT_USER) return true
    if (this.opts.canAccessChannel && !this.opts.canAccessChannel(memberId, channel)) return false
    if (this.sitsOut(channel, memberId)) return false
    const rec = this.grantOf(memberId, channel)
    if (!rec) return true
    return rec.spans.length > 0 && rec.spans[rec.spans.length - 1].to === undefined
  }

  // ========== 值守目标公开发言事实（Step D / T-46 最小范围记录） ==========

  private channelFileBytes(channelName: string): number | undefined {
    const file = path.join(this.opts.dir, `${channelFileBase(channelName)}.jsonl`)
    try {
      return fs.statSync(file).size
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0
      return undefined
    }
  }

  private postFactsData(): PostFactsFile & { badChannels: Set<string> } {
    const raw: unknown = this.postFacts.get()
    const badChannels = new Set<string>()
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.postFactsCorrupt = true
      return { channels: {}, members: {}, badChannels }
    }
    const o = raw as Record<string, unknown>
    if (o.channels !== undefined && (!o.channels || typeof o.channels !== 'object' || Array.isArray(o.channels))) {
      this.postFactsCorrupt = true
      return { channels: {}, members: {}, badChannels }
    }
    if (o.members !== undefined && (!o.members || typeof o.members !== 'object' || Array.isArray(o.members))) {
      this.postFactsCorrupt = true
      return { channels: {}, members: {}, badChannels }
    }
    const channels: Record<string, PostFactChannelState> = {}
    if (o.channels) {
      for (const [ch, v] of Object.entries(o.channels as Record<string, unknown>)) {
        if (!CHANNEL_RE.test(ch)) continue
        if (!v || typeof v !== 'object' || Array.isArray(v)) {
          badChannels.add(ch)
          continue
        }
        const c = v as Record<string, unknown>
        if (
          typeof c.from === 'number' &&
          Number.isSafeInteger(c.from) &&
          c.from >= 0 &&
          typeof c.to === 'number' &&
          Number.isSafeInteger(c.to) &&
          c.to >= c.from &&
          typeof c.bytes === 'number' &&
          Number.isSafeInteger(c.bytes) &&
          c.bytes >= 0
        ) {
          channels[ch] = { from: c.from, to: c.to, bytes: c.bytes }
        } else {
          badChannels.add(ch)
        }
      }
    }
    const members: Record<string, PostFactMemberState> = {}
    if (o.members) {
      for (const [id, v] of Object.entries(o.members as Record<string, unknown>)) {
        if (!id || !v || typeof v !== 'object' || Array.isArray(v)) continue
        const m = v as Record<string, unknown>
        const posted: Record<string, number> = {}
        // posted 是成员记录的必需对象字段：缺失或非纯对象一律视为结构损坏，只保留能确认的合法正整数 posted，绝不用空表去证 none
        let badMemberStruct = false
        if (!m.posted || typeof m.posted !== 'object' || Array.isArray(m.posted)) {
          badMemberStruct = true
        } else {
          for (const [ch, seq] of Object.entries(m.posted as Record<string, unknown>)) {
            if (!CHANNEL_RE.test(ch) || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) {
              badMemberStruct = true
              continue
            }
            posted[ch] = seq
          }
        }
        let covered: { channel: string; since: number } | undefined
        if (!badMemberStruct && m.covered !== undefined) {
          if (m.covered && typeof m.covered === 'object' && !Array.isArray(m.covered)) {
            const cov = m.covered as Record<string, unknown>
            if (
              typeof cov.channel === 'string' &&
              CHANNEL_RE.test(cov.channel) &&
              typeof cov.since === 'number' &&
              Number.isSafeInteger(cov.since) &&
              cov.since >= 0
            ) {
              covered = { channel: cov.channel, since: cov.since }
            } else {
              badMemberStruct = true
            }
          } else {
            badMemberStruct = true
          }
        }
        if (covered || Object.keys(posted).length > 0) {
          members[id] = { ...(covered ? { covered } : {}), posted }
        }
      }
    }
    return { channels, members, badChannels }
  }

  private static isPublicAgentPost(msg: GroupMessage): boolean {
    if (msg.from.kind !== 'agent' || !msg.from.id || msg.from.id === CHAT_USER) return false
    if (msg.to) return false
    if (msg.kind) return false
    if (msg.audience && msg.audience.length === 0) return false
    return true
  }

  /** 判断某频道当下是否仍有「当前依然开启值守且以此频道为实际目标、尚未发言」的新身份在盯 */
  private hasActiveUnpostedWatcher(members: Record<string, PostFactMemberState>, channel: string): boolean {
    for (const [id, m] of Object.entries(members)) {
      if (m.covered?.channel !== channel || m.posted[channel]) continue
      if (this.opts.dutyTargetOf && this.opts.dutyTargetOf(id) !== channel) continue
      return true
    }
    return false
  }

  /**
   * 清理已离开初始覆盖目标的 covered 标记（关掉了值守或换去了别的群）：
   * 离开覆盖后不再继续盯旧群，即使以后再切回旧群、只要没有已证 posted 就一律答 unknown。
   */
  private pruneLeftCoverage(
    channels: Record<string, PostFactChannelState>,
    members: Record<string, PostFactMemberState>
  ): { channels: Record<string, PostFactChannelState>; members: Record<string, PostFactMemberState>; changed: boolean } {
    if (!this.opts.dutyTargetOf) return { channels, members, changed: false }
    let changed = false
    const nextMembers: Record<string, PostFactMemberState> = {}
    for (const [id, m] of Object.entries(members)) {
      if (m.covered && this.opts.dutyTargetOf(id) !== m.covered.channel) {
        changed = true
        if (Object.keys(m.posted).length > 0) {
          nextMembers[id] = { posted: m.posted }
        }
      } else {
        nextMembers[id] = m
      }
    }
    if (!changed) return { channels, members, changed: false }
    const nextChannels: Record<string, PostFactChannelState> = {}
    for (const [chName, cov] of Object.entries(channels)) {
      if (this.hasActiveUnpostedWatcher(nextMembers, chName)) nextChannels[chName] = cov
    }
    return { channels: nextChannels, members: nextMembers, changed: true }
  }

  /**
   * 用户在设置里动了这个身份的值守（关掉、重新开启、把值守群改到别处），bridge.updateAgent 调用：
   * 这个身份失去「从创建起连续在记」的依据（covered），已证的 posted 原样保留。之后即使马上改回来也只答 unknown，
   * 不会把用户后来重新开启误认成创建时首次。只动这一个身份，不扫别人；它原来盯的那个群没有别人在盯了，那个群的水位一起回收。
   * strict（新的值守目标要生效时）：旧依据还在就必须落盘清掉，写不成向上抛，调用方把这次设置退回。
   * 不是 strict（关掉值守时）：写不成不拦用户关，这次运行里把那个群标成拿不准；磁盘上旧依据还在，下次重新开启时走 strict 再清。
   */
  endDutyCoverage(memberId: string, strict = false): void {
    if (!memberId || memberId === CHAT_USER || this.postFactsCorrupt || !fs.existsSync(this.postFacts.file)) return
    const pf = this.postFactsData()
    const m = pf.members[memberId]
    if (!m?.covered) return
    const channel = m.covered.channel
    const { [memberId]: _gone, ...rest } = pf.members
    const members: Record<string, PostFactMemberState> = Object.keys(m.posted).length > 0 ? { ...rest, [memberId]: { posted: m.posted } } : rest
    const channels: Record<string, PostFactChannelState> = {}
    for (const [chName, cov] of Object.entries(pf.channels)) {
      if (chName !== channel || this.hasActiveUnpostedWatcher(members, chName)) channels[chName] = cov
    }
    try {
      this.writeStoreStrict(this.postFacts, { channels, members })
    } catch (e) {
      if (strict) throw e
      this.unverifiedPostChannels.add(channel)
      console.warn(`[chat] 结束值守发言事实的覆盖失败：${(e as Error).message}`)
    }
  }

  /**
   * 仅由 createAgent 在「新建身份且当时已开启网页值守」时调用：
   * 只给当时那唯一一个实际报到目标频道（targetChannel）记下基线，绝不枚举或打开其它无关频道，也不给普通身份建档。
   * 若目标频道加载时已存在读取失败或坏行缺口，不建立可证 none 的覆盖，后续查询自然答 unknown。
   */
  initDutyPostFact(memberId: string, targetChannel: string): void {
    if (!memberId || memberId === CHAT_USER || !CHANNEL_RE.test(targetChannel)) return
    if (THREAD_RE.test(targetChannel) && !this.threadData().threads[targetChannel]) return
    const pf = this.postFactsData()
    const ch = this.channel(targetChannel)
    if (this.incompletePostChannels.has(targetChannel) || ch.dirty || ch.pending.length > 0) {
      return
    }
    const bytes = this.channelFileBytes(targetChannel)
    if (bytes === undefined) return
    const prevCov = pf.channels[targetChannel]
    const nextCov: PostFactChannelState =
      prevCov &&
      !pf.badChannels.has(targetChannel) &&
      prevCov.to === ch.lastSeq &&
      !this.unverifiedPostChannels.has(targetChannel)
        ? { from: prevCov.from, to: ch.lastSeq, bytes }
        : { from: ch.lastSeq, to: ch.lastSeq, bytes }
    const prevMember = pf.members[memberId]
    this.writeStoreStrict(this.postFacts, {
      channels: { ...pf.channels, [targetChannel]: nextCov },
      members: {
        ...pf.members,
        [memberId]: {
          covered: { channel: targetChannel, since: ch.lastSeq },
          posted: { ...(prevMember?.posted ?? {}) }
        }
      }
    })
  }

  private recordMessagePostFact(ch: Channel, prevLastSeq: number, msg: GroupMessage, flushedOk: boolean): void {
    const isPublic = ChatStore.isPublicAgentPost(msg)
    const rawPf = this.postFactsCorrupt
      ? { channels: {}, members: {}, badChannels: new Set<string>() }
      : this.postFactsData()
    const pruned = this.postFactsCorrupt
      ? { channels: rawPf.channels, members: rawPf.members, changed: false }
      : this.pruneLeftCoverage(rawPf.channels, rawPf.members)

    // 仅当发言者【此刻开启着网页值守且本频道正是其当下实际报到目标】、且此前尚未记过已证 posted 时，才新建 posted 事实（不逐条重复刷新，关/换后旧群不记）
    const senderDutyTarget = isPublic ? this.opts.dutyTargetOf?.(msg.from.id) : undefined
    const alreadyProvenPosted =
      Boolean(this.memoryPosted.get(msg.from.id)?.has(ch.name)) ||
      Boolean(pruned.members[msg.from.id]?.posted[ch.name])
    const isNewDutyTargetPost = isPublic && senderDutyTarget === ch.name && !alreadyProvenPosted
    const watchingChannel =
      this.hasActiveUnpostedWatcher(pruned.members, ch.name) || (this.pendingPostSenders.get(ch.name)?.size ?? 0) > 0

    if (!isNewDutyTargetPost && !watchingChannel) {
      if (pruned.changed && !this.postFactsCorrupt && fs.existsSync(this.postFacts.file)) {
        const prevRaw = structuredClone(this.postFacts.get())
        try {
          this.postFacts.set({ channels: pruned.channels, members: pruned.members })
        } catch {
          ;(this.postFacts as unknown as { data: PostFactsFile }).data = prevRaw
        }
      }
      return
    }

    if (!flushedOk) {
      this.unverifiedPostChannels.add(ch.name)
      if (isNewDutyTargetPost) {
        let pend = this.pendingPostSenders.get(ch.name)
        if (!pend) {
          pend = new Set()
          this.pendingPostSenders.set(ch.name, pend)
        }
        pend.add(msg.from.id)
      }
      return
    }

    const rawPend = this.pendingPostSenders.get(ch.name)
    this.pendingPostSenders.delete(ch.name)
    const flushedSenders = new Set<string>()
    if (rawPend) {
      for (const id of rawPend) {
        // 刷盘时若仍未有已证记录且当时已作为目标挂起，只在仍开启且指向本群时落新事实
        if (!this.opts.dutyTargetOf || this.opts.dutyTargetOf(id) === ch.name) {
          flushedSenders.add(id)
        }
      }
    }
    if (isNewDutyTargetPost) flushedSenders.add(msg.from.id)

    for (const senderId of flushedSenders) {
      let set = this.memoryPosted.get(senderId)
      if (!set) {
        set = new Set()
        this.memoryPosted.set(senderId, set)
      }
      set.add(ch.name)
    }

    if (this.postFactsCorrupt) {
      this.unverifiedPostChannels.add(ch.name)
      return
    }

    const nextMembers: Record<string, PostFactMemberState> = { ...pruned.members }
    for (const senderId of flushedSenders) {
      const prevM = nextMembers[senderId]
      // 已经有了 posted[ch.name] 正证据后，该群不再需要 covered 基线
      const keepCovered = prevM?.covered && prevM.covered.channel !== ch.name ? prevM.covered : undefined
      nextMembers[senderId] = {
        ...(keepCovered ? { covered: keepCovered } : {}),
        posted: { ...(prevM?.posted ?? {}), [ch.name]: prevM?.posted?.[ch.name] ?? ch.lastSeq }
      }
    }

    const nextChannels: Record<string, PostFactChannelState> = { ...pruned.channels }
    if (
      !this.incompletePostChannels.has(ch.name) &&
      !rawPf.badChannels.has(ch.name) &&
      this.hasActiveUnpostedWatcher(nextMembers, ch.name)
    ) {
      const bytes = this.channelFileBytes(ch.name)
      const prevCov = pruned.channels[ch.name]
      const wasClean = bytes !== undefined && !this.unverifiedPostChannels.has(ch.name) && !ch.dirty && ch.pending.length === 0
      if (wasClean && prevCov && prevCov.to === prevLastSeq) {
        nextChannels[ch.name] = { from: prevCov.from, to: ch.lastSeq, bytes }
      } else if (wasClean && prevLastSeq === 0) {
        nextChannels[ch.name] = { from: 0, to: ch.lastSeq, bytes }
      } else {
        delete nextChannels[ch.name]
        this.unverifiedPostChannels.add(ch.name)
      }
    } else {
      delete nextChannels[ch.name]
    }

    const prevRaw = structuredClone(this.postFacts.get())
    try {
      this.postFacts.set({ channels: nextChannels, members: nextMembers })
      if (!ch.dirty && ch.pending.length === 0 && !this.incompletePostChannels.has(ch.name)) {
        this.unverifiedPostChannels.delete(ch.name)
      }
    } catch (e) {
      ;(this.postFacts as unknown as { data: PostFactsFile }).data = prevRaw
      this.unverifiedPostChannels.add(ch.name)
      console.warn(`[chat] 保存值守发言事实失败：${(e as Error).message}`)
    }
  }

  private syncPostFactOnLoad(ch: Channel): void {
    if (ch.dirty) this.unverifiedPostChannels.add(ch.name)
    if (this.postFactsCorrupt || !fs.existsSync(this.postFacts.file)) return
    const pf = this.postFactsData()
    const cov = pf.channels[ch.name]
    if (!cov) return
    const bytes = this.channelFileBytes(ch.name) ?? -1
    if (cov.to !== ch.lastSeq || ch.dirty) {
      const prevRaw = structuredClone(this.postFacts.get())
      try {
        this.postFacts.set({
          channels: { ...pf.channels, [ch.name]: { from: ch.lastSeq, to: ch.lastSeq, bytes } },
          members: pf.members
        })
      } catch {
        ;(this.postFacts as unknown as { data: PostFactsFile }).data = prevRaw
        this.unverifiedPostChannels.add(ch.name)
      }
    }
  }

  private refreshPostFactBytesAfterArchive(ch: Channel): void {
    if (this.postFactsCorrupt || !fs.existsSync(this.postFacts.file)) return
    const pf = this.postFactsData()
    const cov = pf.channels[ch.name]
    if (!cov || cov.to !== ch.lastSeq) return
    const bytes = this.channelFileBytes(ch.name) ?? -1
    const prevRaw = structuredClone(this.postFacts.get())
    try {
      this.postFacts.set({
        channels: { ...pf.channels, [ch.name]: { ...cov, bytes } },
        members: pf.members
      })
    } catch {
      ;(this.postFacts as unknown as { data: PostFactsFile }).data = prevRaw
      this.unverifiedPostChannels.add(ch.name)
    }
  }

  private cleanupPostFactsChannel(channel: string, deletedThread: boolean, lastSeq: number): void {
    this.unverifiedPostChannels.delete(channel)
    this.pendingPostSenders.delete(channel)
    if (this.postFactsCorrupt || !fs.existsSync(this.postFacts.file)) return
    const pf = this.postFactsData()
    if (deletedThread) {
      for (const set of this.memoryPosted.values()) set.delete(channel)
      const hasAny =
        channel in pf.channels ||
        Object.values(pf.members).some((m) => m.covered?.channel === channel || channel in m.posted)
      if (!hasAny) return
      const { [channel]: _c, ...restChannels } = pf.channels
      const nextMembers: Record<string, PostFactMemberState> = {}
      for (const [id, m] of Object.entries(pf.members)) {
        const { [channel]: _p, ...restPosted } = m.posted
        const nextCovered = m.covered && m.covered.channel !== channel ? m.covered : undefined
        if (nextCovered || Object.keys(restPosted).length > 0) {
          nextMembers[id] = { ...(nextCovered ? { covered: nextCovered } : {}), posted: restPosted }
        }
      }
      try {
        this.postFacts.set({ channels: restChannels, members: nextMembers })
      } catch (e) {
        console.warn(`[chat] 清理会话发言事实失败：${(e as Error).message}`)
      }
    } else if (channel in pf.channels) {
      const prevCov = pf.channels[channel]!
      const nextCov: PostFactChannelState =
        prevCov.to === lastSeq ? { from: prevCov.from, to: lastSeq, bytes: 0 } : { from: lastSeq, to: lastSeq, bytes: 0 }
      try {
        this.postFacts.set({ channels: { ...pf.channels, [channel]: nextCov }, members: pf.members })
      } catch (e) {
        console.warn(`[chat] 更新清空后发言事实失败：${(e as Error).message}`)
      }
    }
  }

  /**
   * 回答「memberId 在 channel 里是否成功公开发过言」（O(1) 只查现成最小记录，绝不扫描消息内容）：
   * - posted：该值守身份在该目标群至少有一条已成功写入磁盘的公开消息（含副连接发言，不含私聊/回执/自动事件/空受众）
   * - none：新建时即开启值守且当时实际报到目标正是 channel，从创建至今连续无缺口、无未决写盘，可证明一条都没有
   * - unknown：普通身份、老身份、建后才开启值守、建后切换到此前未覆盖的群、存在缺口/未决写盘或记录损坏
   */
  publicPostFact(memberId: string, channel: string): ChatPostFact {
    if (!memberId || memberId === CHAT_USER || !CHANNEL_RE.test(channel)) return 'unknown'
    if (THREAD_RE.test(channel) && !this.threadData().threads[channel]) return 'unknown'
    if (this.memoryPosted.get(memberId)?.has(channel)) return 'posted'
    if (this.postFactsCorrupt) return 'unknown'
    const rawPf = this.postFactsData()
    const pruned = this.pruneLeftCoverage(rawPf.channels, rawPf.members)
    if (pruned.changed && fs.existsSync(this.postFacts.file)) {
      const prevRaw = structuredClone(this.postFacts.get())
      try {
        this.postFacts.set({ channels: pruned.channels, members: pruned.members })
      } catch {
        ;(this.postFacts as unknown as { data: PostFactsFile }).data = prevRaw
      }
    }
    const pf = { channels: pruned.channels, members: pruned.members }
    const rec = pf.members[memberId]
    if (!rec) return 'unknown'
    const postedSeq = rec.posted[channel]
    if (typeof postedSeq === 'number' && Number.isSafeInteger(postedSeq) && postedSeq > 0) {
      return 'posted'
    }
    if (!rec.covered || rec.covered.channel !== channel) return 'unknown'
    if (this.opts.dutyTargetOf && this.opts.dutyTargetOf(memberId) !== channel) return 'unknown'
    if (
      this.incompletePostChannels.has(channel) ||
      rawPf.badChannels.has(channel) ||
      this.unverifiedPostChannels.has(channel) ||
      (this.pendingPostSenders.get(channel)?.size ?? 0) > 0
    ) {
      return 'unknown'
    }
    const birthSeq = rec.covered.since
    const cov = pf.channels[channel]
    const loaded = this.channels.get(channel)
    if (loaded) {
      if (loaded.dirty || loaded.pending.length > 0) return 'unknown'
      if (loaded.lastSeq === 0 && birthSeq === 0) return 'none'
      if (!cov) return 'unknown'
      if (cov.to !== loaded.lastSeq || cov.from > birthSeq) return 'unknown'
      return 'none'
    }
    const diskBytes = this.channelFileBytes(channel)
    if (diskBytes === undefined) return 'unknown'
    if (diskBytes === 0 && this.floor(channel) === 0 && birthSeq === 0 && (!cov || (cov.to === 0 && cov.bytes === 0))) {
      return 'none'
    }
    if (!cov || cov.bytes < 0 || cov.bytes !== diskBytes) return 'unknown'
    if (cov.from > birthSeq) return 'unknown'
    return 'none'
  }

  snapshotTransaction(): ChatTransactionSnapshot {
    return {
      threads: this.snapStore(this.threadStore),
      leads: this.snapStore(this.leads),
      teams: this.snapStore(this.teams),
      entries: this.snapStore(this.entries),
      cursors: this.snapStore(this.cursors),
      soloCursors: this.snapStore(this.soloCursors),
      postFacts: this.snapStore(this.postFacts)
    }
  }

  rollbackTransaction(snap: ChatTransactionSnapshot, createdChannel?: string): void {
    if (createdChannel) {
      const ch = this.channels.get(createdChannel)
      this.channels.delete(createdChannel)
      this.unverifiedPostChannels.delete(createdChannel)
      this.incompletePostChannels.delete(createdChannel)
      this.pendingPostSenders.delete(createdChannel)
      for (const set of this.memoryPosted.values()) set.delete(createdChannel)
      const file = ch?.file ?? path.join(this.opts.dir, `${channelFileBase(createdChannel)}.jsonl`)
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file)
      } catch {
        // 忽略清理失败
      }
    }
    this.threadCache = undefined
    this.entryCache = undefined
    this.restoreStore(this.threadStore, snap.threads as ChatStoreSnapItem<ThreadsFile>)
    this.restoreStore(this.leads, snap.leads as ChatStoreSnapItem<Record<string, string>>)
    this.restoreStore(this.teams, snap.teams as ChatStoreSnapItem<Record<string, string[]>>)
    this.restoreStore(this.entries, snap.entries as ChatStoreSnapItem<Record<string, Record<string, ChatChannelGrant>>>)
    this.restoreStore(this.cursors, snap.cursors as ChatStoreSnapItem<Record<string, Record<string, number>>>)
    this.restoreStore(this.soloCursors, snap.soloCursors as ChatStoreSnapItem<Record<string, Record<string, number[]>>>)
    this.restoreStore(this.postFacts, snap.postFacts as ChatStoreSnapItem<PostFactsFile>)
  }

  emitSent(msg: GroupMessage): void {
    const ch = this.channel(msg.channel)
    try {
      this.opts.onChange?.(msg)
    } catch (e) {
      console.warn(`[chat] 通知新消息失败：${(e as Error).message}`)
    }
    this.wake(ch, msg)
  }

  /**
   * viewer 能不能看到这条：照 chatVisible；另外，带 audience 的消息频道当前的主脑总能看到。
   * audience 是空的那种（没选进分工的成员发的，只给用户看）主脑也看不到。
   * 若存在入场授权区间记录：已撤权或处于移出再加回的无权空档期内的群聊一律不可见；当前在群成员往前翻首次入场前的历史照常按本频道权限可见
   */
  private visible(m: GroupMessage, viewer: string): boolean {
    if (viewer !== CHAT_USER && this.opts.canAccessChannel && !this.opts.canAccessChannel(viewer, m.channel)) return false
    if (this.hiddenFromOutsider(m, viewer)) return false
    const base = chatVisible(m, viewer) || (!!m.audience && m.audience.length > 0 && !m.to && this.lead(m.channel) === viewer)
    if (!base) return false
    if (viewer === CHAT_USER || m.from.id === viewer || m.to === viewer) return true
    const rec = this.grantOf(viewer, m.channel)
    if (!rec) return true
    if (rec.spans.some((s) => m.seq >= s.from && (s.to === undefined || m.seq <= s.to))) return true
    if (!rec.spans.length) return false
    const currentlyIn = rec.spans[rec.spans.length - 1].to === undefined
    if (!currentlyIn) return false
    // 当前已在讨论中：默认收信/未读/唤醒/通知已在入口由 inGrant 严格按 spans 过滤（绝不推 B）；
    // 显式翻阅（after / before / query）对子会话私群只放创建即受邀前历史，对主频道/大厅仅放当时已具备基础访问权期间的公开消息（上方 base 已挡私聊与受限 audience）
    if (THREAD_RE.test(m.channel)) return m.seq <= rec.since
    const accessFloor = rec.accessSince ?? rec.since
    if (m.seq <= accessFloor) return true
    const accSpans = rec.accessSpans
    if (!accSpans) return false
    return accSpans.some((s) => m.seq >= s.from && (s.to === undefined || m.seq <= s.to))
  }

  // ========== 加载与写盘 ==========

  private channel(name = CHAT_CHANNEL): Channel {
    if (!CHANNEL_RE.test(name)) throw new ToolError('INVALID_ARGS', `频道 ${name} 不合法`)
    if (THREAD_RE.test(name) && !this.threadData().threads[name]) throw new ToolError('NOT_FOUND', '这个会话不存在，可能已被删除')
    let ch = this.channels.get(name)
    if (!ch) {
      ch = this.load(name)
      this.channels.set(name, ch)
    }
    return ch
  }

  private load(name: string): Channel {
    const file = path.join(this.opts.dir, `${channelFileBase(name)}.jsonl`)
    const ch: Channel = { name, file, messages: [], lastSeq: 0, lastTs: 0, pending: [], dirty: false, archivedThrough: 0 }
    let raw = ''
    let readFailed = false
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        readFailed = true
        console.warn(`[chat] 读取 ${file} 失败：${(e as Error).message}`)
      }
    }
    let bad = 0
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const m = JSON.parse(line) as GroupMessage
        // 归档重写失败时可能留下重复行：seq 不递增的跳过
        if (typeof m.seq !== 'number' || m.seq <= ch.lastSeq) continue
        ch.messages.push(m)
        ch.lastSeq = m.seq
        ch.lastTs = Math.max(ch.lastTs, m.ts)
      } catch {
        bad++
      }
    }
    if (bad) console.warn(`[chat] ${file} 里有 ${bad} 行解析失败，已跳过`)
    // 文件末尾不是换行（上次写到一半）：下次追加前先补换行
    ch.dirty = raw.length > 0 && !raw.endsWith('\n')
    // 非「文件本来不存在」的读取错误、坏行或脏尾都视为不完整缺口，严禁拿内存里的空列表当可证的 none
    if (readFailed || bad > 0 || ch.dirty) {
      this.incompletePostChannels.add(name)
    }
    // 主文件被清空过：seq 接着归档往下排
    if (!ch.messages.length) ch.lastSeq = Math.max(this.archivedMaxSeq(name), this.threadData().floors[name] ?? 0)
    ch.archivedThrough = ch.messages.length ? ch.messages[0].seq - 1 : ch.lastSeq
    const sidecar = file + '.summary.json'
    if (fs.existsSync(sidecar)) {
      try {
        const saved = JSON.parse(fs.readFileSync(sidecar, 'utf8')) as StoredSummary
        const s = saved.summary
        if (saved.channel === name && saved.floor === this.floor(name) && s.fromSeq > saved.floor && s.throughSeq >= s.fromSeq &&
          s.throughSeq <= ch.lastSeq && Number.isSafeInteger(s.rev) && s.rev > 0 && typeof s.text === 'string' && s.text.length <= GROUP_SUMMARY_LIMIT &&
          typeof s.handoffApproved === 'boolean' && saved.participants && typeof saved.participants === 'object') ch.summary = saved
      } catch {
        console.warn('[chat] 阶段摘要读取失败，保留原文：', name)
      }
    }
    this.syncPostFactOnLoad(ch)
    return ch
  }

  private archiveDir(): string {
    return path.join(this.opts.dir, 'archive')
  }

  private archivedMaxSeq(name: string): number {
    let max = 0
    const base = channelFileBase(name)
    try {
      for (const f of fs.readdirSync(this.archiveDir())) {
        // 工作区 id 里可能有 -，按「前缀-8 位日期.jsonl」精确匹配
        if (!f.startsWith(`${base}-`) || !/^\d{8}\.jsonl$/.test(f.slice(base.length + 1))) continue
        let content = ''
        try {
          content = fs.readFileSync(path.join(this.archiveDir(), f), 'utf8')
        } catch {
          this.incompletePostChannels.add(name)
          continue
        }
        for (const line of content.split('\n')) {
          try {
            if (line.trim()) max = Math.max(max, (JSON.parse(line) as GroupMessage).seq || 0)
          } catch {
            this.incompletePostChannels.add(name)
          }
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.incompletePostChannels.add(name)
      }
    }
    return max
  }

  /** 把没写进去的行追加到 jsonl；失败留着下次再写（strict=true 时直接抛错供外层事务回滚）。返回是否全部成功落盘 */
  private flush(ch: Channel, strict = false): boolean {
    if (!ch.pending.length) return true
    const text = (ch.dirty ? '\n' : '') + ch.pending.join('')
    try {
      fs.appendFileSync(ch.file, text, 'utf8')
      ch.pending = []
      ch.dirty = false
      return true
    } catch (e) {
      if (strict) throw e
      // 可能写了一半：下次先补换行，加载时按 seq 去重
      ch.dirty = true
      console.warn(`[chat] 写入 ${ch.file} 失败，消息先留在内存里：${(e as Error).message}`)
      return false
    }
  }

  /** 超过上限时把最旧的一半挪进 archive/<频道>-<日期>.jsonl，主文件只留新的一半 */
  private maybeArchive(ch: Channel): void {
    if (ch.messages.length <= this.max) return
    const cut = Math.floor(ch.messages.length / 2)
    const old = ch.messages.slice(0, cut)
    const keep = ch.messages.slice(cut)
    try {
      const toArchive = old.filter((m) => m.seq > ch.archivedThrough)
      if (toArchive.length) {
        fs.mkdirSync(this.archiveDir(), { recursive: true })
        const d = new Date(this.now())
        const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
        fs.appendFileSync(path.join(this.archiveDir(), `${channelFileBase(ch.name)}-${day}.jsonl`), toArchive.map((m) => JSON.stringify(m) + '\n').join(''), 'utf8')
        ch.archivedThrough = old[old.length - 1].seq
      }
      const tmp = `${ch.file}.tmp`
      fs.writeFileSync(tmp, keep.map((m) => JSON.stringify(m) + '\n').join(''), 'utf8')
      fs.renameSync(tmp, ch.file)
      // 重写后的主文件已经包含了还没写进去的行
      ch.messages = keep
      ch.pending = []
      ch.dirty = false
      this.refreshPostFactBytesAfterArchive(ch)
    } catch (e) {
      console.warn(`[chat] 归档 ${ch.name} 失败，下次再试：${(e as Error).message}`)
    }
  }

  // ========== 发送 ==========

  /** 私聊对象：成员名字或 id（不区分大小写、忽略空格），或 user / 用户 / 我 / 你；找不到返回 undefined */
  resolveMember(key: string): string | undefined {
    const k = norm(key.replace(/^[@＠]/, ''))
    if (!k) return undefined
    if (USER_ALIASES.includes(k)) return CHAT_USER
    const ms = this.opts.members()
    return (ms.find((m) => m.id.toLowerCase() === k) ?? ms.find((m) => norm(m.name) === k))?.id
  }

  /**
   * 找被引用的消息：ref 是消息 id，或这个频道里的序号（数字、'12'、'#12'；消息 id 都是 m_ 开头，不会和序号混）。
   * 不存在、已经归档、或者 viewer 看不到（别人的私聊）都报 NOT_FOUND
   */
  private resolveReply(ch: Channel, ref: string | number, viewer: string): GroupMessage {
    const raw = String(ref).trim()
    const bySeq = /^[#＃]?(\d{1,15})$/.exec(raw)
    const seq = bySeq ? Number(bySeq[1]) : undefined
    const r = seq !== undefined ? ch.messages.find((m) => m.seq === seq) : ch.messages.find((m) => m.id === raw)
    if (!r || !this.visible(r, viewer)) {
      throw new ToolError(
        'NOT_FOUND',
        seq !== undefined
          ? `引用的消息（序号 ${seq}）在这个频道里不存在或你看不到；序号是频道内的，要和消息在同一个频道，太早的消息归档后不能引用`
          : `引用的消息 ${raw} 不存在或你看不到`
      )
    }
    return r
  }

  /** client_msg_id 的去重键与载荷指纹；没给返回 undefined，格式不对报 INVALID_ARGS */
  private clientMsgOf(from: ChatSender, input: ChatSendInput, channel: string, text: string): { k: string; h: string } | undefined {
    if (input.clientMsgId == null) return undefined
    const id = String(input.clientMsgId).trim()
    if (!id) return undefined
    if (!CLIENT_MSG_ID_RE.test(id)) throw new ToolError('INVALID_ARGS', 'client_msg_id 只能是 1 到 128 位的字母、数字或 . _ : -')
    const ch = this.channel(channel).name
    const to = input.to == null ? '' : String(input.to).trim()
    const replyTo = input.replyTo == null ? '' : String(input.replyTo).trim()
    const rawAtt: unknown = input.attachments
    const att = Array.isArray(rawAtt) ? rawAtt.map((a) => (a && typeof a === 'object' ? String((a as { id?: unknown }).id ?? '') : String(a))) : []
    const h = crypto.createHash('sha256').update(JSON.stringify([text, to, replyTo, att, input.receipt === true])).digest('hex').slice(0, 32)
    return { k: `${from.id}\u0000${ch}\u0000${id}`, h }
  }

  /** 同键发过：载荷一致返回那条消息（内存里没有了就按记录还原），载荷不同报 CONFLICT；没发过返回 undefined */
  private clientMsgHit(key: { k: string; h: string }, text: string): GroupMessage | undefined {
    const raw: unknown = this.clientMsgs.get().entries
    const e = Array.isArray(raw) ? (raw as ClientMsgEntry[]).find((x) => !!x && typeof x === 'object' && x.k === key.k) : undefined
    if (!e || !e.m || typeof e.m !== 'object') return undefined
    if (e.h !== key.h) throw new ToolError('CONFLICT', '同一个 client_msg_id 不能用于不同内容的消息')
    const live = typeof e.m.channel === 'string' ? this.channel(e.m.channel).messages.find((m) => m.id === e.m.id) : undefined
    return live ?? ({ ...e.m, text } as GroupMessage)
  }

  private rememberClientMsg(key: { k: string; h: string }, msg: GroupMessage): void {
    const raw: unknown = this.clientMsgs.get().entries
    const prev = Array.isArray(raw) ? (raw as ClientMsgEntry[]).filter((x) => !!x && typeof x === 'object' && x.k !== key.k) : []
    const m: Partial<GroupMessage> = { ...msg }
    delete m.text
    const entries = [...prev, { k: key.k, h: key.h, m: m as Omit<GroupMessage, 'text'> }].slice(-CLIENT_MSG_KEEP)
    try {
      this.clientMsgs.set({ entries })
    } catch (e) {
      // 消息已经落下了：幂等记录写不进去只记日志，不让这次发送报错
      console.warn(`[chat] 保存 client_msg_id 记录失败：${(e as Error).message}`)
    }
  }

  send(from: ChatSender, input: ChatSendInput, channel = CHAT_CHANNEL): GroupMessage {
    const text = String(input.text ?? '').trim()
    // 重试同一条（回包丢了再发）：同键同载荷直接还原第一次的结果，不再限频、不再叫醒别人
    const dedupe = this.clientMsgOf(from, input, channel, text)
    if (dedupe) {
      const hit = this.clientMsgHit(dedupe, text)
      if (hit) return hit
    }
    // 图片附件一律过图片存储核对（存过才算，元信息以磁盘上的为准），调用方给的元信息不直接进消息
    const rawAtt: unknown = input.attachments
    const hasAtt = Array.isArray(rawAtt) ? rawAtt.length > 0 : rawAtt !== undefined && rawAtt !== null
    const resolver = this.opts.attachments
    if (hasAtt && !resolver) throw new ToolError('INVALID_ARGS', '这里发不了图片（没有接图片存储）')
    const attachments = hasAtt && resolver ? resolver.resolve(rawAtt) : []
    if (!text && !attachments.length) throw new ToolError('INVALID_ARGS', 'text 不能为空')
    if (text.length > MAX_CHAT_CHARS) throw new ToolError('TOO_LARGE', `一条消息不能超过 ${MAX_CHAT_CHARS} 字，请拆开发`)
    const ch = this.channel(channel)
    if (this.thread(ch.name)?.archived) throw new ToolError('INVALID_ARGS', '这个会话已归档，不能再发言；要继续用先让用户恢复它')
    let to: string | undefined
    if (input.to !== undefined && String(input.to).trim()) {
      to = this.resolveMember(String(input.to))
      if (!to) throw new ToolError('NOT_FOUND', `找不到成员「${input.to}」，用 team_list 看成员名字`)
      if (to === from.id) throw new ToolError('INVALID_ARGS', '不能私聊自己')
      // 私聊不分频道，都在大厅
      if (ch.name !== CHAT_CHANNEL) throw new ToolError('INVALID_ARGS', '私聊只能发在大厅（channel=general），不要同时指定工作区频道')
    }
    const reply = input.replyTo !== undefined && input.replyTo !== null && input.replyTo !== '' ? this.resolveReply(ch, input.replyTo, from.id) : undefined
    // 回复私聊：AI 不带 to（或 to 不是那条私聊的另一方）就会把回复公开发进频道或转给第三方。
    // 客户端缓存丢了路由时最容易走到这里，宁可拒发，也不悄悄扩大可见范围。用户本人不受限
    if (reply?.to && from.kind !== 'user') {
      const parties = [reply.from.id, reply.to].filter((id) => id !== from.id)
      if (!to || !parties.includes(to)) {
        const peer = parties[0] ?? reply.to
        throw new ToolError(
          'INVALID_ARGS',
          `被回复的消息 ${reply.id} 是私聊：回复也必须私聊给对方（to=${peer}，channel 不传或填 general），不能公开发到频道，也不能转给第三方`
        )
      }
    }
    const receipt = input.receipt === true
    if (receipt && attachments.length) throw new ToolError('INVALID_ARGS', '回执不能带图片；要发图就发普通消息，不带 receipt')
    if (receipt && text.length > CHAT_RECEIPT_CHARS) {
      throw new ToolError('TOO_LARGE', `回执最多 ${CHAT_RECEIPT_CHARS} 字（现在 ${text.length} 字）；要说的多就发普通消息，不带 receipt`)
    }
    const members = this.opts.members()
    let mentions = [...new Set([...parseMentions(text, members), ...(input.extraMentions ?? []).filter((id) => members.some((m) => m.id === id))])]
    if (receipt) {
      // 回执只送给点名到的人：群发的 @ 不算数；它回复的那条消息的作者算点名到
      mentions = mentions.filter((id) => id !== CHAT_EVERYONE)
      if (reply && reply.from.id !== from.id && !mentions.includes(reply.from.id)) mentions.push(reply.from.id)
      if (!to && !mentions.length) {
        throw new ToolError('INVALID_ARGS', 'receipt=true 的消息要有收的人：带 reply_to（回给那条消息的作者），或在正文里 @ 一个成员，或用 to 私聊；不然谁也收不到')
      }
    }
    // 代理模式：定下这条消息谁能看到
    const leadId = this.lead(ch.name)
    let audience: string[] | undefined
    if (leadId) {
      const leadName = members.find((m) => m.id === leadId)?.name ?? leadId
      // 用户选过子代理：只有主脑和选中的算这次分工的人；没选过就是主脑以外都算
      const picked = this.subs(ch.name)
      const inTeam = (id: string): boolean => id === leadId || !picked || picked.includes(id)
      const isUser = from.kind === 'user'
      const isLead = !isUser && from.id === leadId
      const outsider = !isUser && !inTeam(from.id)
      if (to) {
        // 私聊（只在大厅）：子代理只能找主脑或用户；主脑只能找子代理或用户；没选进分工的只能找用户
        if (outsider && to !== CHAT_USER) {
          throw new ToolError('FORBIDDEN', `这个频道现在是「代理模式」，这次分工没有选你（主脑是 ${leadName}）：你在这里只能找用户（to=user）`)
        }
        if (isLead && to !== CHAT_USER && !inTeam(to)) {
          const toName = members.find((m) => m.id === to)?.name ?? to
          throw new ToolError('FORBIDDEN', `${toName} 不在这个频道的子代理名单里，不能私聊它。要找它，请用户把它加进子代理`)
        }
        if (!isUser && !isLead && !outsider && to !== leadId && to !== CHAT_USER) {
          throw new ToolError('FORBIDDEN', `这个频道现在是「代理模式」：你只和主脑 ${leadName} 联系，不能私聊别的成员。有事发给 ${leadName}（to=${leadName}，或直接在频道里发）`)
        }
      } else if (isUser || isLead) {
        // 主脑 @ 不到没选进分工的成员（点名去掉）；用户点名谁都送到
        if (isLead && picked) mentions = mentions.filter((id) => id === CHAT_USER || id === CHAT_EVERYONE || inTeam(id))
        if (mentions.includes(CHAT_EVERYONE)) {
          // @所有人：这次分工的全员。没选过子代理就是频道里所有人（不记 audience），选过就只到主脑和子代理；
          // 同一句里用户另外点了名的名单外成员照样送到（主脑点的名单外成员上面已经去掉了，加不进来）
          if (picked) audience = [...new Set([leadId, ...picked, ...mentions.filter((id) => id !== CHAT_USER && id !== CHAT_EVERYONE)])]
        } else {
          // @谁就只送给谁；谁都不 @ 的只有主脑和用户看到。
          // 用户谁都不 @：就是说给主脑的，算点名给它（通知带全文，等「点名给我的」也等得到）
          if (isUser && !mentions.some((id) => id !== CHAT_USER)) mentions.push(leadId)
          audience = [...new Set([leadId, ...mentions.filter((id) => id !== CHAT_USER)])]
        }
      } else if (outsider) {
        // 没选进分工的成员：只有用户看得到（audience 是空的，主脑也不收）。@成员、@所有人 不算数
        mentions = mentions.filter((id) => id === CHAT_USER)
        audience = []
      } else {
        // 子代理：只送给主脑（用户总能看到）。@别的成员、@所有人 不算数；主脑算被点名，好让它及时看到
        mentions = mentions.filter((id) => id === leadId || id === CHAT_USER)
        if (!mentions.includes(leadId)) mentions.push(leadId)
        audience = [leadId]
      }
    } else if (!to && from.kind !== 'user') {
      // 灵感激荡、用户挑了参与的 AI：参与的人 @ 不到外面的成员；外面的成员发的只有用户看到。用户点名谁都送到
      const team = this.participants(ch.name)
      if (team) {
        if (team.includes(from.id)) mentions = mentions.filter((id) => id === CHAT_USER || id === CHAT_EVERYONE || team.includes(id))
        else {
          mentions = mentions.filter((id) => id === CHAT_USER)
          audience = []
        }
      }
    }
    const via = typeof from.via === 'string' && CHAT_READER_RE.test(from.via) ? from.via : undefined
    const now = this.now()
    if (from.kind === 'agent') {
      const recent = (this.sent.get(from.id) ?? []).filter((t) => now - t < this.rateWindow)
      if (recent.length >= this.rateLimit) {
        this.sent.set(from.id, recent)
        throw new ToolError('RATE_LIMITED', `每分钟最多发 ${this.rateLimit} 条群聊消息，稍后再发`)
      }
      recent.push(now)
      this.sent.set(from.id, recent)
    }
    // 时间戳在频道内严格递增，id 按时间排序也就按 seq 排序
    const ts = Math.max(now, ch.lastTs + 1)
    const msg: GroupMessage = {
      id: `m_${ts.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      seq: ch.lastSeq + 1,
      channel: ch.name,
      ts,
      from: { kind: from.kind, id: from.id, name: from.name, ...(from.color ? { color: from.color } : {}), ...(via ? { via } : {}) },
      ...(to ? { to } : {}),
      text,
      mentions,
      ...(attachments.length ? { attachments } : {}),
      ...(receipt ? { kind: 'receipt' as const } : {}),
      ...(audience ? { audience } : {}),
      ...(reply ? { replyTo: reply.id } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {})
    }
    const prevLastSeq = ch.lastSeq
    const prevLastTs = ch.lastTs
    const prevDirty = ch.dirty
    const prevEntries = this.snapStore(this.entries)
    this.grantDirectForMessage(ch.name, msg)
    ch.messages.push(msg)
    ch.lastSeq = msg.seq
    ch.lastTs = ts
    ch.pending.push(JSON.stringify(msg) + '\n')
    let flushed = false
    try {
      flushed = this.flush(ch, input.strictFlush === true)
    } catch (e) {
      ch.messages.pop()
      ch.lastSeq = prevLastSeq
      ch.lastTs = prevLastTs
      ch.pending.pop()
      ch.dirty = prevDirty
      this.entryCache = undefined
      this.restoreStore(this.entries, prevEntries)
      throw e
    }
    this.recordMessagePostFact(ch, prevLastSeq, msg, flushed)
    this.maybeArchive(ch)
    if (dedupe) this.rememberClientMsg(dedupe, msg)
    if (!input.deferSideEffects) this.emitSent(msg)
    return msg
  }

  // ========== 读取 ==========

  lastSeq(channel = CHAT_CHANNEL): number {
    return this.channel(channel).lastSeq
  }

  /** 频道最后一条消息的时间；没有消息时为 0 */
  lastTs(channel = CHAT_CHANNEL): number {
    const ch = this.channel(channel)
    return ch.messages.length ? ch.messages[ch.messages.length - 1].ts : 0
  }

  /** 按 id 找消息（只找内存里的，不找归档） */
  find(channel: string, id: string): GroupMessage | undefined {
    return this.channel(channel).messages.find((m) => m.id === id)
  }

  /** 冷档只供显式翻页和压缩：同日多次追加，主文件重写失败也不能重复交付。 */
  private *history(ch: Channel, after: number, before: number, reverse: boolean): Generator<GroupMessage> {
    const floor = Math.max(after, this.floor(ch.name))
    if (floor + 1 >= before) return
    if (reverse) {
      for (let i = ch.messages.length - 1; i >= 0; i--) {
        const m = ch.messages[i]
        if (m.seq <= floor) break
        if (m.seq < before) yield m
      }
    }
    const coldEnd = Math.min(before, ch.messages[0]?.seq ?? ch.lastSeq + 1)
    if (floor + 1 < coldEnd && fs.existsSync(this.archiveDir())) {
      const base = channelFileBase(ch.name) + '-'
      const files = fs.readdirSync(this.archiveDir()).filter(f => f.startsWith(base) && /^\d{8}\.jsonl$/.test(f.slice(base.length))).sort()
      let last = reverse ? coldEnd : floor
      for (const file of reverse ? files.reverse() : files) {
        for (const line of archiveLines(path.join(this.archiveDir(), file), reverse)) {
          if (!line) continue
          let m: GroupMessage
          try { m = JSON.parse(line) } catch { continue }
          if (!m || m.channel !== ch.name || !Number.isSafeInteger(m.seq) || !Array.isArray(m.mentions) || !m.from || typeof m.text !== 'string') continue
          if (reverse ? m.seq >= last : m.seq <= last) continue
          if (reverse ? m.seq <= floor : m.seq >= coldEnd) break
          last = m.seq
          yield m
        }
      }
    }
    if (!reverse) for (const m of ch.messages) if (m.seq > floor && m.seq < before) yield m
  }

  private summaryParticipants(channel: string): Record<string, number> {
    const ids = this.opts.members().map(m => m.id).filter(id => this.currentlyOpen(id, channel)).sort()
    return Object.fromEntries(ids.map(id => [id, this.grantOf(id, channel)?.spans.at(-1)?.from ?? 1]))
  }

  private summaryColdChars(ch: Channel, anchor: number, needed: number): number {
    const before = ch.messages[0]?.seq ?? ch.lastSeq + 1
    if (before <= anchor + 1) return 0
    const cached = ch.summaryColdChars
    if (cached && cached.anchor === anchor && cached.before === before && (cached.complete || cached.chars >= needed)) return cached.chars
    let chars = 0
    for (const m of this.history(ch, anchor, before, true)) {
      chars += m.text.length
      if (chars >= needed) break
    }
    ch.summaryColdChars = { anchor, before, chars, complete: chars < needed }
    return chars
  }

  /** 只计数，不拷贝、脱敏或提炼正文。调整保留量时复用不变的冷档区间。 */
  private pendingRange(ch: Channel, after: number, through: number) {
    const before = Math.min(through + 1, ch.messages[0]?.seq ?? ch.lastSeq + 1)
    let cold = ch.summaryColdRange
    if (!cold || cold.after !== after || cold.before !== before) {
      cold = { after, before, count: 0, chars: 0 }
      if (after + 1 < before) {
        for (const m of this.history(ch, after, before, false)) {
          if (!commonBody(ch.name, m)) continue
          cold.first ??= m.seq
          cold.count++
          cold.chars += m.text.length
        }
      }
      ch.summaryColdRange = cold
    }
    let { first, count, chars } = cold
    for (const m of ch.messages) {
      if (m.seq > through) break
      if (m.seq <= after || !commonBody(ch.name, m)) continue
      first ??= m.seq
      count++
      chars += m.text.length
    }
    return { first, count, chars }
  }

  /** 读取、手动修改、发布校验始终同步在本机完成。仅显式预览允许调用模型。 */
  groupSummary(channel: string, preview: boolean | 'edit' = false, opts: { keepRecent?: number } = {}): GroupSummaryState {
    return this.buildSummary(channel, preview, opts.keepRecent)
  }

  private buildSummary(channel: string, preview: boolean | 'edit' | 'meta', keep?: number, until?: number, material?: PublicMaterial): GroupSummaryState {
    const ch = this.channel(channel)
    const floor = this.floor(channel)
    const summary = ch.summary?.summary ?? null
    const settings = this.opts.compactionSettings?.() ?? DEFAULT_COMPACTION_SETTINGS
    const keepRecent = preview === 'edit' ? summary?.keepRecent ?? settings.groupKeepRecent : keep ?? settings.groupKeepRecent
    const { min, max } = GROUP_KEEP_RECENT_LIMITS
    if (!Number.isInteger(keepRecent) || keepRecent < min || keepRecent > max) {
      throw new ToolError('INVALID_ARGS', '请保留 ' + min + '–' + max + ' 条原文')
    }
    const anchor = summary?.throughSeq ?? floor
    // 上一轮主动保留的尾部仍待下次提取，但不能刚发布就重复提醒。
    const since = Math.min(ch.lastSeq, anchor + (summary?.keepRecent ?? 0))
    const count = ch.lastSeq - since
    let chars = 0
    for (let i = ch.messages.length - 1; i >= 0 && ch.messages[i].seq > since; i--) chars += ch.messages[i].text.length
    if (preview !== 'meta' && settings.groupSuggestChars > 0 && !shouldCompact(count, chars, settings)) {
      chars += this.summaryColdChars(ch, since, settings.groupSuggestChars - chars)
    }
    const state: GroupSummaryState = { summary: summary && { ...summary }, count, chars, keepRecent, suggest: shouldCompact(count, chars, settings) }
    if (!preview) return state
    const participants = this.summaryParticipants(channel)
    const after = Math.max(anchor, ...Object.values(participants).map(n => n - 1))
    const last = Math.max(anchor, ch.lastSeq - keepRecent)
    const end = preview === 'edit' ? anchor : until ?? last
    if (!Number.isSafeInteger(end) || end > last || end < anchor) throw new ToolError('CONFLICT', '消息范围已变化，请重新预览')
    if (preview === 'meta') {
      const pending = this.pendingRange(ch, after, end)
      const reason = this.thread(channel)?.archived ? '该群聊已归档。'
        : end <= anchor ? '保留最近消息后没有待压缩的内容，可减少保留条数。'
          : !pending.count ? '本阶段没有全员共同可见的普通正文。' : undefined
      return { ...state, fromSeq: pending.first, throughSeq: end, baseRev: summary?.rev ?? 0,
        pendingCount: pending.count, pendingChars: pending.chars, canCompact: !reason, reason }
    }
    const { first, text } = draftSummary(channel, summary?.text ?? '', this.history(ch, after, end + 1, false), this.opts.secrets?.() ?? [], material)
    if (!summary && first === undefined) return state
    const throughSeq = first === undefined ? anchor : end
    const fromSeq = summary?.fromSeq ?? first!
    const expectedRev = summary?.rev ?? 0
    const snapshot = crypto.createHash('sha256').update(JSON.stringify([channel, floor, fromSeq, throughSeq, expectedRev, participants, keepRecent, text])).digest('hex')
    state.draft = { channel, floor, expectedRev, fromSeq, throughSeq, text, snapshot, keepRecent, handoffApproved: false }
    return state
  }

  async previewChatCompaction(channel: string, opts: GroupCompactionOptions = {}): Promise<GroupSummaryState> {
    const mode = opts.mode ?? 'auto'
    if (mode === 'meta') return this.buildSummary(channel, 'meta', opts.keepRecent)
    if (mode !== 'auto' && mode !== 'model' && mode !== 'rules') throw new ToolError('INVALID_ARGS', '请选择本地规则或总结模型')
    if (this.thread(channel)?.archived) throw new ToolError('FORBIDDEN', '该群聊已归档，无法压缩')
    if (opts.baseRev !== undefined && this.summaryRevision(channel) !== opts.baseRev) {
      throw new ToolError('CONFLICT', '摘要已更新，请重新预览范围')
    }
    const settings = this.opts.compactionSettings?.()
    const model = mode === 'rules' ? null : opts.model === undefined ? settings?.model : opts.model
    if (model && (typeof model.providerId !== 'string' || !model.providerId.trim() || typeof model.modelId !== 'string' || !model.modelId.trim())) {
      throw new ToolError('INVALID_ARGS', '请选择有效的总结模型')
    }
    const summarize = this.opts.summarizer
    const material = model && summarize ? new PublicMaterial() : undefined
    const state = this.buildSummary(channel, true, opts.keepRecent, opts.throughSeq, material)
    state.summaryMode = 'rules'
    const draft = state.draft
    if (!draft || draft.throughSeq === state.summary?.throughSeq) {
      delete state.draft
      return state
    }
    if (!model || !summarize || !material) {
      if (mode === 'model' || model) state.fallbackReason = model ? '总结服务不可用' : '尚未配置总结模型'
      return state
    }
    // 独立超时也覆盖不响应 AbortSignal 的提供方；不要向界面回传原始异常或请求内容。
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')) }, SUMMARY_TIMEOUT_MS)
      })
      const result = await Promise.race([deadline, summarize({
        kind: 'group', material: material.text(), model: { providerId: model.providerId, modelId: model.modelId }, signal: controller.signal
      })])
      const text = result?.text.trim()
      if (!result || !text) {
        state.fallbackReason = result ? '模型未返回摘要正文' : '总结模型不可用'
      } else if (text.length > GROUP_SUMMARY_LIMIT) {
        state.fallbackReason = '模型摘要超过 ' + GROUP_SUMMARY_LIMIT + ' 字，已拒绝采用'
      } else {
        // 保留规则草稿的快照，发布时只复核原范围与权限，不再次请求模型。
        state.modelLabel = result.modelLabel.trim() || model.modelId
        draft.text = mergeSummary(state.summary?.text ?? '', text, !!settings?.customPrompt?.trim())
        state.summaryMode = 'model'
        state.materialTrimmed = material.trimmed
      }
    } catch (err) {
      const error = err instanceof Error ? err.name + ' ' + err.message : ''
      state.fallbackReason = controller.signal.aborted || /timeout|timed out|超时|秒内没有返回/i.test(error) ? '总结模型响应超时'
        : /截断|输出上限|长度上限|字上限|truncat|finish_reason.*length|max_tokens/i.test(error) ? '模型输出达到上限被截断，已丢弃不完整的摘要'
          : /不完整|未完成总结|残稿|incomplete/i.test(error) ? '模型未完成总结，已丢弃不完整的摘要'
            : '总结模型调用失败，请检查提供方设置'
    } finally {
      clearTimeout(timer)
    }
    return state
  }

  publishSummary(input: GroupSummaryInput): GroupSummaryState {
    if (typeof input?.text === 'string' && input.text.length > GROUP_SUMMARY_LIMIT) {
      throw new ToolError('INVALID_ARGS', '摘要超过 ' + GROUP_SUMMARY_LIMIT + ' 字，请精简后再发布')
    }
    if (!input || typeof input.channel !== 'string' || !input.channel || typeof input.text !== 'string' ||
        !input.text.trim() || typeof input.handoffApproved !== 'boolean') {
      throw new ToolError('INVALID_ARGS', '请选择频道、填写摘要并确认交接范围')
    }
    const ch = this.channel(input.channel)
    if (this.thread(ch.name)?.archived) throw new ToolError('FORBIDDEN', '已归档群聊不能发布摘要')
    if (input.floor !== this.floor(ch.name) || input.expectedRev !== (ch.summary?.summary.rev ?? 0)) {
      throw new ToolError('CONFLICT', '频道已清空或摘要有新版，请重新预览')
    }
    const { draft } = this.buildSummary(ch.name, true, input.keepRecent, input.throughSeq)
    if (!draft || draft.snapshot !== input.snapshot || draft.throughSeq !== input.throughSeq || draft.fromSeq !== input.fromSeq) {
      throw new ToolError('CONFLICT', '成员或消息范围已变化，请重新预览')
    }
    const summary: GroupSummary = { rev: draft.expectedRev + 1, fromSeq: draft.fromSeq, throughSeq: draft.throughSeq,
      text: input.text.trim(), handoffApproved: input.handoffApproved, updatedAt: this.now(), by: CHAT_USER, keepRecent: draft.keepRecent }
    // 前版材料仍在时不能把后来者悄悄提升为原始参与者。
    const participants = ch.summary?.participants ?? this.summaryParticipants(ch.name)
    const saved: StoredSummary = { channel: ch.name, floor: draft.floor, participants, summary }
    this.flush(ch, true)
    const file = ch.file + '.summary.json'
    fs.writeFileSync(file + '.tmp', JSON.stringify(saved), 'utf8')
    fs.renameSync(file + '.tmp', file)
    ch.summary = saved
    return this.groupSummary(ch.name)
  }

  summaryRevision(channel: string): number {
    return this.channel(channel).summary?.summary.rev ?? 0
  }

  /** 只读交接，不经 read/ack/通知队列，也不初始化副连接的独立游标。 */
  context(memberId: string, channel: string, limit?: number) {
    const ch = this.channel(channel)
    const { id } = who(memberId)
    if (!this.currentlyOpen(id, channel)) throw new ToolError('CHANNEL_FORBIDDEN', '你当前不在这个频道的参与名单内')
    const saved = ch.summary
    let summary: GroupSummary | null = null
    let skipped: string | undefined
    if (saved && saved.floor === this.floor(channel)) {
      const grant = this.grantOf(id, channel)
      const since = grant?.spans.at(-1)?.from ?? 1
      const original = Object.hasOwn(saved.participants, id)
      const continuous = original && saved.participants[id] === since && since <= saved.summary.fromSeq
      const approved = !original && saved.summary.handoffApproved && (!grant || grant.spans.length === 1)
      if (id === CHAT_USER || continuous || approved) summary = { ...saved.summary }
      else skipped = original ? '参与权限已变化，未载入历史摘要' : '该版本未获准用于本次入群交接'
    }
    const anchor = summary?.throughSeq ?? this.floor(channel)
    const messages: GroupMessage[] = []
    let omitted: number | undefined = 0
    const floor = Math.max(anchor, this.grantFloor(id, channel))
    const max = Math.min(100, Math.max(1, limit ?? summary?.keepRecent ?? this.opts.compactionSettings?.().groupKeepRecent ?? DEFAULT_COMPACTION_SETTINGS.groupKeepRecent))
    // 避免为了精确计数把整份冷档加载一遍；冷档仍有未扫描的消息时省略可选计数。
    for (const m of this.history(ch, floor, Infinity, true)) {
      if (m.kind || !this.visible(m, id) || !this.inGrant(id, channel, m)) continue
      if (messages.length < max) messages.push(m)
      else omitted++
      if (messages.length >= max && floor < ch.archivedThrough) {
        omitted = undefined
        break
      }
    }
    return { summary, skipped, messages: messages.reverse(), omitted, unread: this.unread(memberId, channel).unread }
  }

  /** 按 seq 升序。只给 before 或都不给时取最新的 limit 条；给了 after 时取它之后最早的 limit 条 */
  list(opts: ChatListOptions): GroupMessage[] {
    const ch = this.channel(opts.channel)
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 500))
    const words = opts.query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? []
    if (opts.before !== undefined || opts.after !== undefined) {
      const reverse = opts.after === undefined
      const page: GroupMessage[] = []
      for (const m of this.history(ch, opts.after ?? 0, opts.before ?? Infinity, reverse)) {
        if (!this.visible(m, opts.viewer) || !words.every(w => (m.text + '\n' + m.from.name).toLowerCase().includes(w))) continue
        page.push(m)
        if (page.length >= limit) break
      }
      return reverse ? page.reverse() : page
    }
    return ch.messages.filter(m => this.visible(m, opts.viewer) &&
      words.every(w => (m.text + '\n' + m.from.name).toLowerCase().includes(w))).slice(-limit)
  }

  /**
   * memberId 可以是读者键（chatReaderKey）：
   * - 主连接取 max(入场起点下界, 主连接已确认位置)
   * - 副连接首次见到某频道时取 max(入场起点下界, 主连接当时已确认位置)，一旦初始化落盘后完全独立推进，不再取 max(main, sub)
   */
  cursor(memberId: string, channel = CHAT_CHANNEL): number {
    const w = who(memberId)
    const floor = this.grantFloor(w.id, channel)
    const data = this.cursors.get()
    const main = Math.max(floor, data[w.id]?.[channel] ?? 0)
    if (w.reader === undefined) return main
    const subMap = data[w.key]
    if (subMap && Object.prototype.hasOwnProperty.call(subMap, channel)) {
      return Math.max(floor, subMap[channel]!)
    }
    return main
  }

  /** 副连接首次接触某频道时把起点（及主连接已确认的离群单点记录）固化进存储，此后主连接推进不再跳过副连接自己的积压 */
  private pinSubCursors(memberId: string, channels: Iterable<string>): void {
    const w = who(memberId)
    if (w.reader === undefined) return
    const data = this.cursors.get()
    const subMap = data[w.key]
    let nextSub: Record<string, number> | undefined
    const initialized: string[] = []
    for (const ch of channels) {
      if (subMap && Object.prototype.hasOwnProperty.call(subMap, ch)) continue
      const init = this.cursor(memberId, ch)
      if (!nextSub) nextSub = { ...(subMap ?? {}) }
      nextSub[ch] = init
      initialized.push(ch)
    }
    if (!nextSub) return
    try {
      this.cursors.set({ ...data, [w.key]: nextSub })
    } catch (e) {
      console.warn(`[chat] 保存副连接起点失败：${(e as Error).message}`)
    }
    const solos = this.soloData()
    const mainSolos = solos[w.id]
    if (mainSolos && initialized.some((ch) => mainSolos[ch]?.length)) {
      const subSolos = { ...(solos[w.key] ?? {}) }
      for (const ch of initialized) {
        const list = mainSolos[ch]?.filter((s) => s > nextSub[ch]!)
        if (list?.length) subSolos[ch] = list
      }
      if (Object.keys(subSolos).length) this.saveSolos({ ...solos, [w.key]: subSolos })
    }
  }

  /**
   * 判断消息在成员具备频道权限/在群时是否属于应当投递给该读者的授权消息。
   * 即使成员此刻暂时在群外（被 sitsOut 遮住旧群聊），离群前的未读 A 也返回 true，防止单点确认跨越它。
   */
  private potentiallyDeliverable(m: GroupMessage, w: Who): boolean {
    if (isOwn(m, w)) return false
    if (!this.inGrant(w.id, m.channel, m)) return false
    const base = chatVisible(m, w.id) || (!!m.audience && m.audience.length > 0 && !m.to && this.lead(m.channel) === w.id)
    if (!base) return false
    return chatDelivers(m, w.id)
  }

  /**
   * 按实际确认的消息序号入账：
   * - 先把确认序号并入单点已读集合；
   * - 仅当从当前连续主游标往后不存在任何未确认的有权待投递消息时，才把连续主游标前推并回收已越过的单点记录。
   * 因此无论确认发生在离群期间还是重新加回群之后，未交付过的旧未读 A 都绝不会被单点 D 的回执跨过去吞掉。
   */
  private applyConfirmedSeqs(memberId: string, channel: string, confirmedSeqs: Iterable<number>, openAdvanceTo?: number): void {
    this.pinSubCursors(memberId, [channel])
    const ch = this.channel(channel)
    const w = who(memberId)
    const cur = this.cursor(memberId, ch.name)
    const solo = new Set((this.soloList(w.key, ch.name) ?? []).filter((s) => s > cur))
    for (const raw of confirmedSeqs) {
      const s = Math.floor(Number(raw) || 0)
      if (s > cur && s <= ch.lastSeq) solo.add(s)
    }
    let maxConfirmed = cur
    for (const s of solo) if (s > maxConfirmed) maxConfirmed = s
    const openCap = openAdvanceTo !== undefined ? Math.min(Math.floor(Number(openAdvanceTo) || 0), ch.lastSeq) : 0
    const cap = Math.max(maxConfirmed, openCap)
    if (cap <= cur && !solo.size) return

    let nextCur = cur
    if (cap > cur) {
      let blocked = false
      for (const m of ch.messages) {
        if (m.seq <= cur) continue
        if (m.seq > cap) break
        if (solo.has(m.seq) || !this.potentiallyDeliverable(m, w)) {
          nextCur = m.seq
        } else {
          blocked = true
          break
        }
      }
      if (!blocked) nextCur = cap
    }

    if (nextCur > cur) {
      const data = this.cursors.get()
      const updated = { ...data, [w.key]: { ...data[w.key], [ch.name]: nextCur } }
      try {
        this.cursors.set(updated)
      } catch (e) {
        console.warn(`[chat] 保存已读位置失败：${(e as Error).message}`)
      }
    }

    const kept = [...solo].filter((s) => s > nextCur).sort((a, b) => a - b)
    const solos = this.soloData()
    const prevList = solos[w.key]?.[ch.name] ?? []
    const changed = kept.length !== prevList.length || kept.some((v, idx) => v !== prevList[idx])
    if (changed) {
      const nextKeyMap = { ...(solos[w.key] ?? {}) }
      if (kept.length) nextKeyMap[ch.name] = kept
      else delete nextKeyMap[ch.name]
      const nextSolos = { ...solos }
      if (Object.keys(nextKeyMap).length) nextSolos[w.key] = nextKeyMap
      else delete nextSolos[w.key]
      this.saveSolos(nextSolos)
    }
  }

  /**
   * 已读位置只往前走；写盘失败只记日志，内存里照样更新。副连接只动它自己的那份。
   * 仅把当下对该读者实际可见且在授权区间内的消息记为确认，不跨越隐藏的旧未读。
   */
  /** 已读位置后面紧挨着的一串事件（kind=event）直接越过：它们从不投递、不计未读，留在后面只会被当成旧消息再读出来 */
  private skipLeadingEvents(memberId: string, ch: Channel): void {
    const cur = this.cursor(memberId, ch.name)
    const seqs: number[] = []
    for (const m of ch.messages) {
      if (m.seq <= cur) continue
      if (m.kind !== 'event') break
      seqs.push(m.seq)
    }
    if (seqs.length) this.applyConfirmedSeqs(memberId, ch.name, seqs)
  }

  markRead(memberId: string, seq: number, channel = CHAT_CHANNEL): void {
    this.pinSubCursors(memberId, [channel])
    const ch = this.channel(channel)
    const next = Math.min(Math.floor(Number(seq) || 0), ch.lastSeq)
    const cur = this.cursor(memberId, channel)
    if (next <= cur) return
    const w = who(memberId)
    const pickedSeqs: number[] = []
    for (const m of ch.messages) {
      if (m.seq <= cur || m.seq > next) continue
      if (this.visible(m, w.id) && this.inGrant(w.id, ch.name, m)) pickedSeqs.push(m.seq)
    }
    this.applyConfirmedSeqs(memberId, ch.name, pickedSeqs, this.currentlyOpen(w.id, ch.name) ? next : undefined)
  }

  /** 这个成员已读位置之后、别人发的、在可见区间内要送给它的消息条数；mentions 是其中点名给它的 */
  unread(memberId: string, channel = CHAT_CHANNEL): { unread: number; mentions: number } {
    const w = who(memberId)
    const ch = this.channel(channel)
    const cur = this.cursor(memberId, channel)
    const solo = this.soloList(w.key, ch.name)
    let unread = 0
    let mentions = 0
    for (let i = ch.messages.length - 1; i >= 0 && ch.messages[i].seq > cur; i--) {
      const m = ch.messages[i]
      if (solo?.includes(m.seq)) continue
      if (isOwn(m, w) || !this.visible(m, w.id) || !this.inGrant(w.id, ch.name, m) || !chatDelivers(m, w.id)) continue
      unread++
      if (chatMentions(m, w.id)) mentions++
    }
    return { unread, mentions }
  }

  /** 新消息：别人发的、在可见区间内它能看到的、要送给它的（不是给别人的回执）；mentionsOnly 时只要点名给它的 */
  private fresh(ch: Channel, w: Who, after: number, mentionsOnly: boolean, skipSolo = false): GroupMessage[] {
    const solo = skipSolo ? this.soloList(w.key, ch.name) : undefined
    const out: GroupMessage[] = []
    for (let i = ch.messages.length - 1; i >= 0 && ch.messages[i].seq > after; i--) {
      const m = ch.messages[i]
      if (solo?.includes(m.seq)) continue
      if (isOwn(m, w) || !this.visible(m, w.id) || !this.inGrant(w.id, ch.name, m) || !chatDelivers(m, w.id)) continue
      if (mentionsOnly && !chatMentions(m, w.id)) continue
      out.push(m)
    }
    return out.reverse()
  }

  /**
   * 确认收到：ack 是上次结果里的 next_ack（{ 频道: 序号, _notices: 通知编号 }），把已读位置推到那里。
   * 只进不退；超过频道最新序号的按最新算；不在 channels 里的频道忽略（不给 channels 时只认已有的频道）。
   * strict=true 时只允许按上次 confirm=true 实际交付给本身份、本 reader 的频道与最高 seq 推进。
   * 返回实际生效后的位置。格式不对报 INVALID_ARGS
   */
  ack(memberId: string, ack: unknown, opts: { channels?: string[]; strict?: boolean } = {}): Record<string, number> {
    if (ack === undefined || ack === null) return {}
    if (typeof ack !== 'object' || Array.isArray(ack)) {
      throw new ToolError('INVALID_ARGS', 'ack 要原样传回上次结果里的 next_ack（形如 {"general": 12}）')
    }
    const entries = Object.entries(ack as Record<string, unknown>)
    for (const [name, v] of entries) {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
        throw new ToolError('INVALID_ARGS', `ack 里 ${name} 的值要是不小于 0 的整数；请原样传回上次结果里的 next_ack`)
      }
    }
    const w = who(memberId)
    const issued = opts.strict ? this.deliveredAck.get(w.key) : undefined
    const out: Record<string, number> = {}
    for (const [name, rawVal] of entries) {
      const v = rawVal as number
      if (name === CHAT_NOTICE_ACK_KEY) {
        // 通知只有主连接带，副连接的 ack 里出现也不理
        if (w.reader === undefined && v > 0) {
          const cap = opts.strict ? Math.min(v, this.deliveredNotices.get(w.id) ?? 0) : v
          if (cap > 0) this.opts.notices?.ack(w.id, cap)
        }
        continue
      }
      if (!CHANNEL_RE.test(name)) continue
      if (opts.channels ? !opts.channels.includes(name) : !this.channels.has(name)) continue
      if (opts.strict) {
        const batches = issued?.[name]
        if (!batches || batches.size === 0) continue
        // 严格只认该回执号自身可证明已交付的共同序号集合；未知或已淘汰的回执号绝不借用相邻批次的证据
        const deliveredSeqs = batches.get(v)
        if (!deliveredSeqs?.length) continue
        batches.delete(v)
        this.applyConfirmedSeqs(memberId, name, deliveredSeqs)
      } else {
        this.markRead(memberId, v, name)
      }
      const solo = this.soloList(w.key, name)
      out[name] = Math.max(this.cursor(memberId, name), solo?.length ? solo[solo.length - 1]! : 0)
    }
    return out
  }

  /**
   * chat_read / chat_wait 的结果。不给 after / before 时从已读位置往后读。
   * mark_read 默认 true：读到哪儿记到哪儿（只往前走）；带 query 或 before 时不改已读位置（结果不连续）
   */
  /** 几个频道的未读数之和 */
  unreadAll(memberId: string, channels: string[]): { unread: number; mentions: number } {
    let unread = 0
    let mentions = 0
    for (const c of channels) {
      const u = this.unread(memberId, c)
      unread += u.unread
      mentions += u.mentions
    }
    return { unread, mentions }
  }

  /**
   * chat_read / chat_wait 的结果，可以跨多个频道（按时间合并）。
   * - 不给 after / before / query：从各频道的已读位置往后，取最早的 limit 条，并标记已读
   * - 给 after（只能单个频道）：从它往后取，并标记已读
   * - 给 before 或 query：取最新的 limit 条，不改已读位置（结果不连续）
   * mark_read=false 时都不标记
   * - confirm=true：也不标记，结果里带 next_ack；下次调用把它放进 ack 才算读过（见 ChatReadOptions）
   * memberId 可以是读者键（chatReaderKey）
   */
  read(memberId: string, opts: ChatReadOptions = {}): ChatReadResult {
    const w = who(memberId)
    const names = [...new Set(opts.channels !== undefined ? opts.channels : [CHAT_CHANNEL])]
    const chs = names.map((n) => this.channel(n))
    if ((opts.after !== undefined || opts.before !== undefined) && chs.length !== 1) {
      throw new ToolError('INVALID_ARGS', 'after / before 是频道内的 seq，要同时指定 channel')
    }
    if (opts.ack !== undefined) this.ack(memberId, opts.ack, { channels: opts.ackChannels ?? names, strict: opts.strictAck })
    const limit = Math.max(1, Math.min(opts.limit ?? 30, 100))
    const from = opts.from?.length ? new Set(opts.from) : undefined
    const forward = opts.before === undefined && !opts.query && !from
    if (forward && opts.after === undefined) this.pinSubCursors(memberId, names)
    // 任务线里自动记的事件不是谁说的话：从已读位置往后收信时不占分页名额，也不让它一直堵在已读位置后面
    const hideEvents = forward && opts.after === undefined && (opts.hideEvents ?? chs.length > 1)
    const words = opts.query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? []
    const candidates: GroupMessage[] = []
    for (const ch of chs) {
      const after = opts.after ?? (forward ? this.cursor(memberId, ch.name) : 0)
      const solo = forward && opts.after === undefined ? this.soloList(w.key, ch.name) : undefined
      const browsing = opts.before !== undefined || opts.after !== undefined
      const source = browsing ? this.history(ch, after, opts.before ?? Infinity, !forward) : ch.messages
      for (const m of source) {
        if (m.seq <= after || (opts.before !== undefined && m.seq >= opts.before)) continue
        if (solo?.includes(m.seq)) continue
        if (!this.visible(m, w.id)) continue
        if (hideEvents && m.kind === 'event') continue
        if (forward && opts.after === undefined && !this.inGrant(w.id, ch.name, m)) continue
        // 从已读位置往后读时不带自己发的；翻历史、搜索时带上
        if (forward && opts.after === undefined && isOwn(m, w)) continue
        if (opts.mentionsOnly && (isOwn(m, w) || !chatMentions(m, w.id))) continue
        if (from && !from.has(m.from.id)) continue
        if (words.length && !words.every((w) => `${m.text}\n${m.from.name}`.toLowerCase().includes(w))) continue
        candidates.push(m)
        if (browsing && candidates.length > limit) break
      }
    }
    candidates.sort((a, b) => a.ts - b.ts || (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : a.seq - b.seq))
    const messages = forward ? candidates.slice(0, limit) : candidates.slice(-limit)
    const confirm = opts.confirm === true
    let nextAck: Record<string, number> | undefined
    if (confirm) nextAck = {}
    if ((opts.markRead !== false || confirm) && forward) {
      // 已读位置后面紧挨着的事件从不投递：确认模式下越过它们也不会吞掉任何该交付的消息
      if (hideEvents) for (const ch of chs) this.skipLeadingEvents(memberId, ch)
      // 没取满说明各频道都读到了最新：markRead 时连看不到的私聊、自己发的一起越过去；
      // confirm=true 时 next_ack 只记本次实际交付给该读者的频道与最高序号，绝不顺手确认未交付频道或后到的消息
      const exhausted = candidates.length <= limit && !opts.mentionsOnly
      for (const ch of chs) {
        const mine = messages.filter((m) => m.channel === ch.name)
        if (!nextAck) {
          if (mine.length || (exhausted && this.currentlyOpen(w.id, ch.name))) {
            this.applyConfirmedSeqs(
              memberId,
              ch.name,
              mine.map((m) => m.seq),
              exhausted && this.currentlyOpen(w.id, ch.name) ? ch.lastSeq : undefined
            )
          }
        } else if (mine.length) {
          const seqs = mine.map((m) => m.seq)
          const to = seqs[seqs.length - 1]!
          if (seqs.some((s) => !this.isSeqRead(memberId, ch.name, s))) {
            nextAck[ch.name] = to
            const byChannel = this.deliveredAck.get(w.key) ?? {}
            const batches = new Map(byChannel[ch.name] ?? [])
            const prevSameEnd = batches.get(to)
            if (prevSameEnd) {
              // 同一末尾序号出现不同消息集合（例如离群期 [D] 与回群后 [A, D] 末尾都是 D）：只保留两批共同已交付交集，防止迟到的旧 D 回执误把 A 勾掉
              const curSet = new Set(seqs)
              batches.set(
                to,
                prevSameEnd.filter((s) => curSet.has(s))
              )
            } else {
              batches.set(to, seqs)
            }
            while (batches.size > 64) {
              const oldest = batches.keys().next().value
              if (oldest === undefined) break
              batches.delete(oldest)
            }
            this.deliveredAck.set(w.key, { ...byChannel, [ch.name]: batches })
          }
        }
      }
    }
    if (nextAck && w.reader === undefined && this.opts.notices) {
      // 这次结果带出去的任务通知先留着，等 ack 里的 _notices 到了再删
      this.opts.notices.hold(w.id)
      const n = this.opts.notices.mark(w.id)
      if (n > 0) {
        nextAck[CHAT_NOTICE_ACK_KEY] = n
        this.deliveredNotices.set(w.id, Math.max(this.deliveredNotices.get(w.id) ?? 0, n))
      }
    }
    return {
      messages,
      unread_left: this.unreadAll(memberId, names).unread,
      last_seq: Object.fromEntries(chs.map((ch) => [ch.name, ch.lastSeq])),
      ...(nextAck ? { next_ack: nextAck } : {})
    }
  }

  // ========== 等待 ==========

  /** 有新消息（seq > afterSeq，别人发的、自己能看到的）、超时或 abort 时返回；已经有就立即返回。memberId 可以是读者键 */
  wait(memberId: string, opts: ChatWaitOptions): Promise<GroupMessage[]> {
    return this.waitEx(memberId, opts).then((r) => r.messages)
  }

  /** 和 wait 一样，多告诉一声是不是被任务通知叫醒的（opts.nudge=true 时才会） */
  waitEx(memberId: string, opts: ChatWaitOptions): Promise<{ messages: GroupMessage[]; nudged: boolean }> {
    const me = who(memberId)
    const dynamic = typeof opts.channels === 'function' ? opts.channels : undefined
    const fixed = typeof opts.channels === 'function' ? undefined : opts.channels
    const resolveNames = (): string[] => {
      const raw = dynamic ? dynamic() : fixed
      return [...new Set(raw !== undefined ? raw : [CHAT_CHANNEL])]
    }
    const names = resolveNames()
    if (opts.afterSeq !== undefined && (dynamic || names.length !== 1)) {
      throw new ToolError('INVALID_ARGS', 'afterSeq 只能和单个频道一起用')
    }
    if (opts.afterSeq === undefined) this.pinSubCursors(memberId, names)
    const after = new Map(names.map((n) => [n, opts.afterSeq ?? this.cursor(memberId, n)]))
    const mentionsOnly = !!opts.mentionsOnly
    const useSolo = opts.afterSeq === undefined
    const collect = (): GroupMessage[] => {
      const active = dynamic ? new Set(resolveNames()) : undefined
      if (active) {
        for (const n of active) {
          if (!after.has(n)) {
            this.pinSubCursors(memberId, [n])
            after.set(n, this.cursor(memberId, n))
          }
        }
      }
      const keys = active ? [...after.keys()].filter((n) => active.has(n)) : [...after.keys()]
      return keys
        .filter((n) => !THREAD_RE.test(n) || !!this.threadData().threads[n])
        .flatMap((n) => this.fresh(this.channel(n), me, after.get(n)!, mentionsOnly, useSolo))
        .sort((a, b) => a.ts - b.ts)
    }
    const now = collect()
    if (now.length || opts.signal?.aborted || opts.timeoutMs <= 0) return Promise.resolve({ messages: now, nudged: false })
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => w.done([])
      const w: Waiter = {
        after,
        readerKey: me.key,
        memberId: me.id,
        ...(me.reader !== undefined ? { reader: me.reader } : {}),
        ...(dynamic ? { channelsOf: resolveNames } : {}),
        mentionsOnly,
        nudge: opts.nudge === true,
        collect,
        done: (msgs, nudged) => {
          if (!this.waiters.delete(w)) return
          if (timer) clearTimeout(timer)
          opts.signal?.removeEventListener('abort', onAbort)
          resolve({ messages: msgs, nudged: nudged === true })
        }
      }
      this.waiters.add(w)
      timer = setTimeout(() => w.done([]), opts.timeoutMs)
      opts.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private wake(ch: Channel, msg: GroupMessage): void {
    for (const w of [...this.waiters]) {
      let after = w.after.get(ch.name)
      if (w.channelsOf) {
        const visibleNow = w.channelsOf()
        if (!visibleNow.includes(ch.name)) continue
        if (after === undefined) {
          this.pinSubCursors(w.readerKey, [ch.name])
          after = this.cursor(w.readerKey, ch.name)
          w.after.set(ch.name, after)
        }
      }
      if (after === undefined || msg.seq <= after) continue
      if (this.soloList(w.readerKey, ch.name)?.includes(msg.seq)) continue
      if (
        isOwn(msg, { id: w.memberId, key: w.readerKey, reader: w.reader }) ||
        !this.visible(msg, w.memberId) ||
        !this.inGrant(w.memberId, ch.name, msg) ||
        !chatDelivers(msg, w.memberId)
      ) {
        continue
      }
      if (w.mentionsOnly && !chatMentions(msg, w.memberId)) continue
      w.done(w.collect())
    }
  }

  /**
   * 任务通知进了这个成员的队列：叫醒它主连接上愿意被叫醒的等待（waitEx 的 nudge=true）。
   * 副连接不带通知，不叫。返回叫醒了几个
   */
  nudge(memberId: string): number {
    let n = 0
    for (const w of [...this.waiters]) {
      if (w.memberId !== memberId || w.reader !== undefined || !w.nudge) continue
      w.done(w.collect(), true)
      n++
    }
    return n
  }

  /**
   * chat_wait 的全过程：先按 ack 确认上一批 → 有新消息、有没带走的任务通知就立即返回，否则等 →
   * 读（confirm=true 时不标已读、带 next_ack；否则读到哪儿记到哪儿）。
   * 结果送不出去时（deliverable 返回 false 或 signal 已 abort）不标已读，带 undelivered=true，调用方自己报暂停 / 吊销。
   * memberId 可以是读者键；副连接不会被任务通知叫醒
   */
  async receive(memberId: string, opts: ChatReceiveOptions): Promise<ChatReceiveResult> {
    const deadline = Date.now() + opts.timeoutMs
    const me = who(memberId)
    const hooks = me.reader === undefined ? this.opts.notices : undefined
    const resolveChannels = (): string[] => (typeof opts.channels === 'function' ? opts.channels() : opts.channels)
    const resolveAckChannels = (): string[] =>
      opts.ackChannels ? (typeof opts.ackChannels === 'function' ? opts.ackChannels() : opts.ackChannels) : resolveChannels()
    if (opts.ack !== undefined) this.ack(memberId, opts.ack, { channels: resolveAckChannels(), strict: opts.strictAck })
    let nudged = false
    // 同一读者键并发 chat_wait 时，等到的消息可能在合批窗口里被另一个请求先读走。
    // 这时一条都没读到、期限也没到，就用剩余时间接着等，不误报 timed_out；轮数封顶防空转。
    const maxRounds = 20
    for (let round = 0; ; round++) {
      let woke = false
      if (hooks?.pending(me.id)) {
        nudged = true
      } else {
        const w = await this.waitEx(memberId, {
          channels: opts.channels,
          timeoutMs: Math.max(0, deadline - Date.now()),
          mentionsOnly: opts.mentionsOnly,
          signal: opts.signal,
          nudge: !!hooks
        })
        nudged = w.nudged
        woke = !nudged && w.messages.length > 0
        // 只在正式读取、确认游标之前短暂攒消息。仍按交付时的权限读，绝不跨过等待期限。
        const windowMs = Math.min(opts.batchMs ?? 0, deadline - Date.now())
        if (woke && windowMs > 0) {
          try {
            await delay(windowMs, undefined, { signal: opts.signal })
          } catch (err) {
            if (!opts.signal?.aborted) throw err
          }
        }
      }
      const ok = !opts.signal?.aborted && (opts.deliverable ? opts.deliverable() : true)
      const r = this.read(memberId, {
        channels: resolveChannels(),
        hideEvents: true,
        mentionsOnly: opts.mentionsOnly,
        markRead: ok,
        confirm: ok && opts.confirm === true
      })
      if (!ok) return { ...r, undelivered: true }
      const got = r.messages.some((m) => chatDelivers(m, me.id))
      if (got) return { ...r, woken_by: 'message' }
      if (nudged) return { ...r, woken_by: 'notice' }
      if (woke && !r.messages.length && round + 1 < maxRounds && !opts.signal?.aborted && deadline - Date.now() > 0) continue
      return { ...r, timed_out: true }
    }
  }

  /**
   * 正在等的调用数（测试和排查用）；给成员 id 就只数它的，判断「是不是正在等消息」用。
   * mainOnly=true 不数副连接的（成员状态里的 waiting 只看主连接）
   */
  waiting(memberId?: string, mainOnly = false): number {
    if (memberId === undefined) return this.waiters.size
    let n = 0
    for (const w of this.waiters) if (w.memberId === memberId && !(mainOnly && w.reader !== undefined)) n++
    return n
  }

  /**
   * 现存消息（没归档的）引用到的图片 id，清理没人引用的图片时用。
   * 没打开过的频道直接从它的 jsonl 里找，所以已经删掉的工作区留下的频道文件也算数：宁可多留，不误删
   */
  attachmentIds(): Set<string> {
    const out = new Set<string>()
    const add = (m: { attachments?: unknown }): void => {
      if (!Array.isArray(m.attachments)) return
      for (const a of m.attachments) {
        const id = (a as { id?: unknown } | null)?.id
        if (typeof id === 'string') out.add(id)
      }
    }
    const loaded = new Set<string>()
    for (const ch of this.channels.values()) {
      loaded.add(path.basename(ch.file))
      for (const m of ch.messages) add(m)
    }
    let files: string[] = []
    try {
      files = fs.readdirSync(this.opts.dir)
    } catch {
      // 目录还没建：没有别的频道文件
    }
    for (const f of files) {
      if (!f.endsWith('.jsonl') || loaded.has(f)) continue
      let raw = ''
      try {
        raw = fs.readFileSync(path.join(this.opts.dir, f), 'utf8')
      } catch {
        continue
      }
      for (const line of raw.split('\n')) {
        if (!line.includes('"attachments"')) continue
        try {
          add(JSON.parse(line) as { attachments?: unknown })
        } catch {
          // 坏行跳过
        }
      }
    }
    return out
  }

  /** 结束所有等待（Bridge 停止时） */
  dispose(): void {
    for (const w of [...this.waiters]) w.done([])
    for (const ch of this.channels.values()) this.flush(ch)
  }

  /** 吊销 AI 时清掉它的已读位置和限流记录（消息保留）；它当主脑的频道改回「灵感激荡」，子代理名单里去掉它 */
  removeMember(memberId: string): void {
    const led: unknown = this.leads.get()
    if (led && typeof led === 'object' && Object.values(led as Record<string, unknown>).includes(memberId)) {
      try {
        this.leads.set(Object.fromEntries(Object.entries(led as Record<string, string>).filter(([, v]) => v !== memberId)))
      } catch (e) {
        console.warn(`[chat] 保存干活方式失败：${(e as Error).message}`)
      }
    }
    const picked: unknown = this.teams.get()
    if (picked && typeof picked === 'object') {
      const kept: Record<string, string[]> = {}
      for (const [k, v] of Object.entries(picked as Record<string, unknown>)) {
        // 各频道的名单里去掉它。它当主脑的频道已经回到灵感激荡（上面），剩下的子代理就是参与讨论的人；一个都不剩的不留
        if (!Array.isArray(v)) continue
        const list = v.filter((id): id is string => typeof id === 'string' && id !== memberId)
        if (list.length || this.lead(k)) kept[k] = list
      }
      if (JSON.stringify(kept) !== JSON.stringify(picked)) {
        try {
          this.teams.set(kept)
        } catch (e) {
          console.warn(`[chat] 保存子代理名单失败：${(e as Error).message}`)
        }
      }
    }
    this.sent.delete(memberId)
    for (const w of [...this.waiters]) if (w.memberId === memberId) w.done([])
    const mine = (k: string): boolean => k === memberId || k.startsWith(`${memberId}#`)
    for (const k of [...this.deliveredAck.keys()]) if (mine(k)) this.deliveredAck.delete(k)
    this.deliveredNotices.delete(memberId)
    this.memoryPosted.delete(memberId)
    for (const set of this.pendingPostSenders.values()) set.delete(memberId)
    if (!this.postFactsCorrupt && fs.existsSync(this.postFacts.file)) {
      const pf = this.postFactsData()
      if (memberId in pf.members) {
        const { [memberId]: _gonePf, ...restPfMembers } = pf.members
        const nextChannels: Record<string, PostFactChannelState> = {}
        for (const [chName, cov] of Object.entries(pf.channels)) {
          if (this.hasActiveUnpostedWatcher(restPfMembers, chName)) nextChannels[chName] = cov
        }
        try {
          this.postFacts.set({ channels: nextChannels, members: restPfMembers })
        } catch (e) {
          console.warn(`[chat] 清理值守发言事实失败：${(e as Error).message}`)
        }
      }
    }
    const entryMap = this.entryData()
    if (memberId in entryMap) {
      const { [memberId]: _gone, ...restEntries } = entryMap
      try {
        this.saveEntries(restEntries, memberId)
      } catch (e) {
        console.warn(`[chat] 清理入场区间失败：${(e as Error).message}`)
      }
    }
    const soloMap = this.soloData()
    if (Object.keys(soloMap).some(mine)) {
      this.saveSolos(Object.fromEntries(Object.entries(soloMap).filter(([k]) => !mine(k))))
    }
    const data = this.cursors.get()
    // 连它副连接的已读位置（成员id#读者名）一起清
    if (!Object.keys(data).some(mine)) return
    const rest = Object.fromEntries(Object.entries(data).filter(([k]) => !mine(k)))
    try {
      this.cursors.set(rest)
    } catch (e) {
      console.warn(`[chat] 保存已读位置失败：${(e as Error).message}`)
    }
  }
}
