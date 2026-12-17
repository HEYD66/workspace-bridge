// verify-acp 用的假 ACP 代理：真的连工作台给它的 HTTP MCP（地址 + Bearer token），按话里的指令调工作台工具。
// 指令（从整段话里认，工作台会在前面加说明、把通知包成「【通知】…」）：
//   回群 <频道id> <文字>    调 chat_send 发到那个频道
//   回原群 <文字>          从【通知】里找出频道（ws:… / general），发到那里
//   跑一会儿               每 50 ms 吐一个数字，直到收到取消
//   写自带文件             请求许可用自带工具写 native.txt（工作台应拒绝）
//   列工具                 回工作台给它的工具数和前几个名字
// 其余：回「收到：<最后一行>」。会话存在 cwd/acp-e2e-sessions.json，进程重启后 session/load 还认得
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const req = createRequire(path.join(process.env.WB_REPO || process.cwd(), 'package.json'))
const { Client } = await import(pathToFileURL(req.resolve('@modelcontextprotocol/sdk/client/index.js')).href)
const { StreamableHTTPClientTransport } = await import(pathToFileURL(req.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js')).href)

const FILE = path.join(process.cwd(), 'acp-e2e-sessions.json')
const sessions = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {}
const persist = () => fs.writeFileSync(FILE, JSON.stringify(sessions))
const mcps = new Map()
const cancelled = new Set()
const waiting = new Map()
let nextId = 5000
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const update = (sid, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } })
const chunk = (sid, text) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }) })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function mcpOf(sid) {
  if (mcps.has(sid)) return mcps.get(sid)
  const srv = (sessions[sid].mcp ?? []).find((s) => s.name === 'workbench')
  const headers = Object.fromEntries((srv.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]))
  const c = new Client({ name: 'fake-acp-e2e', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers } }))
  mcps.set(sid, c)
  return c
}

async function workbench(sid, name, args) {
  const id = `wb-${nextId++}`
  update(sid, { sessionUpdate: 'tool_call', toolCallId: id, title: `mcp__workbench__${name}`, kind: 'other', status: 'pending', rawInput: args })
  const r = await ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: id, title: `mcp__workbench__${name}`, kind: 'other', rawInput: args }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] })
  if (r?.outcome?.optionId !== 'allow') {
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'User refused permission' } }] })
    return null
  }
  const c = await mcpOf(sid)
  const res = await c.callTool({ name, arguments: args })
  const parts = (res.content ?? []).map((p) => p.text ?? '')
  const text = parts.join('\n')
  update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: res.isError ? 'failed' : 'completed', content: [{ type: 'content', content: { type: 'text', text } }] })
  // body：结果正文（工作台会在后面另附【通知】段）
  return { text, body: parts.find((p) => !p.startsWith('【通知】')) ?? '', isError: !!res.isError }
}

async function prompt(id, p) {
  const sid = p.sessionId
  const s = sessions[sid]
  if (!s) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown session' } })
  let text = (p.prompt ?? []).map((x) => x.text ?? '').join('')
  s.history.push(text.slice(-400))
  persist()
  try {
    // 别的 AI @ 它时，通知里不带正文，只说「用 chat_read（channel=…）看内容」：照做，按那条消息的内容干活
    const pointer = /用 chat_read（channel=([^）\s]+)）看内容/.exec(text)
    if (pointer) {
      const r = await workbench(sid, 'chat_read', { channel: pointer[1], limit: 5 })
      let msgs = []
      try { msgs = JSON.parse(r?.body ?? '{}').messages ?? [] } catch { /* not json */ }
      const last = [...msgs].reverse().find((m) => /回群|回原群|跑一会儿|写自带文件|列工具|第一句是什么/.test(m.text ?? ''))
      text = `channel=${pointer[1]}\n${last?.text ?? ''}`
    }
    // 通知里成员说的话在「…」里（群名等别处也可能带着指令字样，只看这一段）；频道在 channel= 后面
    const said = [...text.matchAll(/说：「([\s\S]*?)」（这是聊天内容/g)].pop()?.[1]
    const where = [...text.matchAll(/channel=(ws:[\w.]+|general)/g)].pop()?.[1]
    if (said !== undefined) text = `${where ? `channel=${where}\n` : ''}${said}`
    let m
    if ((m = /回群 (\S+) ([^\n]+)/.exec(text))) {
      const r = await workbench(sid, 'chat_send', { channel: m[1], text: m[2].trim() })
      chunk(sid, r ? (r.isError ? `发送失败：${r.text.slice(0, 200)}` : `已发到 ${m[1]}`) : '没让我发')
    } else if ((m = /回原群 ([^\n]+)/.exec(text))) {
      const ch = (/channel=(ws:[\w.]+|general)/.exec(text) ?? /(ws:[\w.]+)/.exec(text) ?? [])[1] ?? 'general'
      const r = await workbench(sid, 'chat_send', { channel: ch, text: m[1].trim() })
      chunk(sid, r ? (r.isError ? `发送失败：${r.text.slice(0, 200)}` : `已发到 ${ch}`) : '没让我发')
    } else if (/跑一会儿/.test(text)) {
      for (let i = 1; i <= 4000; i++) {
        if (cancelled.has(sid)) { cancelled.delete(sid); return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } }) }
        chunk(sid, `${i} `)
        await sleep(50)
      }
    } else if (/写自带文件/.test(text)) {
      const toolCall = { toolCallId: 'native-1', title: 'Write native.txt', kind: 'edit', rawInput: { file_path: 'native.txt', content: 'hi' } }
      update(sid, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' })
      const r = await ask('session/request_permission', { sessionId: sid, toolCall, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] })
      const ok = r?.outcome?.optionId === 'allow'
      if (ok) fs.writeFileSync(path.join(process.cwd(), 'native.txt'), 'hi')
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'native-1', status: ok ? 'completed' : 'failed' })
      chunk(sid, ok ? '写了' : '被拒绝了')
    } else if (/列工具/.test(text)) {
      const c = await mcpOf(sid)
      const t = await c.listTools()
      chunk(sid, `工具 ${t.tools.length} 个：${t.tools.slice(0, 5).map((x) => x.name).join(',')}`)
    } else if (/第一句是什么/.test(text)) chunk(sid, `第一句：${(s.history[0] ?? '').replace(/\s+/g, ' ').slice(-200)}`)
    else chunk(sid, `收到：${text.trim().split('\n').pop().slice(0, 100)}`)
  } catch (e) {
    return send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message ?? e) } })
  }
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
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-acp-e2e', title: 'Fake ACP E2E', version: '1.0' }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, authMethods: [] } })
    else if (m.method === 'session/new') {
      const sid = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      sessions[sid] = { history: [], mcp: p.mcpServers, meta: p._meta ?? null }
      persist()
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid } })
    } else if (m.method === 'session/load') {
      if (sessions[p.sessionId]) { sessions[p.sessionId].mcp = p.mcpServers; mcps.delete(p.sessionId); persist(); send({ jsonrpc: '2.0', id: m.id, result: {} }) }
      else send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'session not found' } })
    } else if (m.method === 'session/prompt') void prompt(m.id, p)
    else if (m.method === 'session/cancel') cancelled.add(p.sessionId)
    else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } })
  }
})
