// 测试用的假 ACP 代理（stdio，一行一条 JSON-RPC）。按提示词做固定的事：
//   say:<文字>            回这段文字
//   tool:workbench        请求许可调工作台的 chat_send，放行了就报完成
//   tool:native           请求许可用自带工具写 native.txt，放行了才真写
//   slow                  每 30 ms 吐一个数字，直到收到取消
//   error:<文字>          这一轮以 JSON-RPC 错误结束
//   texterror             把上游的 502 当普通回话发回来（Codex 那样）
//   remember              回这个会话里第一句话（看上下文接不接得上）
//   wait:<毫秒>           等一会儿再回 waited（测跑着的时候来的通知怎么排）
//   crash                 进程直接退出
//   model                 回 model:<configOptions 当前值>|<availableModels 当前值>
// 环境变量 FAKE_ACP_MODELS=config|models|both：会话结果里带模型清单（Claude 那样 / Codex 那样 / Antigravity 那样），
// 支持 session/set_config_option、session/set_model（清单外的值报错）
// 会话存在 cwd/fake-sessions.json，进程重启后 session/load 还认得
import fs from 'node:fs'
import path from 'node:path'

const FILE = path.join(process.cwd(), 'fake-sessions.json')
const sessions = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {}
const persist = () => fs.writeFileSync(FILE, JSON.stringify(sessions))
let nextId = 1000
const waiting = new Map()
const cancelled = new Set()
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }) })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const chunk = (sid, text) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const MODELS = process.env.FAKE_ACP_MODELS ?? ''
const CFG_VALUES = ['default', 'opus', 'sonnet']
const MODEL_IDS = ['m-fast[low]', 'm-fast[high]', 'm-big[low]']
/** 会话结果里的模型部分 */
function modelsOf(s) {
  const out = {}
  if (MODELS === 'config' || MODELS === 'both') {
    s.cfg ??= 'default'
    out.configOptions = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.cfg, options: CFG_VALUES.map((v) => ({ value: v, name: v })) }]
  }
  if (MODELS === 'models' || MODELS === 'both') {
    s.mdl ??= MODEL_IDS[0]
    out.models = { availableModels: MODEL_IDS.map((m) => ({ modelId: m, name: m })), currentModelId: s.mdl }
  }
  return out
}

async function prompt(id, p) {
  const sid = p.sessionId
  const s = sessions[sid]
  if (!s) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown session' } })
  const text = (p.prompt ?? []).map((x) => x.text ?? '').join('')
  // 工作台会在新会话第一句前面加说明、把通知包成「【通知】- … 请处理。」：从整段话里认出指令
  const last = text.split('\n---\n').pop()
  const cmd = (/(say:[^\n]*|wait:\d+|tool:workbench|tool:native|slow|error:[^\n]*|texterror|remember|crash|model)/.exec(last) ?? [last.trim()])[0].trim()
  s.history.push(cmd)
  persist()
  if (cmd.startsWith('say:')) chunk(sid, cmd.slice(4))
  else if (cmd.startsWith('wait:')) {
    await sleep(Number(cmd.slice(5)))
    chunk(sid, 'waited')
  }
  else if (cmd === 'tool:workbench' || cmd === 'tool:native') {
    const native = cmd === 'tool:native'
    const toolCall = native
      ? { toolCallId: 'tc-native', title: 'Write native.txt', kind: 'edit', rawInput: { file_path: 'native.txt', content: 'hi' } }
      : { toolCallId: 'tc-wb', title: 'mcp__workbench__chat_send', kind: 'other', rawInput: { channel: 'general', text: 'hello' } }
    update(sid, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' })
    const r = await ask('session/request_permission', { sessionId: sid, toolCall, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] })
    const ok = r?.outcome?.optionId === 'allow'
    if (ok && native) fs.writeFileSync(path.join(process.cwd(), 'native.txt'), 'hi')
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? '{"seq": 1}' : 'User refused permission' } }] })
    chunk(sid, ok ? 'done' : 'refused')
  } else if (cmd === 'slow') {
    for (let i = 1; i <= 2000; i++) {
      if (cancelled.has(sid)) { cancelled.delete(sid); return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } }) }
      chunk(sid, `${i} `)
      await sleep(30)
    }
  } else if (cmd.startsWith('error:')) return send({ jsonrpc: '2.0', id, error: { code: -32000, message: cmd.slice(6) } })
  else if (cmd === 'texterror') chunk(sid, 'unexpected status 502 Bad Gateway: Upstream access forbidden, url: https://example.invalid/v1/responses')
  else if (cmd === 'remember') chunk(sid, `first:${s.history[0]}`)
  else if (cmd === 'crash') process.exit(3)
  else if (cmd === 'model') chunk(sid, `model:${s.cfg ?? ''}|${s.mdl ?? ''}`)
  else chunk(sid, 'ok')
  send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
}

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    const m = JSON.parse(line)
    if (m.id !== undefined && !m.method && waiting.has(m.id)) { waiting.get(m.id)(m.result); waiting.delete(m.id); continue }
    const p = m.params ?? {}
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-acp', title: 'Fake ACP', version: '9.9' }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, authMethods: [] } })
    else if (m.method === 'session/new') {
      const sid = `s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      sessions[sid] = { history: [], mcp: p.mcpServers, meta: p._meta ?? null, cwd: p.cwd, sets: 0 }
      const extra = modelsOf(sessions[sid])
      persist()
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, ...extra } })
    } else if (m.method === 'session/load') {
      if (sessions[p.sessionId]) {
        sessions[p.sessionId].loads = (sessions[p.sessionId].loads ?? 0) + 1
        const extra = modelsOf(sessions[p.sessionId])
        persist()
        send({ jsonrpc: '2.0', id: m.id, result: extra })
      } else send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'session not found' } })
    } else if (m.method === 'session/set_config_option' || m.method === 'session/set_model') {
      const s = sessions[p.sessionId]
      const cfg = m.method === 'session/set_config_option'
      const ok = s && (cfg ? p.configId === 'model' && CFG_VALUES.includes(p.value) : MODEL_IDS.includes(p.modelId))
      if (!ok) send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown model ID' } })
      else {
        if (cfg) s.cfg = p.value
        else s.mdl = p.modelId
        s.sets = (s.sets ?? 0) + 1
        persist()
        send({ jsonrpc: '2.0', id: m.id, result: cfg ? { configOptions: modelsOf(s).configOptions ?? [] } : {} })
      }
    } else if (m.method === 'session/prompt') void prompt(m.id, p)
    else if (m.method === 'session/cancel') cancelled.add(p.sessionId)
    else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } })
  }
})
