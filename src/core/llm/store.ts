// 内置 AI 的存储：数据目录/llm.json（提供方、AI 的模型绑定），数据目录/chats/<agentId>.json（对话）。
// apiKey 只在主进程里用，不发给界面；能加密时用主进程注入的 SecretBox（Electron safeStorage）加密
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { JsonStore } from '../jsonStore'
import {
  COMPACTION_PROMPT_LIMIT,
  DEFAULT_COMPACTION_SETTINGS,
  type AcpSettings,
  type AgentModel,
  type ChatMessage,
  type ChatToolCall,
  type CompactionModelRef,
  type CompactionNumKey,
  type CompactionSettings,
  type LlmSessionSummary,
  type ModelProviderView,
  type ProviderInput,
  type ProviderKind
} from '../types'
import { normalizeBaseUrl } from './providers'

/** 主进程注入的加密：seal 不可用时返回 null（退回明文存储）；open 解不开时抛错 */
export interface SecretBox {
  seal(plain: string): string | null
  open(sealed: string): string
}

interface StoredKey {
  /** safe：SecretBox 加密后的字符串；plain：明文（系统不支持加密时） */
  enc: 'safe' | 'plain'
  value: string
}

export interface StoredProvider {
  id: string
  name: string
  kind: ProviderKind
  baseUrl: string
  models: string[]
  apiKey?: StoredKey
  /** kind 为 acp 时才有 */
  acp?: AcpSettings
}

interface LlmFile {
  providers: StoredProvider[]
  /** agentId → 模型绑定 */
  agents: Record<string, AgentModel>
  /** 上下文压缩设置（总结模型 + 阈值）；旧文件没有这一项时用默认值 */
  compaction?: CompactionSettings
}

const MAX_MODELS = 500
const MAX_SYSTEM_PROMPT = 20_000
const MAX_STEPS_LIMIT = 200

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {})
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function cleanModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const names = raw.map((m) => str(m).trim().slice(0, 200)).filter(Boolean)
  return [...new Set(names)].slice(0, MAX_MODELS)
}

/** 校验并规范化模型绑定（界面传来的和文件里读到的都过一遍） */
export function normalizeAgentModel(raw: unknown): AgentModel {
  const o = obj(raw)
  const providerId = str(o.providerId).trim()
  if (!providerId) throw new Error('请选择模型提供方')
  const model = str(o.model).trim().slice(0, 200)
  if (!model) throw new Error('请填写模型名')
  const out: AgentModel = { providerId, model }
  const prompt = str(o.systemPrompt).trim()
  if (prompt) out.systemPrompt = prompt.slice(0, MAX_SYSTEM_PROMPT)
  if (finite(o.temperature)) out.temperature = Math.round(Math.min(2, Math.max(0, o.temperature)) * 100) / 100
  if (finite(o.maxSteps)) out.maxSteps = Math.min(MAX_STEPS_LIMIT, Math.max(1, Math.round(o.maxSteps)))
  if (o.autoTasks === true) out.autoTasks = true
  return out
}

/** 读文件时只留结构对的提供方：手改过或旧版本的文件不至于让整个功能崩掉 */
function readProvider(raw: unknown): StoredProvider | undefined {
  const o = obj(raw)
  const kind = kindOf(o.kind)
  const acp = kind === 'acp' ? readAcp(o.acp) : undefined
  if (!kind || !str(o.id) || (kind !== 'acp' && !str(o.baseUrl)) || (kind === 'acp' && !acp)) return undefined
  const key = obj(o.apiKey)
  const apiKey: StoredKey | undefined =
    (key.enc === 'safe' || key.enc === 'plain') && str(key.value) ? { enc: key.enc, value: str(key.value) } : undefined
  return { id: str(o.id), name: str(o.name) || str(o.id), kind, baseUrl: str(o.baseUrl), models: cleanModels(o.models), ...(apiKey ? { apiKey } : {}), ...(acp ? { acp } : {}) }
}

function kindOf(v: unknown): ProviderKind | undefined {
  return v === 'anthropic' || v === 'openai' || v === 'acp' ? v : undefined
}

const ACP_PRESETS = new Set(['claude', 'codex', 'antigravity'])
const MAX_COMMAND = 500

/** 本机代理的设置：预设必须是认识的那几家；命令是可选的路径 */
function readAcp(raw: unknown): AcpSettings | undefined {
  const o = obj(raw)
  const preset = str(o.preset)
  if (!ACP_PRESETS.has(preset)) return undefined
  const command = str(o.command).trim()
  return { preset: preset as AcpSettings['preset'], ...(command && command.length <= MAX_COMMAND && !/[\r\n\0]/.test(command) ? { command } : {}) }
}

/** 本机代理的接口地址可以不填（用代理自己的登录）；填了要是合法的 http(s) 网址 */
function normalizeAcpBaseUrl(raw: string): string {
  const u = raw.trim().replace(/\/+$/, '')
  if (!u) return ''
  let parsed: URL
  try {
    parsed = new URL(u)
  } catch {
    throw new Error('接口地址不是合法的网址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('接口地址要以 http:// 或 https:// 开头')
  return u
}

// ---------- 上下文压缩设置 ----------

/** 各数值项的范围；zeroOff：填 0 表示关掉这一项，不夹到最小值 */
export const COMPACTION_LIMITS: Readonly<Record<CompactionNumKey, { min: number; max: number; zeroOff: boolean; label: string }>> = {
  groupSuggestMessages: { min: 20, max: 10_000, zeroOff: true, label: '群聊提醒条数' },
  groupSuggestChars: { min: 5_000, max: 2_000_000, zeroOff: true, label: '群聊提醒字数' },
  groupKeepRecent: { min: 5, max: 500, zeroOff: false, label: '群聊保留原文条数' },
  sessionAutoChars: { min: 20_000, max: 1_000_000, zeroOff: true, label: '内置会话自动压缩字数' },
  sessionKeepTurns: { min: 1, max: 50, zeroOff: false, label: '内置会话保留轮次' }
}
const COMPACTION_NUM_KEYS = Object.keys(COMPACTION_LIMITS) as CompactionNumKey[]

function clampSetting(key: CompactionNumKey, v: number): number {
  const { min, max, zeroOff } = COMPACTION_LIMITS[key]
  const n = Math.round(v)
  if (zeroOff && n <= 0) return 0
  return Math.min(max, Math.max(min, n))
}

/** 总结模型引用：提供方和模型名都要有，不合法返回 null */
export function readCompactionModel(raw: unknown): CompactionModelRef | null {
  const o = obj(raw)
  const providerId = str(o.providerId).trim().slice(0, 64)
  const modelId = str(o.modelId).trim().slice(0, 200)
  return providerId && modelId ? { providerId, modelId } : null
}

/** 读压缩设置：缺的、坏的项用默认值，数值夹到合法范围（文件里读到的和界面传来的都过一遍） */
export function readCompactionSettings(raw: unknown): CompactionSettings {
  const o = obj(raw)
  const out: CompactionSettings = { ...DEFAULT_COMPACTION_SETTINGS, model: readCompactionModel(o.model) }
  const prompt = str(o.customPrompt).trim()
  if (prompt.length <= COMPACTION_PROMPT_LIMIT) out.customPrompt = prompt
  for (const k of COMPACTION_NUM_KEYS) {
    const v = o[k]
    if (finite(v)) out[k] = clampSetting(k, v)
  }
  return out
}

export class LlmStore {
  private readonly json: JsonStore<LlmFile>

  constructor(
    file: string,
    private readonly secrets: SecretBox | undefined,
    onChange?: () => void
  ) {
    this.json = new JsonStore<LlmFile>(file, () => ({ providers: [], agents: {} }), onChange)
  }

  private data(): LlmFile {
    const d = this.json.get()
    const providers = (Array.isArray(d.providers) ? d.providers : []).map(readProvider).filter((p): p is StoredProvider => !!p)
    const agents: Record<string, AgentModel> = {}
    for (const [id, m] of Object.entries(obj(d.agents))) {
      try {
        agents[id] = normalizeAgentModel(m)
      } catch {
        // 坏掉的绑定当作没绑定
      }
    }
    const compaction = readCompactionSettings(d.compaction)
    // 总结模型只认还在的直连提供方：被删掉或改成本机代理后当作没配，不留悬空引用
    const ref = compaction.model
    if (ref && !providers.some((p) => p.id === ref.providerId && p.kind !== 'acp')) compaction.model = null
    return { providers, agents, compaction }
  }

  private mutate(fn: (d: LlmFile) => void): void {
    const d = this.data()
    fn(d)
    this.json.set(d)
  }

  // ---------- 提供方 ----------

  private view(p: StoredProvider): ModelProviderView {
    return { id: p.id, name: p.name, kind: p.kind, baseUrl: p.baseUrl, hasKey: !!p.apiKey, models: [...p.models], ...(p.acp ? { acp: { ...p.acp } } : {}) }
  }

  listProviders(): ModelProviderView[] {
    return this.data().providers.map((p) => this.view(p))
  }

  getProvider(id: string): StoredProvider | undefined {
    return this.data().providers.find((p) => p.id === id)
  }

  private seal(key: string): StoredKey {
    let sealed: string | null = null
    try {
      sealed = this.secrets?.seal(key) ?? null
    } catch {
      // 加密不可用（例如 Linux 没有密钥环）：退回明文，不让保存失败
      sealed = null
    }
    return sealed ? { enc: 'safe', value: sealed } : { enc: 'plain', value: key }
  }

  /** 取明文 apiKey 发请求用；没填返回 undefined（Ollama 等本地服务不需要） */
  apiKeyOf(p: StoredProvider): string | undefined {
    if (!p.apiKey) return undefined
    if (p.apiKey.enc === 'plain') return p.apiKey.value
    try {
      if (!this.secrets) throw new Error('no secret box')
      return this.secrets.open(p.apiKey.value)
    } catch {
      throw new Error(`「${p.name}」的 API Key 解不开（换了电脑或系统账号后会这样），请在设置里重新填写`)
    }
  }

  saveProvider(input: ProviderInput): ModelProviderView {
    const i = obj(input)
    const kind = kindOf(i.kind)
    if (!kind) throw new Error('不支持的接口类型')
    const name = str(i.name).trim().slice(0, 40)
    if (!name) throw new Error('名字不能为空')
    const acp = kind === 'acp' ? readAcp(i.acp) : undefined
    if (kind === 'acp' && !acp) throw new Error('请选择是哪一个本机代理（Claude Code、Codex、Antigravity）')
    const baseUrl = kind === 'acp' ? normalizeAcpBaseUrl(str(i.baseUrl)) : normalizeBaseUrl(kind, str(i.baseUrl))
    const id = str(i.id)
    const existing = id ? this.getProvider(id) : undefined
    if (id && !existing) throw new Error('提供方不存在，可能已被删除')

    let apiKey = existing?.apiKey
    if (typeof i.apiKey === 'string') {
      // 复制粘贴常带空格；换行或 NUL 会让请求头非法，直接拒绝
      const k = i.apiKey.trim()
      if (/[\r\n\0]/.test(k)) throw new Error('API Key 里有换行或空字符，请重新复制')
      apiKey = k ? this.seal(k) : undefined
    }
    const p: StoredProvider = {
      id: existing?.id ?? 'p_' + crypto.randomBytes(6).toString('hex'),
      name,
      kind,
      baseUrl,
      models: Array.isArray(i.models) ? cleanModels(i.models) : (existing?.models ?? []),
      ...(apiKey ? { apiKey } : {}),
      ...(acp ? { acp } : {})
    }
    this.mutate((d) => {
      d.providers = existing ? d.providers.map((x) => (x.id === p.id ? p : x)) : [...d.providers, p]
    })
    return this.view(p)
  }

  /** 删除提供方，并解除用到它的 AI 的绑定；返回被解绑的 agentId */
  removeProvider(id: string): string[] {
    const affected: string[] = []
    this.mutate((d) => {
      d.providers = d.providers.filter((p) => p.id !== id)
      for (const [agentId, m] of Object.entries(d.agents)) {
        if (m.providerId !== id) continue
        affected.push(agentId)
        delete d.agents[agentId]
      }
      // 总结模型指向它的一起清掉（读的时候也会兜底当作没配）
      if (d.compaction?.model?.providerId === id) d.compaction = { ...d.compaction, model: null }
    })
    return affected
  }

  // ---------- 备份恢复（不含 API Key） ----------

  /** 导出提供方（不含 API Key，只标 hasKey）和模型绑定 */
  exportForBackup(): { providers: (Omit<StoredProvider, 'apiKey'> & { hasKey: boolean })[]; agents: Record<string, AgentModel> } {
    const d = this.data()
    return { providers: d.providers.map(({ apiKey, ...p }) => ({ ...p, models: [...p.models], hasKey: !!apiKey })), agents: { ...d.agents } }
  }

  /**
   * 导入提供方和模型绑定：按 id 合并。已有的提供方保留本机的 API Key，只更新名字、类型、地址、模型；
   * 新的提供方没有 Key，要用户重新填。坏条目丢掉；绑定到不存在的提供方或 AI 的绑定丢掉
   */
  importFromBackup(input: { providers?: unknown; agents?: unknown }, agentExists: (id: string) => boolean): { added: string[]; updated: string[]; needKey: string[]; bindings: number; dropped: number } {
    const out = { added: [] as string[], updated: [] as string[], needKey: [] as string[], bindings: 0, dropped: 0 }
    this.mutate((d) => {
      for (const raw of Array.isArray(input.providers) ? input.providers : []) {
        const o = obj(raw)
        const kind = kindOf(o.kind)
        const acp = kind === 'acp' ? readAcp(o.acp) : undefined
        const id = str(o.id).trim()
        const name = str(o.name).trim().slice(0, 40)
        let baseUrl = ''
        try {
          baseUrl = kind === 'acp' ? normalizeAcpBaseUrl(str(o.baseUrl)) : kind ? normalizeBaseUrl(kind, str(o.baseUrl)) : ''
        } catch {
          baseUrl = kind === 'acp' ? '' : ''
        }
        if (!kind || !/^[\w-]{1,64}$/.test(id) || !name || (kind !== 'acp' && !baseUrl) || (kind === 'acp' && !acp)) {
          out.dropped++
          continue
        }
        const existing = d.providers.find((p) => p.id === id)
        const p: StoredProvider = { id, name, kind, baseUrl, models: cleanModels(o.models), ...(existing?.apiKey ? { apiKey: existing.apiKey } : {}), ...(acp ? { acp } : {}) }
        if (existing) {
          d.providers = d.providers.map((x) => (x.id === id ? p : x))
          out.updated.push(name)
        } else {
          d.providers.push(p)
          out.added.push(name)
        }
        if (!p.apiKey && o.hasKey === true) out.needKey.push(name)
      }
      for (const [agentId, m] of Object.entries(obj(input.agents))) {
        try {
          const model = normalizeAgentModel(m)
          if (!agentExists(agentId) || !d.providers.some((p) => p.id === model.providerId)) {
            out.dropped++
            continue
          }
          d.agents[agentId] = model
          out.bindings++
        } catch {
          out.dropped++
        }
      }
    })
    return out
  }

  // ---------- 模型绑定 ----------

  agentModels(): Record<string, AgentModel> {
    return this.data().agents
  }

  getAgentModel(agentId: string): AgentModel | undefined {
    return this.data().agents[agentId]
  }

  setAgentModel(agentId: string, model: AgentModel | null): void {
    const next = model === null ? null : normalizeAgentModel(model)
    if (next && !this.getProvider(next.providerId)) throw new Error('模型提供方不存在，可能已被删除')
    this.mutate((d) => {
      if (next) d.agents[agentId] = next
      else delete d.agents[agentId]
    })
  }

  // ---------- 上下文压缩设置 ----------

  getCompactionSettings(): CompactionSettings {
    const c = this.data().compaction ?? readCompactionSettings(undefined)
    return { ...c, model: c.model ? { ...c.model } : null }
  }

  /** 按补丁改设置：只改传了的项；数值夹到合法范围；model 传 null 表示只用本地规则 */
  setCompactionSettings(patch: Partial<CompactionSettings>): CompactionSettings {
    const p = obj(patch)
    const next = this.getCompactionSettings()
    if (p.model !== undefined) next.model = this.checkCompactionModel(p.model)
    if (p.customPrompt !== undefined) {
      if (typeof p.customPrompt !== 'string') throw new Error('自定义压缩提示词需要填写文本')
      const prompt = p.customPrompt.trim()
      if (prompt.length > COMPACTION_PROMPT_LIMIT) throw new Error(`自定义压缩提示词最多 ${COMPACTION_PROMPT_LIMIT} 字，请精简后保存`)
      next.customPrompt = prompt
    }
    for (const k of COMPACTION_NUM_KEYS) {
      const v = p[k]
      if (v === undefined) continue
      if (!finite(v)) throw new Error(`${COMPACTION_LIMITS[k].label}要填数字`)
      next[k] = clampSetting(k, v)
    }
    this.mutate((d) => {
      d.compaction = next
    })
    return this.getCompactionSettings()
  }

  getCompactionModel(): CompactionModelRef | null {
    return this.getCompactionSettings().model
  }

  setCompactionModel(model: CompactionModelRef | null): CompactionModelRef | null {
    return this.setCompactionSettings({ model }).model
  }

  /** 总结模型只能选还在的直连提供方（OpenAI 兼容 / Anthropic）；本机代理带工具和工作区，不能拿来做纯总结 */
  private checkCompactionModel(raw: unknown): CompactionModelRef | null {
    if (raw === null) return null
    const ref = readCompactionModel(raw)
    if (!ref) throw new Error('请选择总结用的模型提供方并填写模型名')
    const provider = this.getProvider(ref.providerId)
    if (!provider) throw new Error('模型提供方不存在，可能已被删除')
    if (provider.kind === 'acp') throw new Error('本机代理（ACP）不能用来做上下文总结，请选直连的模型提供方')
    return ref
  }
}

// ---------- 对话 ----------

export interface SavedChat {
  messages: ChatMessage[]
  usage?: { input: number; output: number }
  /** 本机代理（ACP）的会话：每条线一个（任务的线的频道 id → 会话，'default' 是不在任务线里的）；换了提供方就不续 */
  acp?: AcpState
  /** 早期对话的压缩摘要；对应的原消息在冷归档文件 <agentId>.archive.json 里 */
  summary?: LlmSessionSummary
}

/** 默认会话的键：大厅、项目群、对话页直接说的都进它 */
export const ACP_DEFAULT_THREAD = 'default'
/** 一个 AI 最多记多少条线的会话，超了丢最久没用的 */
export const MAX_ACP_THREADS = 50

export interface AcpState {
  providerId: string
  /** 线 → 代理会话；at 是最后一次用的时间 */
  sessions: Record<string, { sessionId: string; at: number }>
}

const THREAD_KEY_RE = /^(default|ws:[A-Za-z0-9_-]{1,64}\.c_t[a-z0-9]{5,19})$/

/** 对话文件里的 acp：新格式是会话表；旧格式（第 69 批）是单个 { sessionId, providerId }，当成默认会话 */
export function readAcpState(raw: unknown): AcpState | undefined {
  const a = obj(raw)
  const providerId = str(a.providerId).slice(0, 64)
  if (!providerId) return undefined
  if (str(a.sessionId)) return { providerId, sessions: { [ACP_DEFAULT_THREAD]: { sessionId: str(a.sessionId).slice(0, 200), at: 0 } } }
  const sessions: AcpState['sessions'] = {}
  const rows = Object.entries(obj(a.sessions))
    .map(([k, v]) => ({ k, id: str(obj(v).sessionId).slice(0, 200), at: finite(obj(v).at) ? (obj(v).at as number) : 0 }))
    .filter((r) => THREAD_KEY_RE.test(r.k) && r.id)
    .sort((x, y) => y.at - x.at)
    .slice(0, MAX_ACP_THREADS)
  for (const r of rows) sessions[r.k] = { sessionId: r.id, at: r.at }
  return Object.keys(sessions).length ? { providerId, sessions } : undefined
}

/** agentId 会拼进文件名，只允许 config 生成的那种 id，防止 ../ 越出目录 */
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/

function readToolCall(raw: unknown): ChatToolCall | undefined {
  const o = obj(raw)
  if (!str(o.name)) return undefined
  const status = o.status === 'ok' || o.status === 'error' || o.status === 'running' ? o.status : 'error'
  return { id: str(o.id), name: str(o.name), args: obj(o.args), status, ...(typeof o.result === 'string' ? { result: o.result } : {}) }
}

function readMessage(raw: unknown): ChatMessage | undefined {
  const o = obj(raw)
  if ((o.role !== 'user' && o.role !== 'assistant') || typeof o.content !== 'string') return undefined
  const toolCalls = Array.isArray(o.toolCalls) ? o.toolCalls.map(readToolCall).filter((c): c is ChatToolCall => !!c) : []
  return {
    id: str(o.id) || crypto.randomUUID(),
    role: o.role,
    content: o.content,
    ts: finite(o.ts) ? o.ts : Date.now(),
    ...(typeof o.reasoning === 'string' && o.reasoning ? { reasoning: o.reasoning } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(typeof o.error === 'string' && o.error ? { error: o.error } : {}),
    ...(typeof o.thread === 'string' && THREAD_KEY_RE.test(o.thread) && o.thread !== ACP_DEFAULT_THREAD ? { thread: o.thread } : {}),
    ...(typeof o.threadTitle === 'string' && o.threadTitle ? { threadTitle: o.threadTitle.slice(0, 80) } : {})
  }
}

/** 摘要正文上限（规则压缩自己控在约 7000 字，这里防手改过的文件） */
const MAX_SUMMARY_TEXT = 20_000
/** 冷归档最多留多少条原消息，超了丢最早的 */
export const MAX_ARCHIVED_MESSAGES = 5000

export function readSummary(raw: unknown): LlmSessionSummary | undefined {
  const o = obj(raw)
  const text = str(o.text)
  const through = str(o.throughMessageId)
  if (!text.trim() || !through) return undefined
  return {
    throughMessageId: through.slice(0, 100),
    archivedCount: finite(o.archivedCount) ? Math.max(0, Math.round(o.archivedCount)) : 0,
    rev: finite(o.rev) ? Math.max(1, Math.round(o.rev)) : 1,
    updatedAt: finite(o.updatedAt) ? o.updatedAt : 0,
    text: text.slice(0, MAX_SUMMARY_TEXT)
  }
}

export class ChatFiles {
  constructor(private readonly dir: string) {}

  static validId(agentId: string): boolean {
    return AGENT_ID_RE.test(agentId)
  }

  private file(agentId: string): string {
    if (!ChatFiles.validId(agentId)) throw new Error('AI id 不合法')
    return path.join(this.dir, `${agentId}.json`)
  }

  load(agentId: string): SavedChat {
    const file = this.file(agentId)
    if (!fs.existsSync(file)) return { messages: [] }
    try {
      const j = obj(JSON.parse(fs.readFileSync(file, 'utf8')))
      const messages = (Array.isArray(j.messages) ? j.messages : []).map(readMessage).filter((m): m is ChatMessage => !!m)
      const u = obj(j.usage)
      const acp = readAcpState(j.acp)
      const summary = readSummary(j.summary)
      return { messages, ...(finite(u.input) && finite(u.output) ? { usage: { input: u.input, output: u.output } } : {}), ...(acp ? { acp } : {}), ...(summary ? { summary } : {}) }
    } catch {
      // 不静默丢对话：损坏的文件留一份备份
      fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`)
      return { messages: [] }
    }
  }

  save(agentId: string, chat: SavedChat): void {
    const file = this.file(agentId)
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(chat), 'utf8')
    fs.renameSync(tmp, file)
  }

  remove(agentId: string): void {
    fs.rmSync(this.file(agentId), { force: true })
    // 清空对话、删除成员时冷归档一起删，不留下能「复活」的旧记录
    fs.rmSync(this.archiveFile(agentId), { force: true })
    fs.rmSync(`${this.archiveFile(agentId)}.tmp`, { force: true, recursive: true })
  }

  // ---------- 冷归档（压缩时移出上下文的原消息） ----------

  private archiveFile(agentId: string): string {
    // agentId 里没有点号，不会和别的 AI 的对话文件撞名
    if (!ChatFiles.validId(agentId)) throw new Error('AI id 不合法')
    return path.join(this.dir, `${agentId}.archive.json`)
  }

  private readArchiveStrict(agentId: string): ChatMessage[] {
    const file = this.archiveFile(agentId)
    if (!fs.existsSync(file)) return []
    const j = obj(JSON.parse(fs.readFileSync(file, 'utf8')))
    return (Array.isArray(j.messages) ? j.messages : []).map(readMessage).filter((m): m is ChatMessage => !!m)
  }

  /** 读冷归档，从旧到新；坏了或没有返回空 */
  loadArchive(agentId: string): ChatMessage[] {
    try {
      return this.readArchiveStrict(agentId)
    } catch {
      return []
    }
  }

  /**
   * 追加到冷归档：先写临时文件再原子替换，失败直接抛错（调用方据此不动原消息）。
   * 按 id 去重：上次归档成功但对话文件没写上、重试时不会归档两份。返回归档后的总条数
   */
  appendArchive(agentId: string, msgs: ChatMessage[]): number {
    const file = this.archiveFile(agentId)
    let old: ChatMessage[] = []
    if (fs.existsSync(file)) {
      try {
        old = this.readArchiveStrict(agentId)
      } catch {
        // 旧归档坏了：留一份备份再重新开始，不静默丢
        fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`)
      }
    }
    const ids = new Set(old.map((m) => m.id))
    const merged = [...old, ...msgs.filter((m) => !ids.has(m.id))].slice(-MAX_ARCHIVED_MESSAGES)
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ messages: merged }), 'utf8')
    fs.renameSync(tmp, file)
    return merged.length
  }
}
