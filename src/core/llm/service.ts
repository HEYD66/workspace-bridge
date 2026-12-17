// 内置 AI 的总入口：提供方和模型绑定的增删改、对话会话（内存 + 落盘）、停止、自动接活。
// 主进程只和这里打交道；不 import electron，fetch 和加密由主进程注入
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Bridge } from '../bridge'
import type {
  AgentModel,
  BridgeState,
  ChatMessage,
  ChatSession,
  CompactionModelRef,
  CompactionSettings,
  CompactionSummarizeInput,
  CompactionSummarizeOutput,
  LlmCompactResult,
  LlmSessionSummary,
  ModelProviderView,
  ProviderInput
} from '../types'
import { listModels, streamChat, type FetchLike, type ProviderConn } from './providers'
import {
  contextChars, IncompleteSummaryError, planCompaction, pruneToolResults, runChat, sessionCompactionMaterial, summarizeWithModel,
  type CompactPlan, type PrunedResults, type RunOutcome
} from './runner'
import { ACP_PRESETS, AcpConnection, AcpPool, listAcpModels, resolveLaunch, runAcp } from './acp'
import { ChatFiles, LlmStore, ACP_DEFAULT_THREAD, MAX_ACP_THREADS, type AcpState, type SecretBox } from './store'

/** 任务的线的频道 id（taskThread.ts taskThreadChannel 的样子）：本机代理每条这样的线一个会话 */
const TASK_THREAD_RE = /^ws:[A-Za-z0-9_-]{1,64}\.c_t[a-z0-9]{5,19}$/

/** 通知来自的频道 → 本机代理用哪个会话：任务的线各自一个，别的（大厅、项目群、私聊、对话页）都进默认会话 */
export function acpThreadOf(channel: string | undefined): string {
  return channel && TASK_THREAD_RE.test(channel) ? channel : ACP_DEFAULT_THREAD
}

/** 排着的通知：thread 是它来自的频道（bridge 'notice' 事件的第 4 个参数） */
interface PendingNotice {
  text: string
  thread?: string
}

/** 内置 AI 需要的宿主能力；由 bridgeHost() 从 Bridge 取，这样这里不依赖 Bridge 的内部 */
export interface LlmHost {
  /** 和 HTTP 会话一样的 MCP 服务（急停、活动流都生效） */
  createAgentServer(agentId: string): McpServer
  agentExists(agentId: string): boolean
  /** 这个 AI 的名字（本机代理第一句话里告诉它自己是谁） */
  agentName(agentId: string): string
  /** 这个 AI 的 HTTP MCP 地址和 token：本机代理（ACP）连它，和外部 AI 一样走权限、审计、全部停下 */
  mcpEndpoint(agentId: string): { url: string; token: string }
  /** 本机代理的进程结束了：关掉它开的 MCP 会话（since 是进程启动的时间） */
  closeAcpSessions?(agentId: string, since: number): void
  /** 频道在界面上的名字（对话里标这一轮属于哪条线）；不给就显示频道 id */
  channelLabel?(channel: string): string
  isPaused(): boolean
  /** 有新任务、审查结果等通知；channel 是它来自的频道（群聊消息的频道、关于某条任务的通知是那条任务的线），不知道的没有；返回取消订阅 */
  onNotice(cb: (agentId: string, text: string, channel?: string) => void): () => void
  /** 急停、吊销等状态变化；返回取消订阅 */
  onStateChange(cb: () => void): () => void
  /** 这些 AI 的 MCP 服务要重建（工作区、职位、工具开关、token 变了，就是外部 AI 会被断开的那些时候）；返回取消订阅 */
  onReset(cb: (agentIds: string[]) => void): () => void
}

export function bridgeHost(bridge: Bridge): LlmHost {
  // 'state' 事件很频繁，急停状态从事件里缓存，不每次调 getState()
  let paused = bridge.getState().paused
  const onState = (s: BridgeState) => {
    paused = s.paused
  }
  bridge.on('state', onState)
  return {
    createAgentServer: (id) => bridge.createAgentServer(id),
    agentExists: (id) => !!bridge.config.getAgent(id),
    agentName: (id) => bridge.config.getAgent(id)?.name ?? id,
    mcpEndpoint: (id) => {
      const i = bridge.connectionInfo(id)
      return { url: i.url, token: i.token }
    },
    closeAcpSessions: (id, since) => {
      void bridge.closeAgentSessionsSince(id, since).catch(() => {})
    },
    channelLabel: (ch) => bridge.channelLabel(ch),
    isPaused: () => paused,
    onNotice: (cb) => {
      // 事件参数：agentId、通知全文、它来自的频道（bridge pushNotice / onChatMessage）
      const listener = (agentId: unknown, text: unknown, channel: unknown) => {
        if (typeof agentId === 'string' && typeof text === 'string') cb(agentId, text, typeof channel === 'string' ? channel : undefined)
      }
      bridge.on('notice', listener)
      return () => bridge.off('notice', listener)
    },
    onStateChange: (cb) => {
      bridge.on('state', cb)
      return () => bridge.off('state', cb)
    },
    onReset: (cb) => {
      // 参数来自 ws-core 的 'reset' 事件；不是数组时按「全部重建」处理，宁可多建一次
      const listener = (ids: unknown) => cb(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : ['*'])
      bridge.on('reset', listener)
      return () => bridge.off('reset', listener)
    }
  }
}

export interface LlmServiceOptions {
  dataDir: string
  host: LlmHost
  /** Electron 的 net.fetch（跟随系统代理）；headless 时用全局 fetch */
  fetch: FetchLike
  /** Electron safeStorage；不传时 apiKey 明文存 */
  secrets?: SecretBox
}

/** 推给界面的节流间隔：流式输出每个字都推会把 IPC 打满 */
const PUSH_MS = 50
const MAX_INPUT_CHARS = 100_000
/** 对话文件里最多留多少条消息，超出从最早的一轮开始丢（上下文本来也放不下） */
const MAX_SAVED_MESSAGES = 500
const LIST_MODELS_TIMEOUT_MS = 30_000
/** 思考模型首字可能很慢 */
const TEST_TIMEOUT_MS = 60_000
/** 两个开了自动接活的 AI 互相派活、退回可能来回循环：10 分钟内最多自动开始 12 次 */
const AUTO_WINDOW_MS = 10 * 60_000
const MAX_AUTO_RUNS = 12
const MAX_PENDING_NOTICES = 20
/** 限流窗口到期后多等一点再重试，免得计时误差让最早那次还没滑出窗口 */
const LIMIT_RETRY_SLACK_MS = 100
/** 自动压缩的保底线：直连模型的上下文到设置里的字数（sessionAutoChars，0 表示只手动），或快到 MAX_SAVED_MESSAGES 截断时，新一轮开始前 / 一轮做完后压一次 */
const AUTO_COMPACT_MESSAGES = MAX_SAVED_MESSAGES - 20
const DEFAULT_ARCHIVE_READ = 200
const MAX_ARCHIVE_READ = 1000

interface Live {
  session: ChatSession
  abort?: AbortController
  run?: Promise<void>
  /** stopChat、急停、删提供方时写上原因，runner 被中止时显示它 */
  stopReason?: string
  timer?: ReturnType<typeof setTimeout>
  /** 正在跑时收到的通知，跑完再处理；thread 是它来自的频道 */
  pending: PendingNotice[]
  wakeTimer?: ReturnType<typeof setTimeout>
  /** 自动接活被限流时：窗口到期后再试一次排着的通知；暂停、停止、清空、关闭、新一轮开始时清掉 */
  limitTimer?: ReturnType<typeof setTimeout>
  autoRuns: number[]
  /** 自动接活被限流后只提示一次 */
  autoLimited: boolean
  /** 跑的时候收到 'reset'：下一轮开始前重建 MCP 服务 */
  reset: boolean
  /** 本机代理（ACP）的会话：每条线一个（任务的线各自一个，别的进默认会话）；换了提供方就不续 */
  acp?: AcpState
  /** 本机代理这一轮用哪条线的会话（start 时定） */
  runThread?: string
  /** 早期对话的压缩摘要（随对话文件落盘；清空、删除成员时一起清） */
  summary: LlmSessionSummary | null
  /** 正在请总结模型压缩上下文：期间不开始新一轮（手动发消息报错、通知先排着），停止、清空、退出时中止 */
  compacting?: AbortController
}

/** 本机代理新会话第一句话前面的说明：它连的是工作台的 MCP，工具和群聊都在那里。thread：这个会话专门处理的任务线（默认会话不给） */
function acpPreamble(name: string, preset: keyof typeof ACP_PRESETS, extra: string | undefined, thread?: { channel: string; label: string }): string {
  const parts = [
    `你是 Workspace Bridge 工作台里的成员「${name}」，由工作台在本机拉起（${ACP_PRESETS[preset].label}）。`,
    '干活只用 workbench 这个 MCP 服务提供的工具：读写文件、跑命令、搜索、群聊、任务都走它，身份和项目优先用连接信息，缺失时调 whoami，并遵守它的连接说明。',
    preset === 'antigravity'
      ? '不要用你自带的读写文件、跑命令工具：工作台看不到、也管不了它们；改文件、跑命令一律用 workbench 的工具。'
      : '你自带的读写文件、跑命令工具在这里不可用或会被拒绝。',
    '以【通知】开头的是工作台转来的消息（有人在群里 @ 你、给你派了活、审查有结果），按里面说的去做；要回群就用 chat_send 发回对应的频道，不要发到别的地方。做完用中文简要说明结果。'
  ]
  if (thread)
    parts.push(`这个会话专门处理「${thread.label}」这条任务线（channel=${thread.channel}）：这条线上的事在这里接着做，回话发到这条线；你别的事在别的会话里，这里看不到，需要时用任务板和记忆去查。`)
  // 工具结果末尾的【通知】是整个身份共用的，可能是别的线的事：那些工作台会送到它们自己的会话，这里不做，免得两边做重
  parts.push(
    thread
      ? '工具结果末尾附的【通知】里，不是这条任务线的事（别的任务、大厅、项目群）不要在这个会话里做：工作台会把它们送到各自的会话。'
      : '工具结果末尾附的【通知】里，属于某条任务线的事（channel 形如 ws:….c_t…，或者是给你派的某个任务）不要在这个会话里做：工作台会把它们送到那条线自己的会话。'
  )
  if (extra?.trim()) parts.push(`\n用户给你的额外说明：\n${extra.trim()}`)
  return parts.join('\n')
}

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)) || '未知错误'

/** 超时自己中止；外面看到的是一句中文，不是 AbortError */
async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  try {
    return await fn(ac.signal)
  } catch (e) {
    if (ac.signal.aborted) throw new Error(`${ms / 1000} 秒内没有响应，检查地址、网络或代理`)
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/** 太长时从某一条用户消息处切开，保证留下的都是完整的轮次 */
function trimHistory(s: ChatSession): void {
  if (s.messages.length <= MAX_SAVED_MESSAGES) return
  let cut = s.messages.length - MAX_SAVED_MESSAGES
  while (cut < s.messages.length && s.messages[cut].role !== 'user') cut++
  s.messages = s.messages.slice(cut)
}

/**
 * 事件：'chat' (ChatSession) —— 对话有进度（流式时约 50 ms 一次）；
 * 'changed' ('providers') —— 提供方或模型绑定变了。
 * 'chat' 的参数是活的对象，监听方要立刻用掉（主进程通过 IPC 发出去时会复制），不要留着引用
 */
export class LlmService extends EventEmitter {
  private readonly store: LlmStore
  private readonly chats: ChatFiles
  private readonly live = new Map<string, Live>()
  private readonly forgetting = new Set<string>()
  private readonly unsubscribe: (() => void)[] = []
  private readonly acpPool = new AcpPool(undefined, (agentId, since) => this.opts.host.closeAcpSessions?.(agentId, since))
  private closed = false

  constructor(private readonly opts: LlmServiceOptions) {
    super()
    this.store = new LlmStore(path.join(opts.dataDir, 'llm.json'), opts.secrets, () => this.emit('changed', 'providers'))
    this.chats = new ChatFiles(path.join(opts.dataDir, 'chats'))
    this.unsubscribe.push(
      opts.host.onNotice((id, text, channel) => this.onNotice(id, text, channel)),
      opts.host.onStateChange(() => this.onHostState()),
      opts.host.onReset((ids) => this.onReset(ids))
    )
    // 应用没开着时不会吊销 AI，但配置文件可能被手改过：启动时清一次
    this.onHostState()
  }

  // ---------- 提供方 ----------

  listProviders(): ModelProviderView[] {
    return this.store.listProviders()
  }

  saveProvider(input: ProviderInput): ModelProviderView {
    return this.store.saveProvider(input)
  }

  /** 用到它的 AI 解除绑定，正在跑的停下 */
  async removeProvider(id: string): Promise<void> {
    const affected = Object.entries(this.store.agentModels())
      .filter(([, m]) => m.providerId === id)
      .map(([agentId]) => agentId)
    await Promise.all(affected.map((agentId) => this.stop(agentId, '模型提供方已被删除')))
    for (const agentId of affected) void this.acpPool.drop(agentId)
    this.store.removeProvider(id)
  }

  private connOf(providerId: string): ProviderConn {
    const p = this.store.getProvider(providerId)
    if (!p) throw new Error('模型提供方不存在，可能已被删除')
    if (p.kind === 'acp') throw new Error('本机代理没有模型接口可以直接调用')
    return { kind: p.kind, baseUrl: p.baseUrl, apiKey: this.store.apiKeyOf(p) }
  }

  async fetchProviderModels(id: string): Promise<string[]> {
    // 本机代理：拉起它开一个不连 MCP 的会话，看它报哪些模型（不发话、不花额度）
    const ap = this.store.getProvider(id)
    if (ap?.kind === 'acp') {
      if (!ap.acp) throw new Error('本机代理的设置不完整')
      const settings = ap.acp
      return listAcpModels(resolveLaunch({ settings, baseUrl: ap.baseUrl || undefined, apiKey: this.store.apiKeyOf(ap), dataDir: this.opts.dataDir, agentId: '_test' }))
    }
    const conn = this.connOf(id)
    return withTimeout(LIST_MODELS_TIMEOUT_MS, (signal) => listModels(this.opts.fetch, conn, signal))
  }

  /** 发一句很短的话试连；不抛错，失败时 message 是提供方的原话。本机代理只握手，不发话（不花额度） */
  async testProvider(id: string, model: string): Promise<{ ok: boolean; message: string; latencyMs: number }> {
    const t0 = Date.now()
    const p = this.store.getProvider(id)
    if (p?.kind === 'acp' && p.acp) {
      let conn: AcpConnection | undefined
      try {
        conn = new AcpConnection(resolveLaunch({ settings: p.acp, baseUrl: p.baseUrl || undefined, apiKey: this.store.apiKeyOf(p), model, dataDir: this.opts.dataDir, agentId: '_test' }))
        await conn.start()
        const info = conn.agentInfo
        const name = [typeof info.title === 'string' ? info.title : typeof info.name === 'string' ? info.name : ACP_PRESETS[p.acp.preset].label, typeof info.version === 'string' ? info.version : ''].filter(Boolean).join(' ')
        return { ok: true, message: `接上了：${name}。只握了手，没有发话；登录和额度要等第一次干活时才知道`, latencyMs: Date.now() - t0 }
      } catch (e) {
        return { ok: false, message: errorText(e), latencyMs: Date.now() - t0 }
      } finally {
        await conn?.kill()
      }
    }
    try {
      const conn = this.connOf(id)
      const m = String(model ?? '').trim()
      if (!m) throw new Error('请先填写模型名')
      const r = await withTimeout(TEST_TIMEOUT_MS, (signal) =>
        streamChat(this.opts.fetch, conn, {
          model: m,
          system: '',
          items: [{ role: 'user', text: '你好，请只回复一个字：好' }],
          tools: [],
          signal,
          // anthropic 必须给 max_tokens；openai 不给，新版 OpenAI 模型不认 max_tokens 这个参数
          ...(conn.kind === 'anthropic' ? { maxTokens: 64 } : {})
        })
      )
      const reply = r.text.trim() || (r.reasoning.trim() ? '（只返回了推理过程）' : '（没有文字回复）')
      return { ok: true, message: `连上了，回复：${reply.slice(0, 80)}`, latencyMs: Date.now() - t0 }
    } catch (e) {
      return { ok: false, message: errorText(e), latencyMs: Date.now() - t0 }
    }
  }

  // ---------- 备份恢复（不含 API Key） ----------

  exportForBackup(): ReturnType<LlmStore['exportForBackup']> {
    return this.store.exportForBackup()
  }

  importFromBackup(input: { providers?: unknown; agents?: unknown }): ReturnType<LlmStore['importFromBackup']> {
    return this.store.importFromBackup(input, (id) => this.opts.host.agentExists(id))
  }

  // ---------- 模型绑定 ----------

  /** 已吊销的 AI 不在里面 */
  listAgentModels(): Record<string, AgentModel> {
    const out: Record<string, AgentModel> = {}
    for (const [id, m] of Object.entries(this.store.agentModels())) if (this.opts.host.agentExists(id)) out[id] = m
    return out
  }

  getAgentModel(agentId: string): AgentModel | null {
    return this.opts.host.agentExists(agentId) ? (this.store.getAgentModel(agentId) ?? null) : null
  }

  /** null 解除绑定（正在跑的停下）；改模型时正在跑的这次用旧设置跑完，下一次生效 */
  async setAgentModel(agentId: string, model: AgentModel | null): Promise<void> {
    if (!this.opts.host.agentExists(agentId)) throw new Error('AI 不存在，可能已被吊销')
    if (model === null) await this.stop(agentId, '模型绑定已解除')
    this.store.setAgentModel(agentId, model)
    // 解除绑定或换了提供方：代理进程不再留着（正在跑的这一轮用旧进程跑完，下一轮按 key 自动换）
    if (!this.live.get(agentId)?.abort && (model === null || model.providerId !== this.live.get(agentId)?.acp?.providerId)) void this.acpPool.drop(agentId)
  }

  // ---------- 对话 ----------

  private liveOf(agentId: string): Live {
    let l = this.live.get(agentId)
    if (!l) {
      if (!ChatFiles.validId(agentId)) throw new Error('AI id 不合法')
      const saved = this.chats.load(agentId)
      l = {
        session: { agentId, status: 'idle', messages: saved.messages, ...(saved.usage ? { usage: saved.usage } : {}) },
        pending: [],
        autoRuns: [],
        autoLimited: false,
        reset: false,
        summary: saved.summary ?? null,
        ...(saved.acp ? { acp: saved.acp } : {})
      }
      this.live.set(agentId, l)
    }
    return l
  }

  getChat(agentId: string): ChatSession {
    return this.liveOf(agentId).session
  }

  // ---------- 上下文压缩 ----------

  getSummary(agentId: string): LlmSessionSummary | null {
    if (!this.opts.host.agentExists(agentId)) return null
    return this.liveOf(agentId).summary
  }

  /** 冷归档里最近 limit 条原消息（从旧到新） */
  getArchivedMessages(agentId: string, limit?: number): ChatMessage[] {
    if (!this.opts.host.agentExists(agentId) || !ChatFiles.validId(agentId)) return []
    const n = Math.min(MAX_ARCHIVE_READ, Math.max(1, Math.round(typeof limit === 'number' && Number.isFinite(limit) ? limit : DEFAULT_ARCHIVE_READ)))
    return this.chats.loadArchive(agentId).slice(-n)
  }

  /** 手动压缩：本机代理按远端会话续接，本地裁剪缩不了远端，安全拒绝；正在跑时不打断 */
  async compactChat(agentId: string): Promise<LlmCompactResult> {
    if (!this.opts.host.agentExists(agentId)) throw new Error('AI 不存在，可能已被吊销')
    const live = this.liveOf(agentId)
    const base = { summary: live.summary, keptCount: live.session.messages.length, archivedCount: 0 }
    if (this.isAcp(agentId)) return { compacted: false, reason: 'acp_remote_session', ...base }
    if (live.abort) return { compacted: false, reason: 'running', ...base }
    if (live.compacting) return { compacted: false, reason: 'compacting', ...base }
    const r = await this.compactSession(agentId, live)
    if (r.compacted) this.push(live, true)
    this.drainAfterCompact(agentId, live)
    return r
  }

  /** 上下文压缩设置（总结模型 + 阈值）；不含任何 API Key */
  getCompactionSettings(): CompactionSettings {
    return this.store.getCompactionSettings()
  }

  /** 按补丁改设置：只改传了的项，数值夹到合法范围；model 传 null 表示只用本地规则 */
  setCompactionSettings(patch: Partial<CompactionSettings>): CompactionSettings {
    return this.store.setCompactionSettings(patch)
  }

  getCompactionModel(): CompactionModelRef | null {
    return this.store.getCompactionModel()
  }

  setCompactionModel(model: CompactionModelRef | null): CompactionModelRef | null {
    return this.store.setCompactionModel(model)
  }

  /**
   * 用总结模型做一次纯总结（tools 为空、不连 MCP，只支持直连提供方）。
   * 没配总结模型且没传覆盖的 model 时返回 null；配置失效、调用失败、超时抛出能直接给用户看的中文，调用方据此回退本地规则
   */
  async summarizeForCompaction(input: CompactionSummarizeInput): Promise<CompactionSummarizeOutput | null> {
    if (this.closed) throw new Error('应用正在退出，没有做模型总结')
    const settings = this.getCompactionSettings()
    const ref = input.model === undefined ? settings.model : input.model
    if (!ref) return null
    const p = this.store.getProvider(String(ref.providerId ?? ''))
    if (!p) throw new Error('总结模型的提供方不存在，可能已被删除')
    if (p.kind === 'acp') throw new Error('本机代理（ACP）不能用来做上下文总结，请选直连的模型提供方')
    const modelId = String(ref.modelId ?? '').trim()
    if (!modelId) throw new Error('总结模型没有填写模型名')
    const conn = this.connOf(p.id)
    const text = await summarizeWithModel(
      { fetch: this.opts.fetch, conn, model: modelId },
      {
        kind: input.kind === 'group' ? 'group' : 'session',
        customPrompt: settings.customPrompt,
        ...(typeof input.existingSummary === 'string' && input.existingSummary.trim() ? { existingSummary: input.existingSummary } : {}),
        material: typeof input.material === 'string' ? input.material : '',
        ...(input.signal ? { signal: input.signal } : {})
      }
    )
    return { text, modelLabel: `${p.name} / ${modelId}` }
  }

  /** 立刻返回，后台执行；开不了头（没绑模型、Key 解不开、正在跑）时抛错，界面把输入还给用户 */
  sendChat(agentId: string, text: string): void {
    const t = String(text ?? '').trim()
    if (!t) throw new Error('消息不能为空')
    if (t.length > MAX_INPUT_CHARS) throw new Error(`消息太长（最多 ${MAX_INPUT_CHARS} 字），大段内容请放进文件让它读`)
    if (!this.opts.host.agentExists(agentId)) throw new Error('AI 不存在，可能已被吊销')
    const live = this.liveOf(agentId)
    if (live.abort) throw new Error('它还在回复，先停下或等它做完')
    if (live.compacting) throw new Error('正在压缩上下文，稍等几秒再发')
    this.start(agentId, live, t)
  }

  async stopChat(agentId: string): Promise<void> {
    await this.stop(agentId, '已停止')
  }

  async clearChat(agentId: string): Promise<void> {
    await this.stop(agentId, '已停止')
    const live = this.liveOf(agentId)
    live.session.messages = []
    live.session.status = 'idle'
    delete live.session.error
    delete live.session.usage
    live.pending = []
    live.summary = null
    // 清空对话 = 下次从新会话开始，本机代理也不再续原来的会话
    delete live.acp
    await this.acpPool.drop(agentId)
    this.chats.remove(agentId)
    this.push(live, true)
  }

  /** 应用退出前调用：停下所有对话并落盘 */
  async close(): Promise<void> {
    this.closed = true
    for (const off of this.unsubscribe.splice(0)) off()
    for (const l of this.live.values()) l.compacting?.abort()
    await Promise.all([...this.live.keys()].map((id) => this.stop(id, '应用已退出，对话停下了')))
    for (const l of this.live.values()) {
      clearTimeout(l.timer)
      clearTimeout(l.wakeTimer)
      clearTimeout(l.limitTimer)
      l.wakeTimer = undefined
      l.limitTimer = undefined
    }
    await this.acpPool.closeAll()
  }

  // ---------- 内部 ----------

  private stopReasonOf(agentId: string, live: Live): string | undefined {
    if (live.stopReason) return live.stopReason
    if (this.opts.host.isPaused()) return '用户按了全部停下'
    if (!this.opts.host.agentExists(agentId)) return '这个 AI 已被吊销'
    if (!this.store.getAgentModel(agentId)) return '模型绑定已解除'
    return undefined
  }

  private async stop(agentId: string, reason: string): Promise<void> {
    const live = this.live.get(agentId)
    // 正在请总结模型：中止请求（compactSession 回来看到已中止就什么都不动），压缩期间排着的通知和停止一样清掉
    if (live?.compacting) {
      live.compacting.abort()
      live.pending = []
    }
    if (live && (live.wakeTimer || live.limitTimer)) {
      clearTimeout(live.wakeTimer)
      clearTimeout(live.limitTimer)
      live.wakeTimer = undefined
      live.limitTimer = undefined
      live.pending = []
    }
    if (!live?.abort) return
    live.stopReason = reason
    live.pending = []
    live.abort.abort()
    await live.run
  }

  /** 推给界面：流式进度节流，开始和结束立刻推 */
  private push(live: Live, now = false): void {
    if (now) {
      clearTimeout(live.timer)
      live.timer = undefined
      this.emit('chat', live.session)
      return
    }
    if (live.timer) return
    live.timer = setTimeout(() => {
      live.timer = undefined
      this.emit('chat', live.session)
    }, PUSH_MS)
  }

  private save(agentId: string, live: Live): void {
    // 吊销后不再写回，免得 forget 删掉的文件又出现
    if (this.forgetting.has(agentId) || !this.opts.host.agentExists(agentId)) return
    try {
      this.chats.save(agentId, {
        messages: live.session.messages,
        ...(live.session.usage ? { usage: live.session.usage } : {}),
        ...(live.acp ? { acp: live.acp } : {}),
        ...(live.summary ? { summary: live.summary } : {})
      })
    } catch {
      // 磁盘满等：对话还在内存里，下一轮再试
    }
  }

  private start(agentId: string, live: Live, text: string, thread?: string): void {
    const model = this.store.getAgentModel(agentId)
    if (!model) throw new Error('这个 AI 还没有绑定模型')
    const provider = this.store.getProvider(model.providerId)
    if (!provider) throw new Error('模型提供方不存在，可能已被删除')
    // Key 解不开、提供方被删时在这里抛错，不留下一条孤零零的用户消息
    const conn = provider.kind === 'acp' ? undefined : this.connOf(model.providerId)
    if (provider.kind === 'acp') this.store.apiKeyOf(provider)
    // 新一轮开始前（这时不在运行）：上下文太长先压一次，原消息进冷归档；本机代理按远端会话续接，不压
    const pruned = conn ? this.autoCompact(agentId, live) : undefined
    trimHistory(live.session)
    // 本机代理：这一轮进哪条线的会话；对话页上的消息标出属于哪条线（默认会话不标）
    const runThread = provider.kind === 'acp' ? acpThreadOf(thread) : undefined
    const msg: ChatMessage = { id: crypto.randomUUID(), role: 'user', content: text, ts: Date.now() }
    if (runThread && runThread !== ACP_DEFAULT_THREAD) {
      msg.thread = runThread
      msg.threadTitle = (this.opts.host.channelLabel?.(runThread) ?? runThread).slice(0, 80)
    }
    live.runThread = runThread
    live.session.messages.push(msg)
    live.session.status = 'running'
    delete live.session.error
    const ac = new AbortController()
    live.abort = ac
    // 新一轮接管：限流重试不再单独触发，这一轮正常做完后 finish 会接着处理排着的通知
    clearTimeout(live.limitTimer)
    live.limitTimer = undefined
    live.stopReason = undefined
    this.save(agentId, live)
    this.push(live, true)
    live.run = conn ? this.execute(agentId, live, model, conn, ac, pruned) : this.executeAcp(agentId, live, model, ac)
  }

  /** 本机代理（ACP）跑一轮：每个 AI 一个代理进程，保活复用；会话 id 存进对话文件，下次接着聊 */
  private async executeAcp(agentId: string, live: Live, model: AgentModel, ac: AbortController): Promise<void> {
    let outcome: RunOutcome
    try {
      const p = this.store.getProvider(model.providerId)
      if (!p?.acp) throw new Error('模型提供方不存在，可能已被删除')
      const settings = p.acp
      const apiKey = this.store.apiKeyOf(p)
      const baseUrl = p.baseUrl || undefined
      // 配置变了（工作区、职位、工具开关、token）：代理连着的 MCP 会被断开，换一个新进程，再续原会话
      if (live.reset) {
        live.reset = false
        await this.acpPool.drop(agentId)
      }
      const endpoint = this.opts.host.mcpEndpoint(agentId)
      const launchOf = () => resolveLaunch({ settings, baseUrl, apiKey, model: model.model, dataDir: this.opts.dataDir, agentId })
      const launch = launchOf()
      const key = [p.id, JSON.stringify(settings), baseUrl ?? '', sha(apiKey ?? ''), launch.launchModel ?? '', endpoint.url, sha(endpoint.token)].join('|')
      const thread = live.runThread ?? ACP_DEFAULT_THREAD
      const saved = live.acp?.providerId === p.id ? live.acp.sessions[thread]?.sessionId : undefined
      const threadInfo = thread !== ACP_DEFAULT_THREAD ? { channel: thread, label: this.opts.host.channelLabel?.(thread) ?? thread } : undefined
      outcome = await runAcp(
        live.session,
        {
          connection: () => this.acpPool.get(agentId, key, () => launch),
          sessionId: saved,
          saveSessionId: (id) => {
            // 换了提供方：别的线的旧会话也不续了
            const state: AcpState = live.acp?.providerId === p.id ? live.acp : { providerId: p.id, sessions: {} }
            if (id) state.sessions[thread] = { sessionId: id, at: Date.now() }
            else delete state.sessions[thread]
            // 线太多：丢最久没用的
            const keys = Object.keys(state.sessions).sort((a, b) => state.sessions[b].at - state.sessions[a].at)
            for (const k of keys.slice(MAX_ACP_THREADS)) delete state.sessions[k]
            live.acp = Object.keys(state.sessions).length ? state : undefined
          },
          mcpUrl: endpoint.url,
          mcpToken: endpoint.token,
          sessionMeta: launch.sessionMeta,
          model: model.model,
          ...(launch.launchModel ? { launchModel: launch.launchModel } : {}),
          ...(launch.mcpHeaders ? { mcpHeaders: launch.mcpHeaders } : {}),
          preamble: acpPreamble(this.opts.host.agentName(agentId), settings.preset, model.systemPrompt, threadInfo),
          shouldStop: () => this.stopReasonOf(agentId, live),
          onProgress: () => this.push(live),
          onStep: () => this.save(agentId, live)
        },
        launch.cwd,
        ac.signal
      )
    } catch (e) {
      outcome = { kind: 'error', message: errorText(e) }
      live.session.messages.push({ id: crypto.randomUUID(), role: 'assistant', content: '', error: errorText(e), ts: Date.now() })
    }
    this.acpPool.release(agentId)
    this.finish(agentId, live, outcome)
  }

  /** 一轮结束：更新状态、落盘、推给界面；跑的时候来的通知正常做完才接着处理 */
  private finish(agentId: string, live: Live, outcome: RunOutcome): void {
    live.abort = undefined
    live.run = undefined
    live.session.status = outcome.kind === 'error' ? 'error' : 'idle'
    if (outcome.kind === 'error') live.session.error = outcome.message
    const pending = live.pending.splice(0)
    // 闲下来、没有排着的通知：上下文太长就趁空压一次
    if (outcome.kind === 'done' && !pending.length) this.autoCompactIdle(agentId, live)
    this.save(agentId, live)
    this.push(live, true)
    if (outcome.kind === 'done' && pending.length) this.autoStart(agentId, live, pending)
  }

  private async execute(agentId: string, live: Live, model: AgentModel, conn: ProviderConn, ac: AbortController, prunedResults?: PrunedResults): Promise<void> {
    let outcome: RunOutcome
    try {
      outcome = await runChat(
        live.session,
        {
          fetch: this.opts.fetch,
          conn,
          model,
          createServer: () => this.opts.host.createAgentServer(agentId),
          shouldStop: () => this.stopReasonOf(agentId, live),
          takeReset: () => {
            const r = live.reset
            live.reset = false
            return r
          },
          onProgress: () => this.push(live),
          onStep: () => this.save(agentId, live),
          summary: () => live.summary,
          prunedResults
        },
        ac.signal
      )
    } catch (e) {
      // runChat 自己不抛错，这里兜底
      outcome = { kind: 'error', message: errorText(e) }
    }
    this.finish(agentId, live, outcome)
  }

  /**
   * 同步执行一次规则压缩：先把要移出的原消息原子写进冷归档，成功了才换掉内存里的消息和摘要再落盘；
   * 归档写失败就原样返回，原消息一条不动。同步执行，清空、删除成员不会和它交错
   */
  private compactNow(agentId: string, live: Live, before: number, pruned: PrunedResults): LlmCompactResult {
    const keep = { summary: live.summary, keptCount: live.session.messages.length, archivedCount: 0, beforeChars: before, afterChars: before }
    if (this.forgetting.has(agentId) || !this.opts.host.agentExists(agentId)) return { compacted: false, reason: 'agent_gone', ...keep }
    const plan = this.planFor(live)
    if (!plan) return { compacted: false, reason: 'not_enough_turns', ...keep }
    return this.applyPlan(agentId, live, plan, before, { mode: 'rules' }, pruned)
  }

  /** 按设置里的保留轮次（sessionKeepTurns）规划一次压缩 */
  private planFor(live: Live): CompactPlan | undefined {
    return planCompaction(live.session.messages, live.summary, Date.now(), this.store.getCompactionSettings().sessionKeepTurns)
  }

  /** 落实压缩：先原子写冷归档，成功了才换内存里的消息和摘要再落盘；归档写失败原样返回，原消息一条不动 */
  private applyPlan(agentId: string, live: Live, plan: CompactPlan, before: number, extra: Pick<LlmCompactResult, 'mode' | 'modelLabel' | 'fallbackReason'>, pruned?: PrunedResults): LlmCompactResult {
    const keep = { summary: live.summary, keptCount: live.session.messages.length, archivedCount: 0, beforeChars: before, afterChars: before, ...extra }
    if (this.forgetting.has(agentId) || !this.opts.host.agentExists(agentId)) return { compacted: false, reason: 'agent_gone', ...keep }
    // 手动和自动都要严格变短。自动路径前后使用同一份轻裁投影，归档始终写原文。
    const after = contextChars(plan.kept, plan.summary, pruned)
    if (after >= before) return { compacted: false, reason: 'not_shorter', ...keep }
    try {
      this.chats.appendArchive(agentId, plan.archived)
    } catch {
      return { compacted: false, reason: 'archive_failed', ...keep }
    }
    live.session.messages = plan.kept
    live.summary = plan.summary
    this.save(agentId, live)
    return { compacted: true, summary: plan.summary, keptCount: plan.kept.length, archivedCount: plan.archived.length, beforeChars: before, afterChars: after, ...extra }
  }

  /**
   * 手动 / 闲时压缩：配了总结模型就把要归档的旧轮次整理成纯文本素材请模型总结，成功用模型摘要（mode=model）；
   * 模型残稿保留原对话，没配、网络失败、超时、配置失效回退本地规则。等模型期间 live.compacting 挡住新一轮，
   * 停止、清空、退出会中止请求；回来时对话已经变了（被清空、吊销、开始了新一轮）就什么都不动
   */
  private async compactSession(agentId: string, live: Live, pruned?: PrunedResults): Promise<LlmCompactResult> {
    const before = contextChars(live.session.messages, live.summary, pruned)
    const keep = { summary: live.summary, keptCount: live.session.messages.length, archivedCount: 0, beforeChars: before, afterChars: before }
    if (this.forgetting.has(agentId) || !this.opts.host.agentExists(agentId)) return { compacted: false, reason: 'agent_gone', ...keep }
    const plan = this.planFor(live)
    if (!plan) return { compacted: false, reason: 'not_enough_turns', ...keep }
    if (!this.store.getCompactionModel()) return this.applyPlan(agentId, live, plan, before, { mode: 'rules' }, pruned)
    const messages = live.session.messages
    const summary = live.summary
    const ac = new AbortController()
    live.compacting = ac
    let out: CompactionSummarizeOutput | null = null
    let fallbackReason: string | undefined
    let incomplete = false
    try {
      const { material } = sessionCompactionMaterial(plan.archived)
      out = await this.summarizeForCompaction({ kind: 'session', ...(summary?.text.trim() ? { existingSummary: summary.text } : {}), material, signal: ac.signal })
      if (!out) fallbackReason = '没有配置总结模型'
    } catch (e) {
      incomplete = e instanceof IncompleteSummaryError
      fallbackReason = errorText(e)
    } finally {
      if (live.compacting === ac) live.compacting = undefined
    }
    if (ac.signal.aborted || this.closed || this.live.get(agentId) !== live || live.abort || live.session.messages !== messages || live.summary !== summary) {
      return { compacted: false, reason: 'cancelled', summary: live.summary, keptCount: live.session.messages.length, archivedCount: 0, beforeChars: before, afterChars: before }
    }
    if (incomplete) return { compacted: false, reason: 'summary_truncated', ...keep, fallbackReason }
    if (out) return this.applyPlan(agentId, live, { ...plan, summary: { ...plan.summary, text: out.text } }, before, { mode: 'model', modelLabel: out.modelLabel }, pruned)
    return this.applyPlan(agentId, live, plan, before, { mode: 'rules', ...(fallbackReason ? { fallbackReason } : {}) }, pruned)
  }

  /** 只有到线才轻裁。条数保底线防止落盘丢轮次，轻裁不会减少条数。 */
  private autoPressure(agentId: string, live: Live) {
    if (live.abort || live.compacting || this.closed || this.isAcp(agentId)) return
    const limit = this.store.getCompactionSettings().sessionAutoChars
    if (!limit) return
    const messages = live.session.messages
    const crowded = messages.length >= AUTO_COMPACT_MESSAGES
    if (!crowded && contextChars(messages, live.summary) < limit) return
    const pruned = pruneToolResults(messages)
    const chars = contextChars(messages, live.summary, pruned)
    return { pruned, chars, full: crowded || chars >= limit }
  }

  /** 新一轮开始前的保底：同步规则压缩，不等模型；失败不影响这一轮 */
  private autoCompact(agentId: string, live: Live): PrunedResults | undefined {
    const pressure = this.autoPressure(agentId, live)
    if (!pressure?.full) return pressure?.pruned
    try {
      this.compactNow(agentId, live, pressure.chars, pressure.pruned)
    } catch {
      // 规则压缩本身不该抛错；万一抛了，这一轮照常用原消息跑
    }
    return pressure.pruned
  }

  /** 一轮做完闲下来：没配总结模型时同步规则压缩；配了就在后台请模型总结，期间来的通知排着，压完再接 */
  private autoCompactIdle(agentId: string, live: Live): void {
    const pressure = this.autoPressure(agentId, live)
    if (!pressure?.full) return
    void this.compactSession(agentId, live, pressure.pruned)
      .then((r) => {
        if (r.compacted) this.push(live, true)
      })
      .catch(() => {})
      .finally(() => this.drainAfterCompact(agentId, live))
  }

  /** 压缩结束后接着处理期间排着的通知 */
  private drainAfterCompact(agentId: string, live: Live): void {
    if (live.compacting || live.abort || this.closed || !live.pending.length) return
    if (this.live.get(agentId) !== live || !this.opts.host.agentExists(agentId)) return
    this.autoStart(agentId, live, live.pending.splice(0))
  }

  private onNotice(agentId: string, text: string, channel?: string): void {
    if (this.closed || this.opts.host.isPaused()) return
    if (!this.store.getAgentModel(agentId)?.autoTasks || !this.opts.host.agentExists(agentId)) return
    const live = this.liveOf(agentId)
    const notice: PendingNotice = { text, ...(channel ? { thread: channel } : {}) }
    if (live.abort || live.compacting) {
      // 正在跑：通知也会附在它下一个工具结果的【通知】里，这里留一份，防止它在那之前就做完了
      live.pending.push(notice)
      if (live.pending.length > MAX_PENDING_NOTICES) live.pending.splice(0, live.pending.length - MAX_PENDING_NOTICES)
      return
    }
    // 同一阵通知合成一次模型请求，保留原文和顺序。ACP 按会话分线，沿用原调度。
    if (!this.isAcp(agentId)) {
      live.pending.push(notice)
      // 从本机代理切回或开始失败留下的旧通知可能已经不少：和正在跑时一样只留最近 MAX_PENDING_NOTICES 条
      if (live.pending.length > MAX_PENDING_NOTICES) live.pending.splice(0, live.pending.length - MAX_PENDING_NOTICES)
      const flush = () => {
        clearTimeout(live.wakeTimer)
        live.wakeTimer = undefined
        if (!live.abort && !live.compacting && live.pending.length && this.opts.host.agentExists(agentId)) {
          this.autoStart(agentId, live, live.pending.splice(0))
        }
      }
      if (live.pending.length >= MAX_PENDING_NOTICES) flush()
      else live.wakeTimer ??= setTimeout(flush, 150)
      return
    }
    this.autoStart(agentId, live, [...live.pending.splice(0), notice])
  }

  /** 这个 AI 绑的是不是本机代理 */
  private isAcp(agentId: string): boolean {
    const m = this.store.getAgentModel(agentId)
    return !!m && this.store.getProvider(m.providerId)?.kind === 'acp'
  }

  private autoStart(agentId: string, live: Live, notices: PendingNotice[]): void {
    if (this.closed || this.opts.host.isPaused() || !this.store.getAgentModel(agentId)?.autoTasks) return
    const now = Date.now()
    live.autoRuns = live.autoRuns.filter((t) => now - t < AUTO_WINDOW_MS)
    if (live.autoRuns.length >= MAX_AUTO_RUNS) {
      // 不丢：排回队列（只留最近 MAX_PENDING_NOTICES 条），等最早那次自动开始滑出窗口后再试一次
      live.pending.unshift(...notices)
      if (live.pending.length > MAX_PENDING_NOTICES) live.pending.splice(0, live.pending.length - MAX_PENDING_NOTICES)
      if (live.pending.length && !live.limitTimer) {
        const delay = Math.max(0, live.autoRuns[0] + AUTO_WINDOW_MS - now) + LIMIT_RETRY_SLACK_MS
        live.limitTimer = setTimeout(() => this.retryLimited(agentId, live), delay)
      }
      if (!live.autoLimited) {
        live.autoLimited = true
        live.session.messages.push({
          id: crypto.randomUUID(),
          role: 'assistant',
          content: '',
          error: `10 分钟内已经自动接活 ${MAX_AUTO_RUNS} 次，先不自动开始了（可能是几个 AI 在来回派活）。排着的通知会保留，限流解除后自动接着处理；按全部停下或停止会清掉它们`,
          ts: now
        })
        this.save(agentId, live)
        this.push(live, true)
      }
      return
    }
    // 本机代理：一轮只做一条线的通知（各线各自的会话）；别的线排回去，这一轮正常做完再接着做
    let batch = notices
    let thread: string | undefined
    if (this.isAcp(agentId) && notices.length) {
      thread = acpThreadOf(notices[0].thread)
      batch = notices.filter((n) => acpThreadOf(n.thread) === thread)
      const rest = notices.filter((n) => acpThreadOf(n.thread) !== thread)
      if (rest.length) live.pending.unshift(...rest)
    }
    live.autoRuns.push(now)
    live.autoLimited = false
    // 界面按【通知】开头识别成通知条（和 ui-tools 约定）
    const text = `【通知】\n${batch.map((n) => `- ${n.text}`).join('\n')}\n请处理。`
    try {
      this.start(agentId, live, text, thread)
    } catch (e) {
      // 提供方被删、Key 解不开：记一条错误，用户打开对话就能看到
      live.session.messages.push({ id: crypto.randomUUID(), role: 'assistant', content: '', error: `自动接活没能开始：${errorText(e)}`, ts: now })
      live.session.status = 'error'
      live.session.error = errorText(e)
      this.save(agentId, live)
      this.push(live, true)
    }
  }

  /** 限流窗口到期：还没被暂停、停止、接管或吊销，就把排着的通知做掉（autoStart 里再查一遍暂停和 autoTasks） */
  private retryLimited(agentId: string, live: Live): void {
    live.limitTimer = undefined
    // 正在压缩：先不接，压完 drainAfterCompact 会接着做（那时再按限流窗口判断）
    if (this.closed || live.abort || live.compacting || !live.pending.length) return
    if (this.live.get(agentId) !== live || !this.opts.host.agentExists(agentId)) return
    this.autoStart(agentId, live, live.pending.splice(0))
  }

  /** 只标记正在跑的：空闲的 AI 下次开始对话本来就会新建 MCP 服务；空闲的本机代理进程连着的 MCP 已被断开，直接结束，下次重开再续会话 */
  private onReset(agentIds: string[]): void {
    const all = agentIds.includes('*')
    for (const [id, l] of this.live) if (l.abort && (all || agentIds.includes(id))) l.reset = true
    for (const id of all ? [...this.live.keys()] : agentIds) if (!this.live.get(id)?.abort) void this.acpPool.drop(id)
  }

  /** 急停时停下所有对话；AI 被吊销时停下并删掉它的绑定和对话 */
  private onHostState(): void {
    if (this.closed) return
    if (this.opts.host.isPaused()) {
      for (const [id, l] of this.live) if (l.abort || l.compacting || l.wakeTimer || l.limitTimer) void this.stop(id, '用户按了全部停下')
    }
    const gone = new Set<string>()
    for (const id of Object.keys(this.store.agentModels())) if (!this.opts.host.agentExists(id)) gone.add(id)
    for (const id of this.live.keys()) if (!this.opts.host.agentExists(id)) gone.add(id)
    for (const id of gone) void this.forget(id)
  }

  private async forget(agentId: string): Promise<void> {
    if (this.forgetting.has(agentId)) return
    this.forgetting.add(agentId)
    try {
      await this.stop(agentId, '这个 AI 已被吊销')
      await this.acpPool.drop(agentId)
      const l = this.live.get(agentId)
      if (l) clearTimeout(l.timer)
      this.live.delete(agentId)
      if (ChatFiles.validId(agentId)) this.chats.remove(agentId)
      if (this.store.getAgentModel(agentId)) this.store.setAgentModel(agentId, null)
    } catch {
      // 删文件失败不影响别的 AI
    } finally {
      this.forgetting.delete(agentId)
    }
  }
}
