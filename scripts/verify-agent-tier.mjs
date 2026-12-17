// 工具范围三档（Agent.lite：不设 = 全部工具，true = 只给文件和终端，'chat' = 只群聊）：
// 团队页三选一真的改了配置；换一档，连着的 AI 被断开，带旧会话回来拿到那一档的工具；
// 只群聊档读不了文件、跑不了命令、不能靠 chat_send 的图片路径读本机文件，群聊照常。
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-agent-tier.mjs <out dir> [screenshot dir]
// Isolated: temp data dir, random port, no tunnel. Kills only the Electron tree it started.
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const OUT = path.resolve(process.argv[2] ?? 'out')
const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null
const electronPath = createRequire(import.meta.url)('electron')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
let pass = 0, fail = 0
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900)}`) }
const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/

async function cdp(port, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page')
      if (page) {
        const sock = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((r) => sock.addEventListener('open', r, { once: true }))
        let id = 0; const pending = new Map()
        sock.addEventListener('message', (e) => { const m = JSON.parse(String(e.data)); if (m.id && pending.has(m.id)) pending.get(m.id)(m) })
        const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, (m) => resolve(m.result ?? m.error)); sock.send(JSON.stringify({ id: i, method, params })) })
        const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r?.exceptionDetails ? { __error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text } : r?.result?.value }
        return { send, ev }
      }
    } catch { /* not yet */ }
    await sleep(250)
  }
  return null
}

/** 只群聊档的白名单；和 src/core 里的对不上，2f 会报出来 */
const CHAT_TOOLS = ['chat_channels', 'chat_image', 'chat_read', 'chat_send', 'chat_wait', 'team_list', 'wait_for_resume', 'whoami']
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vtier-'))
const ws = path.join(base, 'proj'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [ws, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(ws, 'keep.txt'), 'line one\n')
fs.writeFileSync(path.join(ws, 'pic.png'), PNG_1PX)
const TOKEN = 'wb_vtier_aaaaaaaaaaaaaaaaaaaa', PEER_TOKEN = 'wb_vtier_bbbbbbbbbbbbbbbbbbbb'
/** 临时目录的名字：返回内容里出现它，就是把本机路径带出来了 */
const MARK = path.basename(base)
let appPid

async function main() {
  const PORT = await freePort(), CDP = await freePort()
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ workspaces: [{ id: 'w_tier0001', name: 'proj', root: ws }], activeWorkspaceId: 'w_tier0001', host: '127.0.0.1', port: PORT, roles: [],
    agents: [{ id: 'a-lun', name: 'Lun', color: '#60a5fa', token: TOKEN, createdAt: Date.now() }, { id: 'a-peer', name: 'Peer', color: '#f97316', token: PEER_TOKEN, createdAt: Date.now() }] }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, WB_EXIT_PROBE_URL: 'off', ELECTRON_RENDERER_URL: '' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  const desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page in the desktop window')
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await desk.send('Page.captureScreenshot', { format: 'png' }); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }
  const waitFor = async (fn, tries = 40, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v && !v.__error) return v; await sleep(gap) } return v }

  const connect = async (name, token) => { const x = new Client({ name, version: '1' }); await x.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return x }
  const c = await connect('vtier', TOKEN)
  const peer = await connect('vtier-peer', PEER_TOKEN)
  const names = async () => (await c.listTools()).tools.map((t) => t.name)
  // 工具不在清单里时 SDK 直接抛错；两种都算「调不了」
  const call = async (client, name, args = {}) => { try { const r = await client.callTool({ name, arguments: args }); return { isError: !!r.isError, text: JSON.stringify(r.content ?? '') } } catch (e) { return { isError: true, thrown: true, text: String(e?.message ?? e) } } }
  // 读这个身份的未读消息（读完标已读）；返回消息数组，读不了返回 null
  const unread = async (client) => { try { const r = await client.callTool({ name: 'chat_read', arguments: { limit: 50 } }); if (r.isError) return null; return JSON.parse(r.content.find((b) => b.type === 'text').text).messages ?? [] } catch { return null } }
  const has = (msgs, text) => (Array.isArray(msgs) ? msgs.find((m) => String(m.text ?? '').includes(text)) : undefined)
  const liteIs = (cond) => waitFor(() => desk.ev(`window.bridge.getState().then((s) => { const l = s.agents.find((a) => a.id === 'a-lun')?.lite; return ${cond} })`), 40)
  const pick = (tier) => desk.ev(`document.querySelector('[data-agent-tools="${tier}"] input').click()`)
  const sessions = () => desk.ev(`window.bridge.listAgentSessions('a-lun').then((s) => s.length)`)

  // 0 一开始是完整档；带本机图片路径的消息发得出去（后面只群聊档被拒绝才有意义）
  const before = await names()
  check('0a 一开始是完整清单（50 个以上）', before.length > 50, before.length)
  const fullImg = await call(c, 'chat_send', { text: 'tier-full-image-001', images: [{ path: 'pic.png' }] })
  const seen0 = has(await unread(peer), 'tier-full-image-001')
  check('0b 对照：完整档带本机图片路径能发，对方读到带图的那条', !fullImg.isError && (seen0?.attachments?.length ?? 0) === 1, { fullImg, seen0 })

  // 1 团队页：选中 Lun，「工具范围」三档都在，默认是全部工具
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'team'), location.reload(), 1)`)
  const listed = await waitFor(() => desk.ev(`(() => { const el = [...document.querySelectorAll('div.cursor-pointer')].find((d) => d.innerText.split('\\n').map((s) => s.trim()).includes('Lun')); if (!el) return false; el.click(); return true })()`), 60, 250)
  check('1a 团队页列出 Lun 并能选中', listed === true, listed)
  const opts = await waitFor(() => desk.ev(`(() => { const ls = [...document.querySelectorAll('[data-agent-tools]')]; return ls.length ? ls.map((l) => ({ id: l.getAttribute('data-agent-tools'), checked: l.querySelector('input').checked, text: l.innerText })) : null })()`), 40)
  const warned = await desk.ev(`document.body.innerText.includes('换到「只群聊」时，它正在跑的命令会被停掉')`)
  check('1c 页面上写明了换到「只群聊」会停掉它正在跑的命令', warned === true, warned)
  check('1b 详情页「工具范围」有四档（全部 / 按需加载 / 文件和终端 / 只群聊），默认选的是「全部工具」', Array.isArray(opts) && opts.map((o) => o.id).join() === 'full,lazy,lite,chat' && opts.filter((o) => o.checked).map((o) => o.id).join() === 'full' && /18 个工具/.test(opts[1].text) && /16 个工具/.test(opts[2].text) && new RegExp(`${CHAT_TOOLS.length} 个工具`).test(opts[3].text), opts)

  // 2 选「只群聊」
  await pick('chat')
  const chatOn = await liteIs(`l === 'chat'`)
  check("2a 选「只群聊」后配置里 lite 是 'chat'", chatOn === true, chatOn)
  const marks = await waitFor(() => desk.ev(`(() => { const o = document.querySelector('[data-agent-tools="chat"]'); const s = document.querySelector('[data-agent-tier-summary]'); return o?.innerText.includes('当前') ? { tier: s?.getAttribute('data-agent-tier-summary'), summary: s?.innerText, chip: document.querySelector('[data-agent-tier]')?.innerText ?? null, chipTier: document.querySelector('[data-agent-tier]')?.getAttribute('data-agent-tier') ?? null, machineOff: document.querySelector('[data-agent-machine] input')?.disabled } : null })()`), 20)
  check('2b 「只群聊」标着「当前」，上面那段权限说明换成了只群聊', marks && marks.tier === 'chat' && /只能在群里收发消息/.test(marks.summary ?? ''), marks)
  check('2c 团队列表里 Lun 后面标了「只群聊」', marks && marks.chip === '只群聊' && marks.chipTier === 'chat', marks)
  check('2d 「整台电脑」开关在这一档点不了', marks && marks.machineOff === true, marks)
  await desk.ev(`document.querySelector('[data-agent-tools="lite"]').scrollIntoView({ block: 'center' })`)
  await sleep(300)
  await shot('tier-chat.png')
  const gone = await sessions()
  check('2e 这个身份原来的会话被断开', gone === 0, gone)
  const chatTools = (await names()).sort()
  check(`2f 原来的客户端接着用，拿到的正好是 ${CHAT_TOOLS.length} 个群聊工具`, chatTools.join() === [...CHAT_TOOLS].sort().join(), chatTools)
  const rf = await call(c, 'read_file', { path: 'keep.txt' })
  check('2g 只群聊档读不了文件', rf.isError && !rf.text.includes('line one'), rf)
  const rc = await call(c, 'run_command', { command: 'echo tier-ran > ran.txt' })
  await sleep(600)
  check('2h 只群聊档跑不了命令', rc.isError && !fs.existsSync(path.join(ws, 'ran.txt')), rc)
  const wf = await call(c, 'write_file', { path: 'made-by-chat.txt', content: 'x\n' })
  check('2i 只群聊档写不了文件', wf.isError && !fs.existsSync(path.join(ws, 'made-by-chat.txt')), wf)
  const img = await call(c, 'chat_send', { text: 'tier-image-456', images: [{ path: 'pic.png' }] })
  const say = await call(c, 'chat_send', { text: 'tier-hello-123' })
  const peerGot = await unread(peer)
  check('2j chat_send 带本机图片路径被拒绝，对方没收到这条', img.isError && Array.isArray(peerGot) && !has(peerGot, 'tier-image-456'), { img, n: peerGot?.length })
  await call(peer, 'chat_send', { text: 'tier-reply-789', images: [{ path: 'pic.png' }] })
  const lunGot = await unread(c)
  const reply = has(lunGot, 'tier-reply-789')
  check('2k 群聊照常：它发的对方读得到，对方回的它也读得到', !say.isError && !!has(peerGot, 'tier-hello-123') && !!reply, { say, peer: peerGot?.length, lun: lunGot?.length })
  const attId = reply?.attachments?.[0]?.id
  const pic = attId ? await call(c, 'chat_image', { id: attId }) : { isError: true, text: 'no attachment id in chat_read' }
  check('2l 群里别人发的图它看得了（chat_image）', !pic.isError, { attId, text: pic.text.slice(0, 200) })
  const who = await call(c, 'whoami'), team = await call(c, 'team_list')
  check('2m whoami、team_list 能用，返回里没有项目文件夹的本机路径', !who.isError && !team.isError && who.text.includes('Lun') && team.text.includes('Peer') && !who.text.includes(MARK) && !team.text.includes(MARK), { who: who.text.slice(0, 400), team: team.text.slice(0, 300) })

  // 3 只群聊档的新连接：开场说明是短的
  const c2 = await connect('vtier2', TOKEN)
  const ins = c2.getInstructions() ?? ''
  check('3 只群聊档新连接的开场说明是短的（3000 字以内），不带项目文件夹路径', ins.length > 0 && ins.length < 3000 && !ins.includes(MARK), { len: ins.length, head: ins.slice(0, 300) })
  await c2.close()

  // 4 换到「只给文件和终端工具」：又断开一次，拿到 16 个
  await pick('lite')
  const liteOn = await liteIs('l === true')
  const gone2 = await sessions()
  check('4a 换到「只给文件和终端工具」：配置里 lite=true，会话又被断开', liteOn === true && gone2 === 0, { liteOn, gone2 })
  const liteTools = await names()
  const machineBack = await desk.ev(`document.querySelector('[data-agent-machine] input')?.disabled === false`)
  check('4b 拿到 16 个工具，「整台电脑」开关又能点', liteTools.length === 16 && machineBack === true, { n: liteTools.length, machineBack })

  // 5 选回「全部工具」
  await pick('full')
  const off = await liteIs('!l')
  const chipGone = await waitFor(() => desk.ev(`!document.querySelector('[data-agent-tier]')`), 20)
  check('5a 选回「全部工具」：配置里没有 lite，名字后面的小标没了', off === true && chipGone === true, { off, chipGone })
  const after = await names()
  check('5b 拿回完整清单', after.length === before.length, after.length)
  await peer.close().catch(() => {})
  await c.close()
}

try {
  await main()
} catch (e) {
  fail++
  console.log('FAIL  ' + (e?.stack ?? e))
} finally {
  if (appPid) { try { execFileSync('taskkill', ['/PID', String(appPid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* gone */ } }
  await sleep(800)
  try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }) } catch { /* locked; temp */ }
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
