// 本机编程代理（ACP，T-36）：在隔离实例上用假代理（scripts/fixtures/fake-acp-e2e.mjs）走一遍：
// 设置页加「本机代理」提供方 → 团队页绑定到一个 AI → 群里 @ 它，它被唤醒、调工作台的 chat_send 回原群 →
// 它想用自带工具写文件被拒 → 群里「停下」只停它这一轮 → 同一个会话接着聊 → 重启工作台后还续得上原会话。
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-acp.mjs <out dir> [screenshot dir]
// Isolated: temp data dir, random port, no tunnel. Kills only the Electron tree it started.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const OUT = path.resolve(process.argv[2] ?? 'out')
const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null
const FAKE = path.resolve('scripts', 'fixtures', 'fake-acp-e2e.mjs')
const electronPath = createRequire(import.meta.url)('electron')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const J = JSON.stringify
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
let pass = 0, fail = 0
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + String(typeof detail === 'string' ? detail : J(detail)).slice(0, 1200)}`) }
const waitFor = async (fn, tries = 60, gap = 250) => { let v; for (let i = 0; i < tries; i++) { try { v = await fn() } catch { v = undefined } if (v) return v; await sleep(gap) } return v }

async function cdp(port, tries = 120) {
  for (let i = 0; i < tries; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page')
      if (page) {
        const sock = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((r) => sock.addEventListener('open', r, { once: true }))
        let id = 0; const pending = new Map()
        sock.addEventListener('message', (e) => { const m = JSON.parse(String(e.data)); if (m.id && pending.has(m.id)) pending.get(m.id)(m) })
        const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, (m) => resolve(m.result ?? m.error)); sock.send(J({ id: i, method, params })) })
        const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r?.exceptionDetails ? { __error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text } : r?.result?.value }
        return { send, ev, close: () => sock.close() }
      }
    } catch { /* not yet */ }
    await sleep(250)
  }
  return null
}

async function connect(token, port) {
  const c = new Client({ name: 'vacp', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 60000 })
    const parts = (r.content ?? []).filter((p) => p.type === 'text').map((p) => p.text)
    const body = parts.find((t) => !t.startsWith('【通知】')) ?? ''
    let d; try { d = JSON.parse(body) } catch { d = body }
    return { isError: Boolean(r.isError), data: d }
  }
  return { call, close: () => c.close() }
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vacp-'))
const ws = path.join(base, 'proj'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [ws, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(ws, 'readme.txt'), 'acp verify\n')
const TOKENS = { h: 'wb_vacp_hhhhhhhhhhhhhhhhhhhhhh', c: 'wb_vacp_cccccccccccccccccccccc' }
const WS_ID = 'w_acd00001'
let CH = `ws:${WS_ID}`
let appPid

function startApp(PORT, CDP) {
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, ELECTRON_RENDERER_URL: '', WB_EXIT_PROBE_URL: 'off', WB_REPO: process.cwd() }, stdio: 'ignore' })
  appPid = app.pid
  return app
}
async function stopApp(app) {
  const gone = new Promise((r) => app.once('exit', r))
  spawn('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' })
  await Promise.race([gone, sleep(8000)])
  appPid = undefined
}

async function main() {
  const PORT = await freePort()
  let CDP = await freePort()
  fs.writeFileSync(path.join(data, 'config.json'), J({ workspaces: [{ id: WS_ID, name: 'acp-proj', root: ws }], activeWorkspaceId: WS_ID, host: '127.0.0.1', port: PORT, roles: [],
    agents: [{ id: 'a-human', name: 'Helper', color: '#60a5fa', token: TOKENS.h, createdAt: Date.now() }, { id: 'a-coder', name: 'Coder', color: '#f472b6', token: TOKENS.c, createdAt: Date.now() }] }))
  let app = startApp(PORT, CDP)
  let up = false
  for (let i = 0; i < 160 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  let desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page')
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await desk.send('Page.captureScreenshot', { format: 'png' }); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }
  const text = () => desk.ev(`document.querySelector('main')?.innerText ?? ''`)
  const click = (sel, txt) => desk.ev(`(() => { const el = [...document.querySelectorAll(${J(sel)})].find((x) => x.offsetParent !== null && (${J(txt ?? '')} === '' || (x.innerText || x.getAttribute('aria-label') || '').trim().startsWith(${J(txt ?? '')}))); el?.click(); return !!el })()`)
  const setInput = (sel, value) => desk.ev(`(() => { const i = document.querySelector(${J(sel)}); if (!i) return false; const proto = i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(i, ${J(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await waitFor(() => desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`), 80)

  // ===== 1. 设置页：加一个本机代理提供方（Claude Code 预设，程序路径指向假代理） =====
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'settings'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-providers-add]')`), 80)
  await desk.ev(`(document.querySelector('[data-providers-add]').scrollIntoView({ block: 'center' }), document.querySelector('[data-providers-add]').click(), 1)`)
  const presets = await waitFor(() => desk.ev(`(() => { const t = [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null).map((b) => b.innerText.trim()); return t.filter((x) => /（本机）/.test(x)) })()`).then((x) => (x?.length ? x : null)), 20)
  check('1 添加提供方的预设里有三家本机代理：Claude Code、Codex、Antigravity', !!presets && ['Claude Code（本机）', 'Codex（本机）', 'Antigravity（本机）'].every((n) => presets.some((p) => p.startsWith(n))), presets)
  await desk.ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.offsetParent !== null && x.innerText.trim().startsWith('Antigravity（本机）')); b?.click(); return !!b })()`)
  await sleep(500)
  const agyNote = await desk.ev(`document.querySelector('[data-acp-note]')?.innerText ?? ''`)
  const agyFields = await desk.ev(`[...document.querySelectorAll('label')].filter((l) => l.offsetParent !== null).map((l) => l.innerText.trim())`)
  check('1 选 Antigravity：说明里直说它自带的工具关不掉、读目录里的文件和网页搜索不会来问、写文件会来问；没有地址和 Key 两栏', /关不掉/.test(agyNote) && /网页搜索不会来问/.test(agyNote) && /写文件、[^。]*会来问/.test(agyNote) && !agyFields.some((l) => /地址|API Key/.test(l)), { agyNote, agyFields })
  await shot('acp-settings-antigravity.png')
  // 切到 Claude Code：程序路径填假代理，保存
  await desk.ev(`(() => { const b = [...document.querySelectorAll('[data-acp-preset] button')].find((x) => x.innerText.trim() === 'Claude Code'); b?.click(); return !!b })()`)
  await sleep(300)
  const claudeNote = await desk.ev(`document.querySelector('[data-acp-note]')?.innerText ?? ''`)
  await setInput('input[data-acp-command]', FAKE)
  await setInput('input[placeholder="如 本机 Claude Code"]', '本机 Claude（假）')
  await click('button', '保存')
  const saved = await waitFor(() => desk.ev(`window.bridge.listProviders().then((ps) => ps.find((p) => p.kind === 'acp'))`))
  check('1 Claude Code 的说明是「自带工具全关、只用工作台的工具」；保存后是 kind=acp、preset=claude、程序路径是填的那个、地址空', /全部关掉/.test(claudeNote) && saved?.acp?.preset === 'claude' && saved.acp.command === FAKE && saved.baseUrl === '', { claudeNote, saved })
  await waitFor(() => desk.ev(`[...document.querySelectorAll('button')].some((b) => b.offsetParent !== null && b.innerText.trim() === '测试' && !b.disabled)`), 40)
  await desk.ev(`[...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.innerText.trim() === '测试' && !b.disabled)?.click()`)
  const tested = await waitFor(async () => { const t = await desk.ev(`document.body.innerText`); return /接上了：Fake ACP E2E/.test(t) ? t.match(/接上了[^\n]*/)[0] : null }, 60)
  check('1 「测试」只握手：说出代理的名字和版本，说明没有发话', !!tested && /只握了手，没有发话/.test(tested), tested)
  await shot('acp-settings-claude.png')

  // ===== 2. 团队页：把 Coder 绑定到这个本机代理，开自动接活 =====
  await desk.ev(`window.bridge.setAgentModel('a-coder', { providerId: ${J(saved?.id)}, model: 'default', autoTasks: true })`)
  const bound = await desk.ev(`window.bridge.getAgentModel('a-coder')`)
  check('2 绑定成功：模型 default、自动接活', bound?.providerId === saved?.id && bound.model === 'default' && bound.autoTasks === true, bound)
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'team'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`(document.querySelector('main')?.innerText ?? '').includes('Coder')`), 60)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-member-row="a-coder"]')`), 40)
  await desk.ev(`document.querySelector('[data-member-row="a-coder"]').click()`)
  const teamText = await waitFor(async () => { const t = await text(); return /本机代理/.test(t) ? t : null }, 30)
  check('2 团队页成员详情：标「本机代理」，写出是哪家，不显示温度和最多轮数', !!teamText && /本机代理 · Claude Code/.test(teamText) && !/最多 30 轮/.test(teamText), (teamText ?? (await text())).slice(0, 600))
  await shot('acp-team.png')

  // ===== 3. 群里 @ 它：被唤醒，用工作台的 chat_send 回原群 =====
  // 3a 用户在群聊页的输入框里 @ 它（通知里带全文）
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'overview'), localStorage.setItem('wb.projects.expanded', ${J(J([WS_ID]))}), localStorage.setItem('wb.layout.activityOpen', 'false'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`), 80)
  await sleep(800)
  await desk.ev(`(() => { const r = [...document.querySelectorAll('aside div.cursor-pointer')].find((x) => x.offsetParent !== null && x.innerText.trim().startsWith('群聊')); r?.click(); return !!r })()`)
  await waitFor(() => desk.ev(`!!document.getElementById('group-composer')`), 40)
  const say = async (value) => {
    await setInput('#group-composer', value)
    await desk.ev(`document.getElementById('group-composer').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
  }
  const H = await connect(TOKENS.h, PORT)
  await H.call('whoami')
  const coderSaid = async (needle) => { const r = await H.call('chat_read', { channel: CH, limit: 30, mark_read: false }); return (r.data?.messages ?? []).find((m) => (m.from?.name ?? m.from) === 'Coder' && String(m.text).includes(needle)) }
  await say('@Coder 回原群 用户你好，我是 Coder')
  // 群聊页的输入框第一句话会新建一个群（名字取这句话）：频道从转给它的通知里读
  CH = (await waitFor(async () => /channel=(ws:[\w.]+)/.exec((await desk.ev(`window.bridge.getChat('a-coder')`))?.messages?.find((m) => m.role === 'user')?.content ?? '')?.[1], 80)) ?? CH
  const reply = await waitFor(() => coderSaid('用户你好，我是 Coder'), 80)
  check('3 用户在群里 @ 它：工作台拉起本机代理，它用工作台的 chat_send 把话发回同一个群', !!reply, reply ?? (await desk.ev(`window.bridge.getChat('a-coder')`)))
  const chat1 = await desk.ev(`window.bridge.getChat('a-coder')`)
  const last1 = chat1?.messages?.at(-1)
  check('3 它的对话里：这一轮是【通知】唤醒的，有一张 chat_send 的工具卡片（完成），回话是「已发到 ws:…」', chat1?.messages?.some((m) => m.role === 'user' && m.content.startsWith('【通知】')) && last1?.toolCalls?.some((c) => c.name === 'chat_send' && c.status === 'ok') && /已发到 ws:/.test(last1?.content ?? ''), { last: last1, n: chat1?.messages?.length })
  await shot('acp-group-reply.png')
  // 3b 另一个 AI @ 它：通知里不带正文，它自己用 chat_read 去看
  await waitFor(async () => (await desk.ev(`window.bridge.getChat('a-coder')`))?.status !== 'running', 40)
  await H.call('chat_send', { channel: CH, text: '@Coder 回原群 收到 Helper 的点名' })
  const reply2 = await waitFor(() => coderSaid('收到 Helper 的点名'), 80)
  const chat1b = await desk.ev(`window.bridge.getChat('a-coder')`)
  const wake = [...chat1b.messages].reverse().find((m) => m.role === 'user')
  check('3 别的 AI @ 它：转给它的通知不带正文（只说去 chat_read 看），它读完照样回到同一个群', !!reply2 && /chat_read（channel=ws:/.test(wake?.content ?? '') && !(wake?.content ?? '').includes('收到 Helper 的点名'), { reply2, wake: wake?.content })
  // 3c 给它派两个活：各自的任务线各开一个会话，默认会话不动；在任务线里追问，回到那条线自己的会话，看不到另一条线的事
  const acpState = () => JSON.parse(fs.readFileSync(path.join(data, 'chats', 'a-coder.json'), 'utf8')).acp
  const sidOf = (key) => acpState()?.sessions?.[key]?.sessionId
  const chOf = (taskId) => `ws:${WS_ID}.c_t${String(taskId).replace(/^t_/, '')}`
  const idleCoder = () => waitFor(async () => (await desk.ev(`window.bridge.getChat('a-coder')`))?.status !== 'running', 60)
  /** 等它为 thread 这条线做完一轮（有一条属于这条线的新用户消息、跑完了），返回那一轮之后的消息 */
  const roundIn = async (thread, from) => waitFor(async () => { const c = await desk.ev(`window.bridge.getChat('a-coder')`); const tail = c.messages.slice(from); return c.status !== 'running' && tail.some((m) => m.role === 'user' && m.thread === thread) && tail.at(-1)?.role === 'assistant' ? tail : null }, 80)
  await idleCoder()
  const sidDefault0 = sidOf('default')
  let n0 = (await desk.ev(`window.bridge.getChat('a-coder')`)).messages.length
  const TA = '登录页甲', TB = '迁移乙'
  const ta = (await H.call('task_create', { title: TA, assigneeId: 'a-coder' })).data
  const chA = chOf(ta?.id)
  const roundA = await roundIn(chA, n0)
  await idleCoder()
  n0 = (await desk.ev(`window.bridge.getChat('a-coder')`)).messages.length
  const tb = (await H.call('task_create', { title: TB, assigneeId: 'a-coder' })).data
  const chB = chOf(tb?.id)
  const roundB = await roundIn(chB, n0)
  await idleCoder()
  const sA = sidOf(chA), sB = sidOf(chB)
  check('3 给它派两个活：任务通知各自叫醒它、各进自己那条任务线的会话（两个新会话），默认会话没动；那一轮标着「T-x 标题」',
    !!roundA && !!roundB && !!sA && !!sB && sA !== sB && sA !== sidDefault0 && sB !== sidDefault0 && sidOf('default') === sidDefault0 &&
      (roundA.find((m) => m.role === 'user')?.threadTitle ?? '').includes(TA) && (roundB.find((m) => m.role === 'user')?.threadTitle ?? '').includes(TB),
    { chA, chB, sA, sB, sidDefault0, sidDefaultNow: sidOf('default'), roundA, roundB })
  n0 = (await desk.ev(`window.bridge.getChat('a-coder')`)).messages.length
  await H.call('chat_send', { channel: ta.ref, text: '@Coder 第一句是什么' })
  const followA = await roundIn(chA, n0)
  const ansA = followA?.at(-1)?.content ?? ''
  check('3 在 T-a 的任务线里追问：回到 T-a 的会话（它记得的第一句是 T-a 的派活通知），看不到 T-b 的事；会话还是原来那个',
    ansA.includes(TA) && !ansA.includes(TB) && sidOf(chA) === sA && !/没能接上/.test(followA?.at(-1)?.error ?? ''), { ansA, sidNow: sidOf(chA), sA, followA })
  const acpFile = acpState()
  const sessions = JSON.parse(fs.readFileSync(path.join(data, 'acp', 'work', 'a-coder', 'acp-e2e-sessions.json'), 'utf8'))
  const sess = sessions[sidOf('default')]
  check('3 会话表存进对话文件；代理连的是 Coder 自己的 MCP 地址和 token（带 X-WB-Acp）；Claude 的锁死选项带上了（tools: []、只放行工作台）',
    !!sess && sess.mcp?.[0]?.url === `http://127.0.0.1:${PORT}/mcp` && sess.mcp[0].headers?.[0]?.value === `Bearer ${TOKENS.c}` && sess.mcp[0].headers?.some((h) => h.name === 'X-WB-Acp' && h.value === '1') && J(sess.meta?.claudeCode?.options?.tools) === '[]' && J(sess.meta?.claudeCode?.options?.allowedTools) === J(['mcp__workbench']),
    { acpFile, sess })
  // 对话页上：属于任务线的那几轮标着「任务线：…」
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'chat'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-chat-agent="a-coder"]')`), 80)
  await desk.ev(`document.querySelector('[data-chat-agent="a-coder"]').click()`)
  const tags = await waitFor(async () => { const t = await desk.ev(`[...document.querySelectorAll('main [data-chat-thread]')].map((e) => e.innerText.trim())`); return Array.isArray(t) && t.length >= 3 ? t : null }, 40)
  check('3 对话页：任务线的那几轮标着「任务线：项目 / T-x 标题」（T-a 两轮、T-b 一轮），默认会话的不标', !!tags && tags.filter((x) => x.includes(TA)).length === 2 && tags.filter((x) => x.includes(TB)).length === 1 && tags.every((x) => x.startsWith('任务线：')), tags)
  await shot('acp-chat-threads.png')
  // 回到群聊页（后面几步要用群聊的输入框和「停下」）
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'overview'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`), 80)
  await sleep(800)
  await desk.ev(`(() => { const r = [...document.querySelectorAll('aside div.cursor-pointer')].find((x) => x.offsetParent !== null && x.innerText.trim().startsWith('群聊')); r?.click(); return !!r })()`)
  await waitFor(() => desk.ev(`!!document.getElementById('group-composer')`), 40)
  const evs = await desk.ev(`window.bridge.getEvents()`)
  const mine = (Array.isArray(evs) ? evs : []).filter((e) => e.agentId === 'a-coder')
  check('3 它调工作台工具的过程进了活动（和外部 AI 一样经 MCP，记在 Coder 名下：chat_send、chat_read）', mine.some((e) => e.tool === 'chat_send') && mine.some((e) => e.tool === 'chat_read'), { n: mine.length, tools: [...new Set(mine.map((e) => e.tool))] })

  // ===== 4. 它想用自带工具写文件：被拒绝，文件没写出来，对话里看得到 =====
  await desk.ev(`window.bridge.sendChat('a-coder', '写自带文件')`)
  await waitFor(async () => (await desk.ev(`window.bridge.getChat('a-coder')`))?.status !== 'running', 60)
  const chat2 = await desk.ev(`window.bridge.getChat('a-coder')`)
  const native = chat2.messages.at(-1)
  check('4 自带的写文件被工作台拒绝：工作目录里没有 native.txt，对话里那张卡片写着「工作台拒绝了」', !fs.existsSync(path.join(data, 'acp', 'work', 'a-coder', 'native.txt')) && native?.toolCalls?.[0]?.status === 'error' && /工作台拒绝了/.test(native.toolCalls[0].result ?? '') && /被拒绝了/.test(native.content), native)

  // ===== 5. 群里「停下」：只停它这一轮，进程还在，接着聊同一个会话 =====
  await say('@Coder 跑一会儿')
  const stopBtn = await waitFor(() => desk.ev(`!!document.querySelector('main [data-live-stop="a-coder"]')`), 80)
  const liveRow = await desk.ev(`(() => { const r = document.querySelector('main [data-live-agent="a-coder"]'); return r ? { kind: r.getAttribute('data-live-kind'), text: r.querySelector('[data-live-text]')?.innerText ?? '', spin: !!r.querySelector('svg.animate-spin') } : null })()`)
  check('5 它在跑的时候，群聊底下它那一行写「正在回复」（在转圈），有「停下」', stopBtn === true && liveRow?.text === '正在回复' && liveRow.spin === true, { liveRow, live: await desk.ev(`document.querySelector('main [data-chat-live]')?.innerText ?? '(no live strip)'`) })
  await shot('acp-group-running.png')
  // 等它吐出几个数字再停（太早停的话「已经吐出来的留着」看不出来）
  await waitFor(async () => ((await desk.ev(`window.bridge.getChat('a-coder')`))?.messages?.at(-1)?.content ?? '').split(' ').length > 4, 60, 100)
  const t0 = Date.now()
  await desk.ev(`document.querySelector('main [data-live-stop="a-coder"]')?.click()`)
  const stopped = await waitFor(async () => (await desk.ev(`window.bridge.getChat('a-coder')`))?.status !== 'running', 60, 100)
  const took = Date.now() - t0
  const chat3 = await desk.ev(`window.bridge.getChat('a-coder')`)
  check('5 点「停下」：几秒内停下，这一轮标「已停止」；已经吐出来的数字留着', !!stopped && took < 8000 && /已停止|停下/.test(chat3.messages.at(-1)?.error ?? '') && /\d+ \d+ /.test(chat3.messages.at(-1)?.content ?? ''), { took, last: chat3.messages.at(-1) })
  await desk.ev(`window.bridge.sendChat('a-coder', '第一句是什么')`)
  await waitFor(async () => (await desk.ev(`window.bridge.getChat('a-coder')`))?.status !== 'running', 60)
  const chat4 = await desk.ev(`window.bridge.getChat('a-coder')`)
  check('5 停下以后接着聊：还是同一个会话（它记得第一句是那条【通知】）', /第一句：/.test(chat4.messages.at(-1)?.content ?? '') && !/没能接上/.test(chat4.messages.at(-1)?.error ?? ''), chat4.messages.at(-1))

  // ===== 6. 重启工作台：各条线都续上原会话，不悄悄重发 =====
  const sidBefore = sidOf('default')
  const sidBBefore = sidOf(chB)
  await H.close()
  desk.close()
  await stopApp(app)
  CDP = await freePort()
  app = startApp(PORT, CDP)
  up = false
  for (let i = 0; i < 160 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  desk = await cdp(CDP)
  await waitFor(() => desk.ev(`!!window.bridge`), 80)
  const before = (await desk.ev(`window.bridge.getChat('a-coder')`)).messages.length
  await desk.ev(`window.bridge.sendChat('a-coder', '第一句是什么')`)
  await waitFor(async () => (await desk.ev(`window.bridge.getChat('a-coder')`))?.status !== 'running', 80)
  const chat5 = await desk.ev(`window.bridge.getChat('a-coder')`)
  const sidAfter = sidOf('default')
  check('6 重启工作台后：对话还在，对话页直接说的续的是原来的默认会话（session/load），只多了这一问一答', sidAfter === sidBefore && chat5.messages.length === before + 2 && /第一句：/.test(chat5.messages.at(-1)?.content ?? '') && !/没能接上/.test(chat5.messages.at(-1)?.error ?? ''), { sidBefore, sidAfter, before, after: chat5.messages.length, last: chat5.messages.at(-1) })
  const H2 = await connect(TOKENS.h, PORT)
  await H2.call('whoami')
  const n6 = chat5.messages.length
  await H2.call('chat_send', { channel: tb.ref, text: '@Coder 第一句是什么' })
  const followB = await roundIn(chB, n6)
  const ansB = followB?.at(-1)?.content ?? ''
  check('6 重启后在 T-b 的任务线里追问：续上的是 T-b 原来的会话（记得 T-b 的派活通知，不知道 T-a）', ansB.includes(TB) && !ansB.includes(TA) && sidOf(chB) === sidBBefore && !/没能接上/.test(followB?.at(-1)?.error ?? ''), { ansB, sidBBefore, sidBNow: sidOf(chB), followB })
  await H2.close()

  // ===== 7. 清空对话：下次是新会话；解除绑定：代理进程不再留着 =====
  // 前面换过好几次代理进程（配置变了、停下、重启）：旧进程开的 MCP 会话都关掉了，不会提醒「同一身份还有另一条连接」
  const msgsNow = (await desk.ev(`window.bridge.getChat('a-coder')`)).messages
  const dupes = msgsNow.flatMap((m, i) => (m.toolCalls ?? []).filter((c) => /同一身份/.test(c.result ?? '')).map((c) => ({ i, ts: m.ts, tool: c.name, line: (c.result.match(/- \[同一身份\][^\n]*/) ?? [''])[0].slice(0, 160) })))
  const sessionsNow = await desk.ev(`window.bridge.listAgentSessions('a-coder')`)
  check('7 换过代理进程、开过几条线的会话以后：没有「同一身份还有另一条连接」的提醒；这个身份的连接最多每条线一条', !dupes.length && (!Array.isArray(sessionsNow) || sessionsNow.length <= 2), { dupes, sessionsNow })
  await desk.ev(`window.bridge.clearChat('a-coder')`)
  check('7 清空对话后不再记着原会话', !fs.existsSync(path.join(data, 'chats', 'a-coder.json')), fs.existsSync(path.join(data, 'chats', 'a-coder.json')) ? fs.readFileSync(path.join(data, 'chats', 'a-coder.json'), 'utf8').slice(0, 200) : '')
  desk.close()
  await stopApp(app)
}

main()
  .catch((e) => check('script ran', false, e.stack ?? String(e)))
  .finally(async () => {
    if (appPid) spawn('taskkill', ['/PID', String(appPid), '/T', '/F'], { stdio: 'ignore' })
    await sleep(2500)
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }) } catch { /* leftover temp */ }
    console.log(`\nPASS ${pass}, FAIL ${fail}`)
    process.exit(fail ? 1 : 0)
  })
