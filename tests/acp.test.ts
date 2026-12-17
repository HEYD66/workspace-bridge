import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AcpPool, CODEX_LOCKED_CONFIG, classifyAcpError, isWorkbenchTool, listAcpModels, resolveLaunch, runAcp, type AcpLaunch, type AcpRunDeps } from '../src/core/llm/acp'
import { LlmService, acpThreadOf, type LlmHost } from '../src/core/llm/service'
import { LlmStore, MAX_ACP_THREADS, readAcpState } from '../src/core/llm/store'
import type { ChatSession } from '../src/core/types'

// 本机编程代理（ACP，T-36）：用 tests/fixtures/fake-acp-agent.mjs 当代理，不碰真模型
const FAKE = path.resolve(__dirname, 'fixtures', 'fake-acp-agent.mjs')
let dir: string
/** 先结束代理进程（池、服务），再删目录：代理进程的工作目录在里面 */
const cleanups: (() => unknown)[] = []
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-acp-test-'))
})
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  // 结束进程是异步的，Windows 上要等它退出才删得掉
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
})

const waitFor = async (fn: () => boolean, ms = 10_000) => {
  const t0 = Date.now()
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('启动方式（resolveLaunch）', () => {
  it('Claude：自带工具全关、只放行工作台、填了地址就不读用户设置；密钥只进环境变量', () => {
    const l = resolveLaunch({ settings: { preset: 'claude', command: FAKE }, baseUrl: 'http://127.0.0.1:15721', apiKey: 'fixture_key_test', model: 'deepseek-flash', dataDir: dir, agentId: 'a1' })
    expect(l.command).toBe(process.execPath)
    expect(l.args).toEqual([FAKE])
    expect(l.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(l.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:15721')
    expect(l.env.ANTHROPIC_AUTH_TOKEN).toBe('fixture_key_test')
    expect(l.env.ANTHROPIC_MODEL).toBe('deepseek-flash')
    const opts = (l.sessionMeta as { claudeCode: { options: Record<string, unknown> } }).claudeCode.options
    expect(opts.tools).toEqual([])
    expect(opts.settingSources).toEqual([])
    expect(opts.strictMcpConfig).toBe(true)
    expect(opts.allowedTools).toEqual(['mcp__workbench'])
    expect(l.cwd).toBe(path.join(dir, 'acp', 'work', 'a1'))
    expect(fs.existsSync(l.cwd)).toBe(true)
  })

  it('Claude：没填地址就读用户级设置（登录、CC Switch 的供应商在那里），模型 default 不覆盖', () => {
    const l = resolveLaunch({ settings: { preset: 'claude', command: FAKE }, model: 'default', dataDir: dir, agentId: 'a1' })
    expect((l.sessionMeta as { claudeCode: { options: Record<string, unknown> } }).claudeCode.options.settingSources).toEqual(['user'])
    expect(l.env.ANTHROPIC_MODEL).toBeUndefined()
    expect(l.env.ANTHROPIC_BASE_URL).toBeUndefined()
  })

  it('Codex：固定只读模式、关开关、独立配置目录；地址写进配置，密钥不落盘', () => {
    const l = resolveLaunch({ settings: { preset: 'codex', command: FAKE }, baseUrl: 'https://api.example.com', apiKey: 'fixture_key_secret-123', model: 'gpt-x', dataDir: dir, agentId: 'a2', env: {} })
    expect(l.env.INITIAL_AGENT_MODE).toBe('read-only')
    expect(JSON.parse(l.env.CODEX_CONFIG)).toEqual(CODEX_LOCKED_CONFIG)
    expect(l.env.OPENAI_API_KEY).toBe('fixture_key_secret-123')
    const home = l.env.CODEX_HOME
    expect(home).toBe(path.join(dir, 'acp', 'codex-home'))
    const toml = fs.readFileSync(path.join(home, 'config.toml'), 'utf8')
    expect(toml).toContain('base_url = "https://api.example.com/v1"')
    expect(toml).toContain('env_key = "OPENAI_API_KEY"')
    expect(toml).toContain('model = "gpt-x"')
    expect(toml).not.toContain('fixture_key_secret-123')
  })

  it('Codex 不填地址：带上用户配置里选的那一个模型供应商（本地服务换供应商的情况），别的（MCP、插件、通知）不带', () => {
    const userHome = path.join(dir, 'user-codex')
    fs.mkdirSync(userHome, { recursive: true })
    fs.writeFileSync(
      path.join(userHome, 'config.toml'),
      [
        'model_provider = "local_svc"',
        'notify = ["x.exe", "turn-ended"]',
        'model = "gpt-x-local"',
        '',
        '[model_providers]',
        '',
        '[model_providers.local_svc]',
        'name = "Local"',
        'base_url = "http://localhost:9502/v1"',
        'wire_api = "responses"',
        '',
        '[mcp_servers.node_repl]',
        'command = "repl.exe"',
        '',
        '[plugins."pdf@x"]',
        'enabled = true'
      ].join('\n')
    )
    fs.writeFileSync(path.join(userHome, 'auth.json'), '{"auth_mode":"apikey"}')
    const l = resolveLaunch({ settings: { preset: 'codex', command: FAKE }, model: 'default', dataDir: dir, agentId: 'a5', env: { CODEX_HOME: userHome } })
    const toml = fs.readFileSync(path.join(l.env.CODEX_HOME, 'config.toml'), 'utf8')
    expect(toml).toContain('model = "gpt-x-local"')
    expect(toml).toContain('model_provider = "local_svc"')
    expect(toml).toContain('[model_providers.local_svc]')
    expect(toml).toContain('base_url = "http://localhost:9502/v1"')
    expect(toml).not.toMatch(/notify|mcp_servers|plugins|repl/)
    expect(fs.existsSync(path.join(l.env.CODEX_HOME, 'auth.json'))).toBe(true)
    expect(l.env.INITIAL_AGENT_MODE).toBe('read-only')
  })

  it('Antigravity：agy acp，自带工具关不掉（没有锁死选项）', () => {
    const exe = path.join(dir, 'agy.exe')
    fs.writeFileSync(exe, '')
    const l = resolveLaunch({ settings: { preset: 'antigravity', command: exe }, dataDir: dir, agentId: 'a3' })
    expect(l.command).toBe(exe)
    expect(l.args).toEqual(['acp', '--disable-telemetry'])
    expect(l.sessionMeta).toBeUndefined()
    // 连工作台时带工具定义字节上限（agy 会丢掉超长的工具）
    expect(l.mcpHeaders).toEqual([{ name: 'X-WB-Tool-Budget', value: '45000' }])
    expect(resolveLaunch({ settings: { preset: 'claude', command: FAKE }, dataDir: dir, agentId: 'a1' }).mcpHeaders).toBeUndefined()
  })

  it('没装、也没填路径：给出怎么装的说明', () => {
    expect(() => resolveLaunch({ settings: { preset: 'codex' }, dataDir: dir, agentId: 'a4', env: {} })).toThrow(/codex-acp/)
  })
})

describe('报错分类和工作台工具识别', () => {
  it('分出没登录、额度、连接、未知；原文不进分类说法', () => {
    expect(classifyAcpError('Authentication required').kind).toBe('auth')
    expect(classifyAcpError('403 订阅额度不足: subscription quota insufficient, need=6460').kind).toBe('quota')
    expect(classifyAcpError('unexpected status 502 Bad Gateway').kind).toBe('network')
    expect(classifyAcpError('something odd').kind).toBe('unknown')
    expect(classifyAcpError('fixture_key_abc 401 Unauthorized').text).not.toContain('fixture_key_abc')
  })

  it('三家写法都认得出工作台的工具，自带的不算', () => {
    expect(isWorkbenchTool({ title: 'mcp__workbench__chat_send' })).toBe(true)
    expect(isWorkbenchTool({ title: 'workbench: chat_send' })).toBe(true)
    expect(isWorkbenchTool({ title: 'MCP Tool chat_send', rawInput: { ServerName: 'workbench', ToolName: 'chat_send' } })).toBe(true)
    expect(isWorkbenchTool({ title: 'Write native.txt', rawInput: { file_path: 'x' } })).toBe(false)
    expect(isWorkbenchTool({ title: 'mcp__other__chat_send' })).toBe(false)
    expect(isWorkbenchTool({ title: 'echo hi > shell.txt', kind: 'execute' })).toBe(false)
    // Antigravity：只认 name 字段，标题「Run …」不算（自带的跑命令也是这样开头）
    expect(isWorkbenchTool({ name: 'mcp_workbench_whoami', title: 'Run mcp_workbench_whoami', kind: 'other' })).toBe(true)
    expect(isWorkbenchTool({ name: 'run_command', title: 'Run mcp_workbench_whoami && del x', kind: 'execute' })).toBe(false)
    expect(isWorkbenchTool({ name: 'mcp_workbench_x && del', title: 'x' })).toBe(false)
    expect(isWorkbenchTool({ name: 'mcp_other_whoami', title: 'Run mcp_other_whoami' })).toBe(false)
  })
})

describe('和假代理跑一轮（runAcp）', () => {
  const session = (): ChatSession => ({ agentId: 'a1', status: 'running', messages: [] })
  const say = (s: ChatSession, text: string) => s.messages.push({ id: String(s.messages.length), role: 'user', content: text, ts: Date.now() })
  let pool: AcpPool
  let saved: string | undefined
  beforeEach(() => {
    pool = new AcpPool(60_000)
    const p = pool
    cleanups.push(() => p.closeAll())
    saved = undefined
  })
  const launch = () => resolveLaunch({ settings: { preset: 'claude', command: FAKE }, dataDir: dir, agentId: 'a1' })
  const deps = (over: Partial<AcpRunDeps> = {}): AcpRunDeps => ({
    connection: () => pool.get('a1', 'k', launch),
    sessionId: saved,
    saveSessionId: (id) => {
      saved = id
    },
    mcpUrl: 'http://127.0.0.1:1/mcp',
    mcpToken: 'tok',
    sessionMeta: launch().sessionMeta,
    preamble: '你是测试成员',
    shouldStop: () => undefined,
    onProgress: () => {},
    onStep: () => {},
    ...over
  })
  const cwd = () => path.join(dir, 'acp', 'work', 'a1')

  it('回话、会话 id 存下；新会话第一句带说明，MCP 地址和 token 传给代理', async () => {
    const s = session()
    say(s, 'say:你好')
    const r = await runAcp(s, deps(), cwd(), new AbortController().signal)
    expect(r).toEqual({ kind: 'done' })
    expect(s.messages.at(-1)!.content).toBe('你好')
    expect(saved).toMatch(/^s-/)
    const store = JSON.parse(fs.readFileSync(path.join(cwd(), 'fake-sessions.json'), 'utf8'))[saved!]
    expect(store.mcp).toEqual([{ type: 'http', name: 'workbench', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }, { name: 'X-WB-Acp', value: '1' }] }])
    expect(store.meta.claudeCode.options.tools).toEqual([])
  })

  it('工作台的工具自动放行；自带的写文件拒绝，文件没写出来，对话里记一张「拒绝了」的卡片', async () => {
    const s = session()
    say(s, 'tool:workbench')
    await runAcp(s, deps(), cwd(), new AbortController().signal)
    const wb = s.messages.at(-1)!.toolCalls!
    expect(wb).toHaveLength(1)
    expect(wb[0]).toMatchObject({ name: 'chat_send', status: 'ok' })
    say(s, 'tool:native')
    await runAcp(s, deps({ sessionId: saved }), cwd(), new AbortController().signal)
    const nat = s.messages.at(-1)!.toolCalls!
    expect(nat[0].status).toBe('error')
    expect(nat[0].result).toMatch(/工作台拒绝了/)
    expect(fs.existsSync(path.join(cwd(), 'native.txt'))).toBe(false)
  })

  it('按停：发取消，很快停下，进程还在，之后接着聊', async () => {
    const s = session()
    say(s, 'slow')
    const ac = new AbortController()
    const p = runAcp(s, deps(), cwd(), ac.signal)
    await waitFor(() => (s.messages.at(-1)?.content ?? '').length > 10)
    const t0 = Date.now()
    ac.abort()
    expect(await p).toEqual({ kind: 'stopped' })
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(s.messages.at(-1)!.error).toMatch(/已停止/)
    expect(pool.running('a1')).toBe(true)
    say(s, 'remember')
    expect(await runAcp(s, deps({ sessionId: saved }), cwd(), new AbortController().signal)).toEqual({ kind: 'done' })
    expect(s.messages.at(-1)!.content).toBe('first:slow')
  })

  it('上游报错被当成回话发回来：认出来按错误处理，群里能用的是分类说法，原文只留在这条消息里', async () => {
    const s = session()
    say(s, 'texterror')
    const r = await runAcp(s, deps(), cwd(), new AbortController().signal)
    expect(r).toEqual({ kind: 'error', message: '和模型或本机代理的连接断了' })
    const m = s.messages.at(-1)!
    expect(m.content).toBe('')
    expect(m.error).toMatch(/本机代理的原话：unexpected status 502/)
  })

  it('JSON-RPC 报错：分类成没登录', async () => {
    const s = session()
    say(s, 'error:Authentication required')
    expect(await runAcp(s, deps(), cwd(), new AbortController().signal)).toEqual({ kind: 'error', message: '本机代理没登录，或者密钥无效、没有权限' })
  })

  it('进程崩了：这一轮报错，不重发；下一轮重开进程、session/load 续上原会话，上下文还在', async () => {
    const s = session()
    say(s, 'say:第一句')
    await runAcp(s, deps(), cwd(), new AbortController().signal)
    const first = saved
    say(s, 'crash')
    const r = await runAcp(s, deps({ sessionId: saved }), cwd(), new AbortController().signal)
    expect(r.kind).toBe('error')
    expect(s.messages.at(-1)!.error).toMatch(/进程退出|退出码/)
    expect(pool.running('a1')).toBe(false)
    say(s, 'remember')
    expect(await runAcp(s, deps({ sessionId: saved }), cwd(), new AbortController().signal)).toEqual({ kind: 'done' })
    expect(saved).toBe(first)
    expect(s.messages.at(-1)!.content).toBe('first:say:第一句')
    expect(s.messages.at(-1)!.error).toBeUndefined()
  })

  it('同一个进程里连着聊：不再 session/load（load 会重放历史、重连 MCP）；进程换了才 load 一次', async () => {
    const s = session()
    say(s, 'say:一')
    await runAcp(s, deps(), cwd(), new AbortController().signal)
    say(s, 'say:二')
    await runAcp(s, deps({ sessionId: saved }), cwd(), new AbortController().signal)
    say(s, 'say:三')
    await runAcp(s, deps({ sessionId: saved }), cwd(), new AbortController().signal)
    const loads = () => JSON.parse(fs.readFileSync(path.join(cwd(), 'fake-sessions.json'), 'utf8'))[saved!].loads ?? 0
    expect(loads()).toBe(0)
    await pool.drop('a1')
    say(s, 'remember')
    await runAcp(s, deps({ sessionId: saved }), cwd(), new AbortController().signal)
    expect(loads()).toBe(1)
    expect(s.messages.at(-1)!.content).toBe('first:say:一')
  })

  it('进程结束（被结束或自己崩了）时回调，带上进程启动的时间：工作台据此关掉它开的 MCP 会话', async () => {
    const closed: { id: string; since: number }[] = []
    const p = new AcpPool(60_000, (id, since) => closed.push({ id, since }))
    cleanups.push(() => p.closeAll())
    const t0 = Date.now()
    const c = await p.get('x', 'k', launch)
    await p.drop('x')
    expect(closed).toEqual([{ id: 'x', since: c.startedAt }])
    expect(c.startedAt).toBeGreaterThanOrEqual(t0)
    const s = session()
    say(s, 'crash')
    await runAcp(s, { ...deps(), connection: () => p.get('y', 'k', launch) }, cwd(), new AbortController().signal)
    await waitFor(() => closed.length === 2)
    expect(closed[1].id).toBe('y')
  })

  it('原会话找不到：开新会话，并在这条回复上说明「原来的会话没能接上」', async () => {
    const s = session()
    say(s, 'say:hi')
    const r = await runAcp(s, deps({ sessionId: 's-gone' }), cwd(), new AbortController().signal)
    expect(r).toEqual({ kind: 'done' })
    expect(saved).not.toBe('s-gone')
    expect(s.messages.at(-1)!.error).toMatch(/原来的会话没能接上/)
  })
})

describe('经 LlmService 的整条路', () => {
  const host = (): LlmHost & { notice?: (id: string, t: string) => void } => {
    const h: LlmHost & { notice?: (id: string, t: string) => void } = {
      createAgentServer: () => {
        throw new Error('本机代理不该用进程内 MCP')
      },
      agentExists: (id) => id === 'a-acp',
      agentName: () => 'acp-member',
      mcpEndpoint: () => ({ url: 'http://127.0.0.1:2/mcp', token: 'tok-2' }),
      isPaused: () => false,
      onNotice: (cb) => {
        h.notice = cb
        return () => {}
      },
      onStateChange: () => () => {},
      onReset: () => () => {}
    }
    return h
  }

  it('绑定本机代理 → 发消息 → 回话；会话 id 存进对话文件；清空后不再续', async () => {
    const h = host()
    const svc = new LlmService({ dataDir: dir, host: h, fetch: () => Promise.reject(new Error('no fetch')) })
    cleanups.push(() => svc.close())
    const p = svc.saveProvider({ name: '本机 Claude', kind: 'acp', baseUrl: '', acp: { preset: 'claude', command: FAKE } })
    expect(p).toMatchObject({ kind: 'acp', baseUrl: '', acp: { preset: 'claude', command: FAKE } })
    await svc.setAgentModel('a-acp', { providerId: p.id, model: 'default', autoTasks: true })
    svc.sendChat('a-acp', 'say:来了')
    await waitFor(() => svc.getChat('a-acp').status !== 'running')
    expect(svc.getChat('a-acp').messages.at(-1)!.content).toBe('来了')
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'chats', 'a-acp.json'), 'utf8'))
    expect(file.acp).toMatchObject({ providerId: p.id })
    expect(file.acp.sessions.default.sessionId).toMatch(/^s-/)

    // 群里 @ 它（通知）：自动接活，续同一个会话
    h.notice!('a-acp', 'remember')
    await waitFor(() => svc.getChat('a-acp').messages.length >= 4 && svc.getChat('a-acp').status !== 'running')
    expect(svc.getChat('a-acp').messages.at(-1)!.content).toMatch(/^first:say:来了/)

    await svc.clearChat('a-acp')
    expect(fs.existsSync(path.join(dir, 'chats', 'a-acp.json'))).toBe(false)
    await svc.close()
  })

  it('试连本机代理只握手：说出代理名字和版本', async () => {
    const svc = new LlmService({ dataDir: dir, host: host(), fetch: () => Promise.reject(new Error('no fetch')) })
    cleanups.push(() => svc.close())
    const p = svc.saveProvider({ name: '假代理', kind: 'acp', baseUrl: '', acp: { preset: 'codex', command: FAKE } })
    const r = await svc.testProvider(p.id, 'default')
    expect(r.ok).toBe(true)
    expect(r.message).toMatch(/Fake ACP 9\.9/)
    expect(await svc.fetchProviderModels(p.id)).toEqual([])
    await svc.close()
  })
})

describe('本机代理按任务线分会话', () => {
  // 两条任务的线（taskThreadChannel 的样子）和它们在界面上的名字
  const A = 'ws:w_test0001.c_taaaaa11'
  const B = 'ws:w_test0001.c_tbbbbb22'
  const LABEL: Record<string, string> = { [A]: 'proj / T-1 做登录页', [B]: 'proj / T-2 数据库迁移' }
  const mkHost = () => {
    const h: LlmHost & { notice?: (id: string, t: string, ch?: string) => void } = {
      createAgentServer: () => {
        throw new Error('本机代理不该用进程内 MCP')
      },
      agentExists: (id) => id === 'a-acp',
      agentName: () => 'acp-member',
      mcpEndpoint: () => ({ url: 'http://127.0.0.1:2/mcp', token: 'tok-2' }),
      channelLabel: (ch) => LABEL[ch] ?? ch,
      isPaused: () => false,
      onNotice: (cb) => {
        h.notice = cb
        return () => {}
      },
      onStateChange: () => () => {},
      onReset: () => () => {}
    }
    return h
  }
  const setup = async () => {
    const h = mkHost()
    const svc = new LlmService({ dataDir: dir, host: h, fetch: () => Promise.reject(new Error('no fetch')) })
    cleanups.push(() => svc.close())
    const p = svc.listProviders().find((x) => x.kind === 'acp') ?? svc.saveProvider({ name: '本机 Claude', kind: 'acp', baseUrl: '', acp: { preset: 'claude', command: FAKE } })
    await svc.setAgentModel('a-acp', { providerId: p.id, model: 'default', autoTasks: true })
    return { h, svc, p }
  }
  const idle = (svc: LlmService) => waitFor(() => svc.getChat('a-acp').status !== 'running')
  const say = async (h: ReturnType<typeof mkHost>, svc: LlmService, text: string, ch?: string) => {
    h.notice!('a-acp', text, ch)
    await waitFor(() => svc.getChat('a-acp').messages.at(-1)?.role === 'assistant' && svc.getChat('a-acp').status !== 'running')
    return svc.getChat('a-acp').messages.at(-1)!
  }
  const sessionsFile = () => JSON.parse(fs.readFileSync(path.join(dir, 'chats', 'a-acp.json'), 'utf8')).acp

  it('频道 → 会话：任务的线各自一个，别的（大厅、项目群、没给频道）都是默认会话', () => {
    expect(acpThreadOf(A)).toBe(A)
    expect(acpThreadOf('ws:w_test0001')).toBe('default')
    expect(acpThreadOf('ws:w_test0001.c_0123456789')).toBe('default')
    expect(acpThreadOf('general')).toBe('default')
    expect(acpThreadOf(undefined)).toBe('default')
  })

  it('两条线互不串；追问回到各自的会话；默认会话另走；对话里每轮标出属于哪条线', async () => {
    const { h, svc } = await setup()
    await say(h, svc, 'say:A一', A)
    await say(h, svc, 'say:B一', B)
    await say(h, svc, 'say:默认一')
    expect((await say(h, svc, 'remember', A)).content).toBe('first:say:A一')
    expect((await say(h, svc, 'remember', B)).content).toBe('first:say:B一')
    expect((await say(h, svc, 'remember')).content).toBe('first:say:默认一')
    const s = sessionsFile().sessions
    expect(Object.keys(s).sort()).toEqual([A, B, 'default'].sort())
    expect(new Set([s[A].sessionId, s[B].sessionId, s.default.sessionId]).size).toBe(3)
    const users = svc.getChat('a-acp').messages.filter((m) => m.role === 'user')
    expect(users.map((m) => m.thread ?? null)).toEqual([A, B, null, A, B, null])
    expect(users[0].threadTitle).toBe('proj / T-1 做登录页')
    // 新开的任务线会话第一句带着「这个会话专门处理这条线」
    const store = JSON.parse(fs.readFileSync(path.join(dir, 'acp', 'work', 'a-acp', 'fake-sessions.json'), 'utf8'))
    expect(store[s[A].sessionId].history[0]).toBe('say:A一')
  })

  it('跑着的时候来的通知按线分开：同一条线的合成一轮，别的线排到下一轮', async () => {
    const { h, svc } = await setup()
    h.notice!('a-acp', 'wait:600')
    await waitFor(() => svc.getChat('a-acp').status === 'running')
    h.notice!('a-acp', 'say:A甲', A)
    h.notice!('a-acp', 'say:B乙', B)
    h.notice!('a-acp', 'say:A丙', A)
    await waitFor(() => svc.getChat('a-acp').messages.filter((m) => m.role === 'user').length === 3 && svc.getChat('a-acp').status !== 'running', 15_000)
    const users = svc.getChat('a-acp').messages.filter((m) => m.role === 'user')
    expect(users.map((m) => m.thread ?? null)).toEqual([null, A, B])
    expect(users[1].content).toContain('say:A甲')
    expect(users[1].content).toContain('say:A丙')
    expect(users[1].content).not.toContain('say:B乙')
    expect(users[2].content).toContain('say:B乙')
  })

  it('重启（新的服务实例、新的代理进程）后各线还续得上各自的会话', async () => {
    const first = await setup()
    await say(first.h, first.svc, 'say:A一', A)
    await say(first.h, first.svc, 'say:B一', B)
    await first.svc.close()
    const second = await setup()
    expect((await say(second.h, second.svc, 'remember', B)).content).toBe('first:say:B一')
    expect((await say(second.h, second.svc, 'remember', A)).content).toBe('first:say:A一')
    expect(second.svc.getChat('a-acp').messages.at(-1)!.error).toBeUndefined()
  })

  it('对话文件：旧格式（单个会话）当默认会话；不认识的线丢掉；最多记这么多条线', () => {
    expect(readAcpState({ sessionId: 's-old', providerId: 'p1' })).toEqual({ providerId: 'p1', sessions: { default: { sessionId: 's-old', at: 0 } } })
    expect(readAcpState({ providerId: 'p1', sessions: { [A]: { sessionId: 's-a', at: 5 }, '../x': { sessionId: 's-bad', at: 9 }, general: { sessionId: 's-g', at: 1 } } })).toEqual({ providerId: 'p1', sessions: { [A]: { sessionId: 's-a', at: 5 } } })
    const many = Object.fromEntries(Array.from({ length: MAX_ACP_THREADS + 7 }, (_, i) => [`ws:w_test0001.c_t${String(i).padStart(6, '0')}`, { sessionId: `s-${i}`, at: i }]))
    const st = readAcpState({ providerId: 'p1', sessions: many })!
    expect(Object.keys(st.sessions)).toHaveLength(MAX_ACP_THREADS)
    // 留下的是最近用过的
    expect(st.sessions['ws:w_test0001.c_t000000']).toBeUndefined()
    expect(st.sessions[`ws:w_test0001.c_t${String(MAX_ACP_THREADS + 6).padStart(6, '0')}`]).toBeDefined()
    expect(readAcpState({ providerId: '' })).toBeUndefined()
  })

  it('清空对话：所有线的会话都不再续', async () => {
    const { h, svc } = await setup()
    await say(h, svc, 'say:A一', A)
    await svc.clearChat('a-acp')
    expect(fs.existsSync(path.join(dir, 'chats', 'a-acp.json'))).toBe(false)
    expect((await say(h, svc, 'remember', A)).content).toBe('first:remember')
  })
})

describe('存储：本机代理提供方', () => {
  it('地址可以不填；预设必须认识；备份导入导出带上设置', () => {
    const store = new LlmStore(path.join(dir, 'llm.json'), undefined)
    const p = store.saveProvider({ name: 'agy', kind: 'acp', baseUrl: '', acp: { preset: 'antigravity' } })
    expect(p).toMatchObject({ kind: 'acp', baseUrl: '', acp: { preset: 'antigravity' } })
    expect(() => store.saveProvider({ name: 'x', kind: 'acp', baseUrl: '', acp: { preset: 'nope' as 'claude' } })).toThrow(/本机代理/)
    expect(() => store.saveProvider({ name: 'x', kind: 'acp', baseUrl: 'ftp://a', acp: { preset: 'claude' } })).toThrow(/http/)
    const backup = store.exportForBackup()
    expect(backup.providers[0]).toMatchObject({ kind: 'acp', acp: { preset: 'antigravity' } })
    const other = new LlmStore(path.join(dir, 'llm2.json'), undefined)
    const r = other.importFromBackup(backup, () => true)
    expect(r.added).toEqual(['agy'])
    expect(other.listProviders()[0]).toMatchObject({ kind: 'acp', acp: { preset: 'antigravity' } })
  })
})

describe('本机代理的模型清单和会话里切模型', () => {
  const ORIG = process.env.FAKE_ACP_MODELS
  afterEach(() => {
    if (ORIG === undefined) delete process.env.FAKE_ACP_MODELS
    else process.env.FAKE_ACP_MODELS = ORIG
  })

  /** 用同一个池子、同一个代理会话连着跑几轮，每轮绑定不同的模型 */
  const runner = (agentId: string, launch: () => AcpLaunch) => {
    const pool = new AcpPool(60_000)
    cleanups.push(() => pool.closeAll())
    let saved: string | undefined
    const run = async (text: string, model: string) => {
      const s: ChatSession = { agentId, status: 'running', messages: [{ id: '0', role: 'user', content: text, ts: Date.now() }] }
      await runAcp(
        s,
        {
          connection: () => pool.get(agentId, 'k', launch),
          sessionId: saved,
          saveSessionId: (id) => {
            saved = id
          },
          mcpUrl: 'http://127.0.0.1:1/mcp',
          mcpToken: 'tok',
          preamble: '',
          model,
          shouldStop: () => undefined,
          onProgress: () => {},
          onStep: () => {}
        },
        launch().cwd,
        new AbortController().signal
      )
      return s.messages.at(-1)!
    }
    const sets = (): number => JSON.parse(fs.readFileSync(path.join(launch().cwd, 'fake-sessions.json'), 'utf8'))[saved!].sets
    return { pool, run, sets }
  }

  it('Claude 的别名（opus 等）不写进环境变量，靠会话里切；清单外的名字照旧写', () => {
    const a = resolveLaunch({ settings: { preset: 'claude', command: FAKE }, model: 'opus', dataDir: dir, agentId: 'm1' })
    expect(a.env.ANTHROPIC_MODEL).toBeUndefined()
    expect(a.launchModel).toBeUndefined()
    const b = resolveLaunch({ settings: { preset: 'claude', command: FAKE }, model: 'deepseek-flash', dataDir: dir, agentId: 'm1' })
    expect(b.env.ANTHROPIC_MODEL).toBe('deepseek-flash')
    expect(b.launchModel).toBe('deepseek-flash')
  })

  it('Codex 带推理强度的 gpt-x[low] 不写进 config.toml', () => {
    const l = resolveLaunch({ settings: { preset: 'codex', command: FAKE }, baseUrl: 'https://api.example.com', model: 'gpt-x[low]', dataDir: dir, agentId: 'm2', env: {} })
    const toml = fs.readFileSync(path.join(l.env.CODEX_HOME, 'config.toml'), 'utf8')
    expect(toml).not.toContain('gpt-x')
    expect(l.launchModel).toBeUndefined()
  })

  it('configOptions 那种用 set_config_option；已经是这个就不再发；改回 default 切回去；清单外的说一声', async () => {
    process.env.FAKE_ACP_MODELS = 'config'
    const { run, sets } = runner('m3', () => resolveLaunch({ settings: { preset: 'claude', command: FAKE }, dataDir: dir, agentId: 'm3' }))
    expect((await run('model', 'sonnet')).content).toBe('model:sonnet|')
    expect(sets()).toBe(1)
    expect((await run('model', 'sonnet')).content).toBe('model:sonnet|')
    expect(sets()).toBe(1)
    expect((await run('model', 'default')).content).toBe('model:default|')
    const odd = await run('model', 'no-such')
    expect(odd.content).toBe('model:default|')
    expect(odd.error).toMatch(/模型清单里没有「no-such」/)
  })

  it('availableModels 那种用 set_model；同一进程里改回 default 切回会话刚开时的；换进程 load 后已经是这个就不再发', async () => {
    process.env.FAKE_ACP_MODELS = 'models'
    const { pool, run, sets } = runner('m4', () =>
      resolveLaunch({ settings: { preset: 'codex', command: FAKE }, baseUrl: 'https://api.example.com', dataDir: dir, agentId: 'm4', env: {} })
    )
    expect((await run('model', 'm-big[low]')).content).toBe('model:|m-big[low]')
    expect((await run('model', 'default')).content).toBe('model:|m-fast[low]')
    expect((await run('model', 'm-big[low]')).content).toBe('model:|m-big[low]')
    await pool.drop('m4')
    const before = sets()
    expect((await run('model', 'm-big[low]')).content).toBe('model:|m-big[low]')
    expect(sets()).toBe(before)
  })

  it('拉取模型清单：开一个不连 MCP 的会话看代理报哪些，default 不列；经 LlmService 也是这条', async () => {
    process.env.FAKE_ACP_MODELS = 'both'
    const want = ['opus', 'sonnet', 'm-fast[low]', 'm-fast[high]', 'm-big[low]']
    expect(await listAcpModels(resolveLaunch({ settings: { preset: 'antigravity', command: FAKE }, dataDir: dir, agentId: '_test' }))).toEqual(want)
    const host = {
      createAgentServer: () => {
        throw new Error('x')
      },
      agentExists: () => true,
      agentName: () => 'x',
      mcpEndpoint: () => ({ url: 'http://127.0.0.1:2/mcp', token: 't' }),
      isPaused: () => false,
      onNotice: () => () => {},
      onStateChange: () => () => {},
      onReset: () => () => {}
    } as unknown as LlmHost
    const svc = new LlmService({ dataDir: dir, host, fetch: () => Promise.reject(new Error('no fetch')) })
    cleanups.push(() => svc.close())
    const p = svc.saveProvider({ name: 'x', kind: 'acp', baseUrl: '', acp: { preset: 'claude', command: FAKE } })
    expect(await svc.fetchProviderModels(p.id)).toEqual(want)
  })
})
