// 本机编程代理（ACP）：工作台按需拉起 Claude Code、Codex、Antigravity，经 Agent Client Protocol（JSON-RPC，stdio 一行一条）对话。
// 代理连的是这个 AI 身份自己的 HTTP MCP 地址（带 token），所以三档工具、项目权限、审计、全部停下照常生效。
// 权限：
//   - 工作台自己的 MCP 工具：许可请求自动放行；
//   - 代理自带的读写文件、跑命令：许可请求一律拒绝。Claude 用 tools: [] 整个关掉；Codex 用只读模式 + 关开关；
//     Antigravity 关不掉：读工作目录里的文件、网页搜索不来问，写文件、读目录外、跑命令来问（12-05 实测）——界面上要明说。
// 不 import electron：主进程里用 process.execPath + ELECTRON_RUN_AS_NODE 跑 node 脚本
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AcpPreset, AcpSettings, ChatMessage, ChatSession, ChatToolCall } from '../types'
import type { RunOutcome } from './runner'

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {})
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)) || '未知错误'

/** 工作台 MCP 服务在代理那边的名字：工具名会变成 mcp__workbench__xxx（Claude）、workbench: xxx（Codex） */
export const MCP_SERVER_NAME = 'workbench'
/** Antigravity 连接上整份工具列表的字节上限：它给一个 MCP 服务只留约 50 KB 的工具定义（12-04 实测），超了从最大的开始丢；取 45 KB 留余量 */
export const ANTIGRAVITY_TOOL_BUDGET = 45_000
const PROTOCOL_VERSION = 1
const INIT_TIMEOUT_MS = 120_000
const SESSION_TIMEOUT_MS = 120_000
/** 发了取消之后等它停下的时间，超了就结束进程 */
const CANCEL_GRACE_MS = 8_000
/** 一轮里多久没有任何动静算卡住（代理自己也会重试上游，给宽一点） */
const STALL_MS = 10 * 60_000
const MAX_TOOL_RESULT_CHARS = 20 * 1024
const MAX_STDERR_LINES = 30

export const ACP_PRESETS: Record<AcpPreset, { label: string; note: string }> = {
  claude: { label: 'Claude Code', note: '自带的读写文件、跑命令全部关掉，只用工作台的工具' },
  codex: { label: 'Codex', note: '固定只读模式，关掉跑命令和改文件的工具，只用工作台的工具' },
  antigravity: {
    label: 'Antigravity',
    note: '注意：它自带的工具关不掉；读它工作目录里的文件、网页搜索不会来问，写文件、读工作目录外的文件、跑命令会来问（工作台一律拒绝）'
  }
}

// ---------- 启动方式 ----------

export interface AcpLaunchInput {
  settings: AcpSettings
  /** 可选：第三方模型的接口地址和密钥（Claude 是 Anthropic 格式，Codex 是 OpenAI Responses 格式） */
  baseUrl?: string
  apiKey?: string
  /** 绑定的模型名；'default' 或空表示用代理自己的默认 */
  model?: string
  /** 数据目录（放代理的工作目录、Codex 的配置目录） */
  dataDir: string
  agentId: string
  /** 测试用：替换 process.env / 平台探测 */
  env?: NodeJS.ProcessEnv
}

export interface AcpLaunch {
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  /** session/new、session/load 带的 _meta（Claude 的锁死选项） */
  sessionMeta?: Obj
  /** .cmd / .bat 要经 shell 启动 */
  shell: boolean
  /** 连工作台 MCP 时额外带的请求头（Antigravity：工具列表字节上限，见 mcpServer.ts fitToolList） */
  mcpHeaders?: { name: string; value: string }[]
  /** 启动时就写进环境变量 / 配置的模型（代理清单外的名字）；没有表示模型靠会话里切（applyModel） */
  launchModel?: string
}

const isDefaultModel = (m: string | undefined): boolean => !m || !m.trim() || m.trim().toLowerCase() === 'default' || m.trim() === '默认'

/** Claude Code 自己清单里的别名（opus、sonnet…）：会话里用 set_config_option 切，不写进环境变量（写了会把用户在 CC Switch 里配的映射盖掉） */
const CLAUDE_ALIAS_RE = /^(opus|sonnet|haiku|fable|opusplan|best)(\[1m\])?$/i

/** Codex 清单里带推理强度的写法 gpt-x[low]：不能原样写进 config.toml，会话里用 set_model 切 */
const CODEX_EFFORT_RE = /\[[^\]]+\]$/

/** 是 .js / .mjs / .cjs 脚本就用当前的 node（Electron 里用 ELECTRON_RUN_AS_NODE）跑；.cmd 经 shell；其余直接跑 */
function commandOf(cmd: string): { command: string; args: string[]; shell: boolean; node: boolean } {
  if (/\.(c|m)?js$/i.test(cmd)) return { command: process.execPath, args: [cmd], shell: false, node: true }
  if (/\.(cmd|bat)$/i.test(cmd)) return { command: cmd, args: [], shell: true, node: false }
  return { command: cmd, args: [], shell: false, node: false }
}

function firstExisting(paths: (string | undefined)[]): string | undefined {
  for (const p of paths) if (p && fs.existsSync(p)) return p
  return undefined
}

/** 全局 npm 装的包里的入口脚本 */
function npmGlobalScript(env: NodeJS.ProcessEnv, pkg: string, rel: string): string | undefined {
  const roots = [env.APPDATA && path.join(env.APPDATA, 'npm', 'node_modules'), env.npm_config_prefix && path.join(env.npm_config_prefix, 'lib', 'node_modules'), '/usr/local/lib/node_modules', '/usr/lib/node_modules']
  return firstExisting(roots.map((r) => (r ? path.join(r, pkg, rel) : undefined)))
}

let desktopCodexCache: { v: string | undefined } | undefined

/** 桌面版 Codex 自带的 codex.exe：npm 包带的 Codex 在有的电脑上建不了状态库（T-37），桌面版的能用。
 *  WindowsApps 目录普通用户列不了，列不了就问系统这个应用装在哪（Get-AppxPackage），结果记住 */
export function findDesktopCodex(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform !== 'win32') return undefined
  if (desktopCodexCache) return desktopCodexCache.v
  const root = path.join(env.ProgramFiles ?? 'C:\\Program Files', 'WindowsApps')
  let found: string | undefined
  try {
    const dirs = fs
      .readdirSync(root)
      .filter((d) => /^OpenAI\.Codex_[\d.]+_x64__/i.test(d))
      .sort()
      .reverse()
    found = firstExisting(dirs.map((d) => path.join(root, d, 'app', 'resources', 'codex.exe')))
  } catch {
    try {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation'], {
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true
      })
      const loc = String(r.stdout ?? '').trim()
      if (loc) found = firstExisting([path.join(loc, 'app', 'resources', 'codex.exe')])
    } catch {
      // 问不到就算了：codex-acp 用它自己带的
    }
  }
  desktopCodexCache = { v: found }
  return found
}

/** 本机装了哪几家：设置页「检测」用 */
export function detectAgents(env: NodeJS.ProcessEnv = process.env): Record<AcpPreset, string | undefined> {
  return {
    claude: npmGlobalScript(env, '@agentclientprotocol/claude-agent-acp', 'dist/index.js'),
    codex: npmGlobalScript(env, '@agentclientprotocol/codex-acp', 'dist/index.js'),
    antigravity: firstExisting([env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'), env.HOME && path.join(env.HOME, '.local', 'bin', 'agy')])
  }
}

const INSTALL_HINT: Record<AcpPreset, string> = {
  claude: '没找到 Claude Code 的 ACP 接头。先装：npm install -g @agentclientprotocol/claude-agent-acp（需要本机装了 Claude Code），或者在提供方里填它的路径',
  codex: '没找到 Codex 的 ACP 接头。先装：npm install -g @agentclientprotocol/codex-acp --omit=optional（用桌面版 Codex 自带的程序），或者在提供方里填它的路径',
  antigravity: '没找到 Antigravity 命令行 agy。先装 Antigravity CLI（1.5 以上带 agy acp），或者在提供方里填 agy 的路径'
}

/** Codex 锁死：只读模式 + 关掉跑命令、看图、浏览器、电脑操作、应用、子代理等（T-37 用假模型核过：剩下的没有跑命令和改文件的工具） */
export const CODEX_LOCKED_CONFIG = {
  features: {
    shell_tool: false,
    unified_exec: false,
    view_image: false,
    browser_use: false,
    browser_use_external: false,
    computer_use: false,
    apps: false,
    multi_agent: false,
    goals: false,
    skill_search: false,
    tool_suggest: false,
    sleep_tool: false
  },
  web_search: 'disabled'
}

const tomlStr = (s: string): string => JSON.stringify(s)

/**
 * 用户自己的 Codex 配置里「用哪个模型供应商」那部分：顶层的 model / model_provider，加上那一个 [model_providers.X] 段原样照抄。
 * 很多人用本地服务（CC Switch、Cockpit 之类）给 Codex 换供应商，配置就在这里；别的（MCP、插件、通知钩子、电脑操作）不带
 */
export function userCodexProvider(toml: string): { model?: string; lines: string[] } {
  const lines = toml.split(/\r?\n/)
  const firstHeader = lines.findIndex((l) => /^\s*\[/.test(l))
  const top = firstHeader < 0 ? lines : lines.slice(0, firstHeader)
  const val = (key: string): string | undefined => {
    const l = top.find((x) => new RegExp(`^\\s*${key}\\s*=`).test(x))
    const m = l && /=\s*"((?:[^"\\]|\\.)*)"|=\s*'([^']*)'/.exec(l)
    return m ? (m[1] ?? m[2]) : undefined
  }
  const provider = val('model_provider')
  const out: string[] = []
  if (provider && /^[\w-]+$/.test(provider)) {
    const start = lines.findIndex((l) => l.trim() === `[model_providers.${provider}]`)
    if (start >= 0) {
      out.push(`model_provider = ${tomlStr(provider)}`, '', lines[start])
      for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) out.push(lines[i])
    }
  }
  return { model: val('model'), lines: out }
}

export function resolveLaunch(input: AcpLaunchInput): AcpLaunch {
  const env = input.env ?? process.env
  const { preset } = input.settings
  const cwd = path.join(input.dataDir, 'acp', 'work', input.agentId)
  fs.mkdirSync(cwd, { recursive: true })
  const custom = input.settings.command?.trim()
  const model = isDefaultModel(input.model) ? undefined : input.model!.trim()

  if (preset === 'claude') {
    const script = custom || detectAgents(env).claude
    if (!script) throw new Error(INSTALL_HINT.claude)
    const c = commandOf(script)
    const out: Record<string, string> = { DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
    if (input.baseUrl) out.ANTHROPIC_BASE_URL = input.baseUrl
    if (input.apiKey) out.ANTHROPIC_AUTH_TOKEN = input.apiKey
    const envModel = model && !CLAUDE_ALIAS_RE.test(model) ? model : undefined
    if (envModel) for (const k of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) out[k] = envModel
    if (c.node) out.ELECTRON_RUN_AS_NODE = '1'
    return {
      command: c.command,
      args: c.args,
      env: out,
      cwd,
      shell: c.shell,
      ...(envModel ? { launchModel: envModel } : {}),
      sessionMeta: {
        claudeCode: {
          options: {
            // 自带工具全关，只剩 MCP 的工作台工具（T-37：实际请求里只有工作台的 68 个）
            tools: [],
            // 填了地址就不读用户设置；没填就读用户级设置（登录、CC Switch 切换的供应商都在那里），
            // 用户配的 MCP、hooks、插件、技能另外关掉
            settingSources: input.baseUrl ? [] : ['user'],
            strictMcpConfig: true,
            settings: { disableAllHooks: true },
            skills: [],
            plugins: [],
            // 工作台的工具不用每次来问（第一版没有批准入口）；漏网的许可请求还有下面的自动放行
            allowedTools: [`mcp__${MCP_SERVER_NAME}`]
          }
        }
      }
    }
  }

  if (preset === 'codex') {
    const script = custom || detectAgents(env).codex
    if (!script) throw new Error(INSTALL_HINT.codex)
    const c = commandOf(script)
    // 独立的配置目录：不读用户 ~/.codex 里配的 MCP、通知钩子、电脑操作等；会话也存在这里，session/load 才找得到
    const home = path.join(input.dataDir, 'acp', 'codex-home')
    fs.mkdirSync(home, { recursive: true })
    const lines: string[] = []
    const userHome = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.codex')
    let userProvider: { model?: string; lines: string[] } = { lines: [] }
    if (!input.baseUrl) {
      try {
        userProvider = userCodexProvider(fs.readFileSync(path.join(userHome, 'config.toml'), 'utf8'))
      } catch {
        // 没有配置文件：用默认的 OpenAI 登录
      }
    }
    // 清单里带推理强度的（gpt-x[low]）不写进配置：会话里用 set_model 切
    const fileModel = model && !CODEX_EFFORT_RE.test(model) ? model : undefined
    const useModel = fileModel ?? (userProvider.lines.length ? userProvider.model : undefined)
    if (useModel) lines.push(`model = ${tomlStr(useModel)}`)
    lines.push('model_reasoning_effort = "low"', 'disable_response_storage = true')
    if (input.baseUrl) {
      const base = /\/v1\/?$/.test(input.baseUrl) ? input.baseUrl.replace(/\/$/, '') : `${input.baseUrl.replace(/\/$/, '')}/v1`
      lines.push('model_provider = "workbench"', '', '[model_providers.workbench]', 'name = "workbench"', `base_url = ${tomlStr(base)}`, 'wire_api = "responses"', 'env_key = "OPENAI_API_KEY"')
    } else {
      // 没填地址：用本机 Codex 的登录（auth.json 复制进独立目录）和它选的模型供应商
      lines.push(...userProvider.lines)
      const auth = path.join(userHome, 'auth.json')
      try {
        if (fs.existsSync(auth)) fs.copyFileSync(auth, path.join(home, 'auth.json'))
      } catch {
        // 复制不了就让它自己报没登录
      }
    }
    fs.writeFileSync(path.join(home, 'config.toml'), lines.join('\n') + '\n', 'utf8')
    const out: Record<string, string> = { CODEX_HOME: home, NO_BROWSER: '1', INITIAL_AGENT_MODE: 'read-only', CODEX_CONFIG: JSON.stringify(CODEX_LOCKED_CONFIG) }
    if (input.apiKey) {
      out.OPENAI_API_KEY = input.apiKey
      out.CODEX_API_KEY = input.apiKey
    }
    const desktop = env.CODEX_PATH || findDesktopCodex(env)
    if (desktop) out.CODEX_PATH = desktop
    if (c.node) out.ELECTRON_RUN_AS_NODE = '1'
    return { command: c.command, args: c.args, env: out, cwd, shell: c.shell, ...(fileModel ? { launchModel: fileModel } : {}) }
  }

  const exe = custom || detectAgents(env).antigravity
  if (!exe) throw new Error(INSTALL_HINT.antigravity)
  const c = commandOf(exe)
  return {
    command: c.command,
    args: [...c.args, 'acp', '--disable-telemetry'],
    env: c.node ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    cwd,
    shell: c.shell,
    // agy 给一个 MCP 服务的工具定义只留约 50 KB，超了悄悄丢最大的几个（12-04 实测丢了 chat_send 等 4 个）：让工作台把这条连接上的工具列表压到上限以内
    mcpHeaders: [{ name: 'X-WB-Tool-Budget', value: String(ANTIGRAVITY_TOOL_BUDGET) }]
  }
}

// ---------- 报错分类（T-38：原文只留在本机，群里只说分类后的话） ----------

export type AcpErrorKind = 'auth' | 'quota' | 'network' | 'unknown'

export function classifyAcpError(raw: string): { kind: AcpErrorKind; text: string } {
  const s = raw || ''
  if (/quota|insufficient|额度|余额|balance|billing|rate.?limit|429/i.test(s)) return { kind: 'quota', text: '模型那边额度不足或被限流了' }
  // 5xx、网关先算连接问题（「502 … Upstream access forbidden」不是没登录）
  if (/\b50[0-9]\b|gateway|service unavailable|upstream/i.test(s)) return { kind: 'network', text: '和模型或本机代理的连接断了' }
  if (/auth|login|logged in|401|403|unauthori[sz]ed|forbidden|invalid.*(key|token)|api key|未登录|密钥/i.test(s))
    return { kind: 'auth', text: '本机代理没登录，或者密钥无效、没有权限' }
  if (/ECONN|ETIMEDOUT|ENOTFOUND|network|connection|disconnect|socket|stream (ended|disconnected)|unavailable|进程退出|exited|timeout|超时/i.test(s))
    return { kind: 'network', text: '和模型或本机代理的连接断了' }
  return { kind: 'unknown', text: '没有得到有效回复' }
}

/** Codex 把上游的 4xx/5xx 当普通回话文字发回来（stopReason 还是 end_turn）：认出来当成错误 */
const TEXT_ERROR_RE = /(unexpected status \d{3}|API Error: |Failed to authenticate|stream disconnected before completion|Upstream access forbidden)/i
/** Codex 每句前面加的「Model metadata … not found」那行警告，不是回话 */
const CODEX_WARNING_RE = /^Warning: Model metadata for `[^`]*` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.\s*/

// ---------- JSON-RPC 连接 ----------

export interface AcpUpdateHandler {
  /** sessionId：这条更新属于哪个会话（一个进程里可能开着几条线的会话） */
  (update: Obj, sessionId: string): void
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

export interface PermissionDecision {
  allow: boolean
  title: string
}

// ---------- 模型（代理自己报的清单，会话里切） ----------

/** 一个会话里代理报的模型。三家写法不一样（12-05 实测）：
 *  Claude 只有 configOptions 里 category 为 model 的那项（default / opus / sonnet…，用 set_config_option 切）；
 *  Codex 只有 models.availableModels（gpt-x[low] 这种带推理强度的，用 set_model 切）；
 *  Antigravity 两种都有（configOptions 里不带强度，availableModels 里带） */
export interface AcpModelInfo {
  configId?: string
  configValues: string[]
  configCurrent?: string
  /** 会话刚开时的值：绑定改回 default 时切回去 */
  configInitial?: string
  modelIds: string[]
  modelCurrent?: string
  modelInitial?: string
}

/** select 选项可能分组（{ group, options: [...] }）：摊平成值的列表 */
function flatOptionValues(raw: unknown): string[] {
  const out: string[] = []
  for (const x of Array.isArray(raw) ? raw : []) {
    const o = obj(x)
    if (Array.isArray(o.options)) out.push(...flatOptionValues(o.options))
    else if (str(o.value)) out.push(str(o.value))
  }
  return out
}

/** 从 session/new、session/load 的结果（或 config_option_update）里读模型信息 */
export function modelInfoOf(result: Obj): AcpModelInfo {
  const cfg = (Array.isArray(result.configOptions) ? result.configOptions : []).map(obj).find((c) => c.category === 'model' || c.id === 'model')
  const models = obj(result.models)
  const modelIds = (Array.isArray(models.availableModels) ? models.availableModels : []).map((m) => str(obj(m).modelId)).filter(Boolean)
  return {
    ...(cfg ? { configId: str(cfg.id), configCurrent: str(cfg.currentValue) || undefined } : {}),
    configValues: cfg ? flatOptionValues(cfg.options) : [],
    modelIds,
    ...(str(models.currentModelId) ? { modelCurrent: str(models.currentModelId) } : {})
  }
}

/** 给界面的模型清单：先 configOptions 的（短名），再 availableModels 的；default 不列（界面自己有「默认」） */
export function modelNamesOf(info: AcpModelInfo): string[] {
  return [...new Set([...info.configValues, ...info.modelIds])].filter((m) => !isDefaultModel(m))
}

/** 一个 ACP 代理进程：每个 AI 一个，保活复用；进程退出后下一次用时重开 */
export class AcpConnection {
  private child: ChildProcessWithoutNullStreams | undefined
  private buf = ''
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly stderr: string[] = []
  private exited = false
  private exitInfo = ''
  /** 当前在跑的一轮收 session/update；没有在跑时（session/load 回放历史）不收 */
  onUpdate: AcpUpdateHandler | undefined
  /** 许可请求怎么答；不设时一律拒绝 */
  onPermission: ((toolCall: Obj) => PermissionDecision) | undefined
  agentInfo: Obj = {}
  capabilities: Obj = {}
  authMethods: string[] = []
  /** 进程启动的时间：它开的 MCP 会话都在这之后 */
  readonly startedAt = Date.now()
  /** 这个进程里已经建过或续上的会话：同一进程里接着用，不再 session/load（load 会重放历史、重连 MCP） */
  readonly openSessions = new Set<string>()
  /** 每个会话里代理报的模型（session/new、session/load 的结果，之后 config_option_update 更新） */
  readonly sessionModels = new Map<string, AcpModelInfo>()
  /** 进程退出（被结束或自己崩了）时调一次 */
  onExited: (() => void) | undefined

  constructor(private readonly launch: AcpLaunch) {}

  get alive(): boolean {
    return !!this.child && !this.exited
  }

  lastStderr(): string {
    return this.stderr.slice(-8).join('\n')
  }

  async start(): Promise<void> {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v
    // 主进程自己的 ELECTRON_RUN_AS_NODE 不能漏给 Electron 以外的程序；需要时 launch 里会再给
    delete env.ELECTRON_RUN_AS_NODE
    Object.assign(env, this.launch.env)
    const child = spawn(this.launch.command, this.launch.args, { cwd: this.launch.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: this.launch.shell })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      this.buf += d
      let i
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim()
        this.buf = this.buf.slice(i + 1)
        if (line) this.onLine(line)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => {
      for (const l of d.split('\n')) if (l.trim()) this.stderr.push(l.slice(0, 400))
      if (this.stderr.length > MAX_STDERR_LINES) this.stderr.splice(0, this.stderr.length - MAX_STDERR_LINES)
    })
    child.on('error', (e) => this.onExit(`启动失败：${errorText(e)}`))
    child.on('exit', (code, sig) => this.onExit(`本机代理进程退出了（${sig ? `信号 ${sig}` : `退出码 ${code}`}）`))
    child.stdin.on('error', () => {
      /* 进程已退出时写入会报 EPIPE，由 exit 处理 */
    })
    const init = obj(
      await this.request(
        'initialize',
        { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'workspace-bridge', version: '0.5' } },
        INIT_TIMEOUT_MS
      )
    )
    this.agentInfo = obj(init.agentInfo)
    this.capabilities = obj(init.agentCapabilities)
    this.authMethods = (Array.isArray(init.authMethods) ? init.authMethods : []).map((a) => str(obj(a).id)).filter(Boolean)
  }

  private onExit(info: string): void {
    if (this.exited) return
    this.exited = true
    this.exitInfo = info
    const tail = this.lastStderr()
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(tail ? `${info}\n${tail}` : info))
    }
    this.pending.clear()
    try {
      this.onExited?.()
    } catch {
      // 回调出错不影响这里
    }
  }

  private send(msg: Obj): void {
    if (!this.child || this.exited) throw new Error(this.exitInfo || '本机代理没有在运行')
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  request(method: string, params: Obj, timeoutMs?: number): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const p: Pending = { resolve, reject }
      if (timeoutMs) p.timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} 在 ${Math.round(timeoutMs / 1000)} 秒内没有回应`))
      }, timeoutMs)
      this.pending.set(id, p)
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (e) {
        clearTimeout(p.timer)
        this.pending.delete(id)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  notify(method: string, params: Obj): void {
    try {
      this.send({ jsonrpc: '2.0', method, params })
    } catch {
      // 进程没了：取消本来就没意义
    }
  }

  private onLine(line: string): void {
    let m: Obj
    try {
      m = obj(JSON.parse(line))
    } catch {
      return
    }
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && typeof m.id === 'number' && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!
      this.pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.error !== undefined) {
        const e = obj(m.error)
        p.reject(Object.assign(new Error(`${str(e.message) || '代理报错'}${e.code !== undefined ? `（${String(e.code)}）` : ''}`), { code: e.code, data: e.data }))
      } else p.resolve(m.result)
      return
    }
    if (m.method === 'session/update') {
      const params = obj(m.params)
      const u = obj(params.update)
      if (u.sessionUpdate === 'config_option_update') this.refreshModels(str(params.sessionId), u)
      this.onUpdate?.(u, str(params.sessionId))
      return
    }
    if (typeof m.method === 'string' && m.id !== undefined) this.onAgentRequest(m)
  }

  private onAgentRequest(m: Obj): void {
    const id = m.id
    if (m.method === 'session/request_permission') {
      const params = obj(m.params)
      const options = (Array.isArray(params.options) ? params.options : []).map(obj)
      const decision = this.onPermission?.(obj(params.toolCall)) ?? { allow: false, title: '' }
      const pick = decision.allow
        ? (options.find((o) => o.kind === 'allow_once') ?? options.find((o) => String(o.kind).startsWith('allow')))
        : (options.find((o) => o.kind === 'reject_once') ?? options.find((o) => String(o.kind).startsWith('reject')))
      const outcome = pick ? { outcome: 'selected', optionId: str(pick.optionId) } : { outcome: 'cancelled' }
      try {
        this.send({ jsonrpc: '2.0', id, result: { outcome } })
      } catch {
        /* 进程没了 */
      }
      return
    }
    // 没声明 fs / terminal 能力：一律不给
    try {
      this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: `client does not provide ${str(m.method)}` } })
    } catch {
      /* 进程没了 */
    }
  }

  /** 记下 session/new、session/load 结果里的模型；第一次见到的当作「会话刚开时的值」 */
  recordModels(sessionId: string, result: Obj): void {
    const info = modelInfoOf(result)
    const prev = this.sessionModels.get(sessionId)
    if (prev && !info.configValues.length && !info.modelIds.length) return
    info.configInitial = prev?.configInitial ?? info.configCurrent
    info.modelInitial = prev?.modelInitial ?? info.modelCurrent
    this.sessionModels.set(sessionId, info)
  }

  /** 代理推来的 config_option_update：只更新 configOptions 那一半 */
  private refreshModels(sessionId: string, update: Obj): void {
    if (!sessionId) return
    const part = modelInfoOf(update)
    if (!part.configValues.length) return
    const prev = this.sessionModels.get(sessionId) ?? { configValues: [], modelIds: [] }
    this.sessionModels.set(sessionId, { ...prev, configId: part.configId, configValues: part.configValues, configCurrent: part.configCurrent, configInitial: prev.configInitial ?? part.configCurrent })
  }

  /** 认证：session/new 报要认证时，用代理声明的「密钥 / 环境变量」那种方式试一次 */
  async authenticateIfPossible(): Promise<boolean> {
    const m = this.authMethods.find((a) => /api|key|env|gateway/i.test(a))
    if (!m) return false
    await this.request('authenticate', { methodId: m }, SESSION_TIMEOUT_MS)
    return true
  }

  /** 结束进程（连同它拉起的子进程）；等它真的退出（最多几秒）再返回 */
  kill(): Promise<void> {
    const child = this.child
    if (!child || this.exited) return Promise.resolve()
    const gone = new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        // 等不到退出事件也当它结束了：会话照样要关
        this.onExit('本机代理进程被结束了')
        resolve()
      }, 5000)
      child.once('exit', () => {
        clearTimeout(t)
        resolve()
      })
    })
    try {
      if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
      else child.kill()
    } catch {
      // 已经没了
    }
    return gone
  }
}

// ---------- 一轮对话 ----------

export interface AcpRunDeps {
  /** 拿到（必要时新开）这个 AI 的代理进程 */
  connection: () => Promise<AcpConnection>
  /** 上次存下的代理会话 id；没有就新建 */
  sessionId?: string
  saveSessionId: (id: string | undefined) => void
  mcpUrl: string
  mcpToken: string
  /** 连 MCP 时额外带的请求头（AcpLaunch.mcpHeaders） */
  mcpHeaders?: { name: string; value: string }[]
  sessionMeta?: Obj
  /** 新会话第一句话前面加的说明 */
  preamble: string
  /** 绑定的模型：代理清单里有的就在会话里切过去（applyModel）；'default' 或空 = 代理自己的默认 */
  model?: string
  /** 启动时已经写进环境变量 / 配置的模型（AcpLaunch.launchModel）：清单里没有也不用提醒 */
  launchModel?: string
  shouldStop: () => string | undefined
  onProgress: () => void
  onStep: () => void
}

function newAssistant(): ChatMessage {
  return { id: crypto.randomUUID(), role: 'assistant', content: '', ts: Date.now() }
}

function clip(s: string): string {
  return s.length > MAX_TOOL_RESULT_CHARS ? `${s.slice(0, MAX_TOOL_RESULT_CHARS)}\n\n[结果太长，后面还有 ${s.length - MAX_TOOL_RESULT_CHARS} 字]` : s
}

/** 工具调用的结果（content 数组 / rawOutput）转成文字 */
function toolResultText(u: Obj): string {
  const parts: string[] = []
  for (const raw of Array.isArray(u.content) ? u.content : []) {
    const c = obj(raw)
    const inner = obj(c.content)
    if (str(inner.text)) parts.push(str(inner.text))
    else if (c.type === 'diff') parts.push(`[改动 ${str(c.path)}]`)
    else if (c.type === 'terminal') parts.push('[终端输出]')
  }
  if (!parts.length && u.rawOutput !== undefined) {
    const ro = obj(u.rawOutput)
    const content = obj(ro.result).content ?? ro.content
    if (Array.isArray(content)) for (const x of content) if (str(obj(x).text)) parts.push(str(obj(x).text))
    if (!parts.length) parts.push(typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput))
  }
  return clip(parts.join('\n\n'))
}

/** 是不是工作台自己的 MCP 工具（三家的写法不一样，T-37 记录）：
 *  Claude 标题是 mcp__workbench__x；Codex 是「workbench: x」或 rawInput 里的 ServerName；
 *  Antigravity 有单独的 name 字段 mcp_workbench_x（它的标题是「Run …」，自带的跑命令也是这样开头，所以只认 name，不认标题） */
export function isWorkbenchTool(toolCall: Obj): boolean {
  const title = str(toolCall.title)
  const raw = obj(toolCall.rawInput)
  const meta = obj(obj(toolCall._meta).claudeCode)
  const re = new RegExp(`^mcp__${MCP_SERVER_NAME}__`)
  return (
    re.test(title) ||
    re.test(str(meta.toolName)) ||
    new RegExp(`^mcp_${MCP_SERVER_NAME}_\\w+$`).test(str(toolCall.name)) ||
    title.startsWith(`${MCP_SERVER_NAME}: `) ||
    str(raw.ServerName) === MCP_SERVER_NAME ||
    str(raw.server) === MCP_SERVER_NAME
  )
}

/** 工具卡片上显示的名字：工作台的工具去掉前缀，和内置 AI 的卡片一样 */
function toolName(u: Obj): string {
  const title = str(u.title)
  const raw = obj(u.rawInput)
  const m =
    new RegExp(`^mcp__${MCP_SERVER_NAME}__(.+)$`).exec(title) ??
    new RegExp(`^${MCP_SERVER_NAME}: (.+)$`).exec(title) ??
    new RegExp(`^mcp_${MCP_SERVER_NAME}_(\\w+)$`).exec(str(u.name))
  if (m) return m[1]
  if (str(raw.ServerName) === MCP_SERVER_NAME && str(raw.ToolName)) return str(raw.ToolName)
  if (str(raw.server) === MCP_SERVER_NAME && str(raw.tool)) return str(raw.tool)
  return title ? `自带：${title.slice(0, 80)}` : '自带工具'
}

function toolArgs(u: Obj): Record<string, unknown> {
  const raw = u.rawInput
  if (raw === undefined) return {}
  const o = obj(raw)
  if (o.Arguments && typeof o.Arguments === 'object') return obj(o.Arguments)
  if (o.arguments && typeof o.arguments === 'object' && (o.server || o.tool)) return obj(o.arguments)
  return typeof raw === 'object' && raw ? o : { input: raw }
}

/** 给代理的 MCP 服务列表：只有工作台这一个，带这个身份的 token 和额外请求头。
 *  X-WB-Acp：告诉工作台这是本机代理的连接——它每条任务线一个会话、一条连接，这几条之间不算「同一身份另一条连接」 */
function mcpServersOf(deps: AcpRunDeps): Obj[] {
  return [{ type: 'http', name: MCP_SERVER_NAME, url: deps.mcpUrl, headers: [{ name: 'Authorization', value: `Bearer ${deps.mcpToken}` }, { name: 'X-WB-Acp', value: '1' }, ...(deps.mcpHeaders ?? [])] }]
}

/** session/new；要认证时认证一次再试。结果里的模型记到连接上 */
async function newSession(conn: AcpConnection, deps: AcpRunDeps, cwd: string): Promise<string> {
  const params = { cwd, mcpServers: mcpServersOf(deps), ...(deps.sessionMeta ? { _meta: deps.sessionMeta } : {}) }
  const open = async () => {
    const r = obj(await conn.request('session/new', params, SESSION_TIMEOUT_MS))
    const id = str(r.sessionId)
    if (id) conn.recordModels(id, r)
    return id
  }
  try {
    return await open()
  } catch (e) {
    if (!/auth/i.test(errorText(e)) || !(await conn.authenticateIfPossible().catch(() => false))) throw e
    return await open()
  }
}

/** 续上原会话：代理支持 session/load 才试；接不上返回 false（调用方改开新会话并说明） */
async function loadSession(conn: AcpConnection, deps: AcpRunDeps, cwd: string, sessionId: string): Promise<boolean> {
  if (conn.capabilities.loadSession !== true) return false
  const params = { sessionId, cwd, mcpServers: mcpServersOf(deps), ...(deps.sessionMeta ? { _meta: deps.sessionMeta } : {}) }
  try {
    conn.recordModels(sessionId, obj(await conn.request('session/load', params, SESSION_TIMEOUT_MS)))
    return true
  } catch {
    return false
  }
}

/**
 * 把会话切到绑定的模型：代理清单里有的才切（configOptions 用 set_config_option，availableModels 用 set_model）；
 * 改回 default 时切回会话刚开时的值。已经是这个模型就不发。返回要告诉用户的一句话（没切成），没有就是 undefined。
 */
export async function applyModel(conn: AcpConnection, sessionId: string, model: string | undefined, launchModel?: string): Promise<string | undefined> {
  const info = conn.sessionModels.get(sessionId)
  if (!info) return undefined
  const want = model?.trim() ?? ''
  let target: { kind: 'config' | 'model'; value: string } | undefined
  if (isDefaultModel(want)) {
    if (info.configId && info.configValues.includes('default')) target = { kind: 'config', value: 'default' }
    else if (info.modelInitial && info.modelIds.length) target = { kind: 'model', value: info.modelInitial }
    else if (info.configId && info.configInitial) target = { kind: 'config', value: info.configInitial }
  } else if (info.configId && info.configValues.includes(want)) target = { kind: 'config', value: want }
  else if (info.modelIds.includes(want)) target = { kind: 'model', value: want }
  if (!target) {
    if (isDefaultModel(want) || launchModel || (!info.configValues.length && !info.modelIds.length)) return undefined
    return `代理的模型清单里没有「${want}」，这次用的是它自己的默认模型。`
  }
  if (target.kind === 'config' ? info.configCurrent === target.value : info.modelCurrent === target.value) return undefined
  try {
    if (target.kind === 'config') {
      const r = obj(await conn.request('session/set_config_option', { sessionId, configId: info.configId, value: target.value }, SESSION_TIMEOUT_MS))
      const after = modelInfoOf(r)
      info.configCurrent = after.configValues.length ? after.configCurrent : target.value
      // 两种写法会互相带着变（Antigravity）：另一半不知道现在是什么，下次重新比
      info.modelCurrent = undefined
    } else {
      await conn.request('session/set_model', { sessionId, modelId: target.value }, SESSION_TIMEOUT_MS)
      info.modelCurrent = target.value
      info.configCurrent = undefined
    }
    return undefined
  } catch (e) {
    return `没能切到模型「${target.value}」（${errorText(e).slice(0, 120)}），这次用的是会话原来的模型。`
  }
}

/** 拉起代理、开一个不连 MCP 的会话看它报哪些模型，然后结束进程。只开会话不发话（不花额度） */
export async function listAcpModels(launch: AcpLaunch): Promise<string[]> {
  const conn = new AcpConnection(launch)
  try {
    await conn.start()
    const params = { cwd: launch.cwd, mcpServers: [], ...(launch.sessionMeta ? { _meta: launch.sessionMeta } : {}) }
    let r: Obj
    try {
      r = obj(await conn.request('session/new', params, SESSION_TIMEOUT_MS))
    } catch (e) {
      if (/auth/i.test(errorText(e)) && (await conn.authenticateIfPossible().catch(() => false))) r = obj(await conn.request('session/new', params, SESSION_TIMEOUT_MS))
      else {
        // Codex 的原因在 data.details 里（比如「Codex did not return any models」）
        const details = str(obj(obj(e).data).details)
        throw new Error(details ? `${errorText(e)}：${details}` : errorText(e))
      }
    }
    return modelNamesOf(modelInfoOf(r))
  } finally {
    await conn.kill()
  }
}

/**
 * 跑一轮：最后一条用户消息已经在 session.messages 里。和 runChat 同一个约定：
 * 直接改 session（追加回复），不改 status，不抛错。
 */
export async function runAcp(session: ChatSession, deps: AcpRunDeps, cwd: string, signal: AbortSignal): Promise<RunOutcome> {
  const lastUser = [...session.messages].reverse().find((m) => m.role === 'user')
  const msg = newAssistant()
  session.messages.push(msg)
  deps.onProgress()
  let conn: AcpConnection | undefined
  let sessionId: string | undefined
  let stall: ReturnType<typeof setTimeout> | undefined
  const notes: string[] = []

  const finishCalls = (status: 'error', result: string) => {
    for (const c of msg.toolCalls ?? []) {
      if (c.status !== 'running') continue
      c.status = status
      c.result ??= result
    }
  }

  try {
    const reason = deps.shouldStop()
    if (reason) {
      msg.error = reason
      return { kind: 'stopped' }
    }
    conn = await deps.connection()

    // 会话：同一进程里已经开着的直接用；新进程里有存下的就续，续不上开新的并说一声（不悄悄重发上一次的话）
    let fresh = false
    if (deps.sessionId && conn.openSessions.has(deps.sessionId)) sessionId = deps.sessionId
    else if (deps.sessionId && (await loadSession(conn, deps, cwd, deps.sessionId))) sessionId = deps.sessionId
    else {
      if (deps.sessionId) notes.push('原来的会话没能接上，这次开了一个新会话（之前聊过的它不记得了）。')
      sessionId = await newSession(conn, deps, cwd)
      if (!sessionId) throw new Error('本机代理没有给出会话 id')
      fresh = true
    }
    conn.openSessions.add(sessionId)
    deps.saveSessionId(sessionId)
    if (signal.aborted) throw new Error('aborted')
    const modelNote = await applyModel(conn, sessionId, deps.model, deps.launchModel)
    if (modelNote) notes.push(modelNote)
    if (signal.aborted) throw new Error('aborted')

    const text = lastUser?.content ?? ''
    const prompt = fresh && deps.preamble ? `${deps.preamble}\n\n---\n\n${text}` : text
    const toolsById = new Map<string, ChatToolCall>()
    const c = conn

    c.onPermission = (tc) => {
      const allow = isWorkbenchTool(tc)
      if (!allow) {
        // 拒绝的也在对话里记一行，用户看得到它想干什么
        const id = str(tc.toolCallId) || crypto.randomUUID()
        const existing = toolsById.get(id)
        const card: ChatToolCall = existing ?? { id, name: toolName(tc), args: toolArgs(tc), status: 'error' }
        card.status = 'error'
        card.result = '工作台拒绝了：本机代理自带的读写文件、跑命令不放行，改文件、跑命令请用工作台的工具'
        if (!existing) {
          ;(msg.toolCalls ??= []).push(card)
          toolsById.set(id, card)
        }
        deps.onProgress()
      }
      return { allow, title: str(tc.title) }
    }

    const touch = () => {
      clearTimeout(stall)
      stall = setTimeout(() => {
        notes.push(`本机代理超过 ${STALL_MS / 60_000} 分钟没有任何动静，已取消这一轮。`)
        c.notify('session/cancel', { sessionId })
      }, STALL_MS)
    }
    touch()

    c.onUpdate = (u, sid) => {
      // 别的会话的（同一进程里别的线）不算这一轮的
      if (sid && sid !== sessionId) return
      touch()
      const kind = str(u.sessionUpdate)
      if (kind === 'agent_message_chunk') {
        const t = str(obj(u.content).text)
        if (t) {
          msg.content += t
          deps.onProgress()
        }
      } else if (kind === 'agent_thought_chunk') {
        const t = str(obj(u.content).text)
        if (t) {
          msg.reasoning = (msg.reasoning ?? '') + t
          deps.onProgress()
        }
      } else if (kind === 'tool_call') {
        const id = str(u.toolCallId) || crypto.randomUUID()
        let card = toolsById.get(id)
        if (!card) {
          card = { id, name: toolName(u), args: toolArgs(u), status: 'running' }
          toolsById.set(id, card)
          ;(msg.toolCalls ??= []).push(card)
        }
        deps.onProgress()
      } else if (kind === 'tool_call_update') {
        const id = str(u.toolCallId)
        let card = toolsById.get(id)
        if (!card) {
          card = { id: id || crypto.randomUUID(), name: toolName(u), args: toolArgs(u), status: 'running' }
          toolsById.set(card.id, card)
          ;(msg.toolCalls ??= []).push(card)
        }
        if (u.title !== undefined && card.name.startsWith('自带')) card.name = toolName(u)
        if (u.rawInput !== undefined) card.args = toolArgs(u)
        const status = str(u.status)
        if (status === 'completed' || status === 'failed') {
          // 已经被工作台拒绝的卡片保留拒绝说明
          if (!(card.status === 'error' && card.result?.startsWith('工作台拒绝了'))) {
            card.status = status === 'completed' ? 'ok' : 'error'
            const r = toolResultText(u)
            if (r) card.result = r
            else card.result ??= status === 'completed' ? '完成' : '失败'
          }
          deps.onStep()
        }
        deps.onProgress()
      }
    }

    const onAbort = () => c.notify('session/cancel', { sessionId })
    signal.addEventListener('abort', onAbort, { once: true })
    let stopReason = ''
    try {
      const p = c.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] })
      // 用户按停：发取消，等它停下；太久不停就结束进程
      const result = await new Promise<unknown>((resolve, reject) => {
        let grace: ReturnType<typeof setTimeout> | undefined
        const kill = () => {
          grace = setTimeout(() => {
            void c.kill()
            reject(new Error('aborted'))
          }, CANCEL_GRACE_MS)
        }
        if (signal.aborted) kill()
        else signal.addEventListener('abort', kill, { once: true })
        p.then(
          (v) => {
            clearTimeout(grace)
            resolve(v)
          },
          (e) => {
            clearTimeout(grace)
            reject(e)
          }
        )
      })
      stopReason = str(obj(result).stopReason)
    } finally {
      signal.removeEventListener('abort', onAbort)
      clearTimeout(stall)
      c.onUpdate = undefined
      c.onPermission = undefined
    }

    msg.content = msg.content.replace(CODEX_WARNING_RE, '')
    if (signal.aborted || stopReason === 'cancelled') {
      finishCalls('error', '停下了，没有执行完')
      msg.error = [deps.shouldStop() ?? (signal.aborted ? '已停止' : '本机代理取消了这一轮'), ...notes].join('\n')
      return { kind: 'stopped' }
    }
    // Codex 把上游的报错当回话发回来：认出来按错误处理（原文留在这条消息里，只在本机看得到）
    if (!msg.toolCalls?.length && TEXT_ERROR_RE.test(msg.content)) {
      const raw = msg.content.trim()
      msg.content = ''
      const { text: kindText } = classifyAcpError(raw)
      msg.error = [`${kindText}。`, `本机代理的原话：${raw.slice(0, 600)}`, ...notes].join('\n')
      return { kind: 'error', message: kindText }
    }
    if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') notes.push(stopReason === 'max_tokens' ? '回复太长，被截断了。' : '这一轮调用工具的次数到了上限，先停下了。回复「继续」可以接着做。')
    if (stopReason === 'refusal') notes.push('模型拒绝回答这一轮。')
    finishCalls('error', '没有结果')
    if (notes.length) msg.error = notes.join('\n')
    deps.onStep()
    return { kind: 'done' }
  } catch (e) {
    clearTimeout(stall)
    finishCalls('error', '没有执行完')
    if (signal.aborted) {
      msg.error = [deps.shouldStop() ?? '已停止', ...notes].join('\n')
      return { kind: 'stopped' }
    }
    const raw = errorText(e)
    const { text } = classifyAcpError(raw)
    // 出错后不记会话 id 的话下次就开新会话；会话本身没问题时保留，下次续上
    if (!sessionId) deps.saveSessionId(deps.sessionId)
    msg.error = [`${text}。`, `本机代理的原话：${raw.slice(0, 600)}`, ...notes].join('\n')
    return { kind: 'error', message: text }
  } finally {
    if (conn) {
      conn.onUpdate = undefined
      conn.onPermission = undefined
    }
  }
}

// ---------- 进程池 ----------

/** 每个 AI 一个代理进程；空闲一段时间后结束，配置变了换新的。进程退出时回调 onClosed（关掉它开的 MCP 会话） */
export class AcpPool {
  private readonly conns = new Map<string, { conn: AcpConnection; key: string; idle?: ReturnType<typeof setTimeout> }>()

  constructor(
    private readonly idleMs = 15 * 60_000,
    private readonly onClosed?: (agentId: string, since: number) => void
  ) {}

  async get(agentId: string, key: string, launch: () => AcpLaunch): Promise<AcpConnection> {
    const hit = this.conns.get(agentId)
    if (hit) clearTimeout(hit.idle)
    if (hit && hit.key === key && hit.conn.alive) return hit.conn
    if (hit) void hit.conn.kill()
    this.conns.delete(agentId)
    const conn = new AcpConnection(launch())
    let told = false
    conn.onExited = () => {
      if (told) return
      told = true
      this.onClosed?.(agentId, conn.startedAt)
    }
    try {
      await conn.start()
    } catch (e) {
      void conn.kill()
      throw e
    }
    this.conns.set(agentId, { conn, key })
    return conn
  }

  /** 一轮结束：开始计空闲时间 */
  release(agentId: string): void {
    const hit = this.conns.get(agentId)
    if (!hit) return
    clearTimeout(hit.idle)
    hit.idle = setTimeout(() => void this.drop(agentId), this.idleMs)
    hit.idle.unref?.()
  }

  drop(agentId: string): Promise<void> {
    const hit = this.conns.get(agentId)
    if (!hit) return Promise.resolve()
    clearTimeout(hit.idle)
    this.conns.delete(agentId)
    return hit.conn.kill()
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.conns.keys()].map((id) => this.drop(id)))
  }

  running(agentId: string): boolean {
    return !!this.conns.get(agentId)?.conn.alive
  }
}
