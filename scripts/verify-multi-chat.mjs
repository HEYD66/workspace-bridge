// Several group chats in one project: the always-visible plus, the 新建群聊 dialog (pick who joins), 另起一个群 (first message + archive the old chat).
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-multi-chat.mjs <out dir> [screenshot dir]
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
const electronPath = createRequire(import.meta.url)('electron')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
let pass = 0, fail = 0
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900)}`) }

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

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vmc-'))
const wsA = path.join(base, 'alpha'), wsB = path.join(base, 'beta'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, wsB, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(wsA, 'keep.txt'), 'line one\n')
const TOKENS = { a: 'wb_vmc_aaaaaaaaaaaaaaaaaaaaaa', b: 'wb_vmc_bbbbbbbbbbbbbbbbbbbbbb', c: 'wb_vmc_cccccccccccccccccccccc', d: 'wb_vmc_dddddddddddddddddddddd' }
let appPid

async function connect(token, port) {
  const c = new Client({ name: 'vcm', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 60000 })
    const parts = (r.content ?? []).filter((p) => p.type === 'text').map((p) => p.text)
    const body = parts.find((t) => !t.startsWith('【通知】')) ?? ''
    let d; try { d = JSON.parse(body) } catch { d = body }
    return { isError: Boolean(r.isError), data: d, raw: body, notices: parts.filter((t) => t.startsWith('【通知】')).join('\n') }
  }
  return { call, close: () => c.close() }
}

async function main() {
  const PORT = await freePort(), CDP = await freePort()
  // beta is the active workspace; everything below happens in alpha, so the explicit-workspace paths are the ones tested
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ workspaces: [{ id: 'w_aaaa0001', name: 'alpha-proj', root: wsA }, { id: 'w_bbbb0002', name: 'beta-proj', root: wsB }], activeWorkspaceId: 'w_bbbb0002', host: '127.0.0.1', port: PORT, roles: [],
    agents: [{ id: 'a-1', name: 'Alice', color: '#60a5fa', token: TOKENS.a, createdAt: Date.now() }, { id: 'a-2', name: 'Bob', color: '#f472b6', token: TOKENS.b, createdAt: Date.now() },
      { id: 'a-3', name: 'Carol', color: '#34d399', token: TOKENS.c, createdAt: Date.now() }, { id: 'a-4', name: 'Dave', color: '#fbbf24', token: TOKENS.d, createdAt: Date.now() }] }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, ELECTRON_RENDERER_URL: '' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  const desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page in the desktop window')
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await desk.send('Page.captureScreenshot', { format: 'png' }); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }
  const A = await connect(TOKENS.a, PORT), B = await connect(TOKENS.b, PORT), C = await connect(TOKENS.c, PORT)
  for (const x of [A, B, C]) await x.call('whoami')
  const st0 = await desk.ev(`window.bridge.getState().then((s) => ({ active: s.activeWorkspaceId, ws: s.workspaces.map((w) => [w.id, w.name, w.kind ?? null]), ch: s.chat.channels.map((c) => [c.id, c.name]) }))`)
  const ALPHA = st0.ws.find((w) => w[1] === 'alpha-proj')[0], BETA = st0.ws.find((w) => w[1] === 'beta-proj')[0]
  const CH = `ws:${ALPHA}`
  console.log(`alpha ${ALPHA} beta ${BETA} active ${st0.active}\n`)
  void BETA
  const active = () => desk.ev(`window.bridge.getState().then((s) => s.activeWorkspaceId)`)
  const side = () => desk.ev(`document.querySelector('aside')?.innerText ?? ''`)
  const mainText = () => desk.ev(`document.querySelector('main')?.innerText ?? ''`)
  // click the first visible row in a side panel that contains the label (other panels stay mounted but hidden, so skip those)
  const clickSide = (label, nth = 0) => desk.ev(`(() => { const rows = [...document.querySelectorAll('aside div.cursor-pointer')].filter((x) => x.offsetParent !== null && x.innerText.includes(${JSON.stringify(label)})); const r = rows[${nth}]; if (!r) return false; r.click(); return true })()`)

  const chans = () => desk.ev(`window.bridge.getState().then((s) => s.chat.channels.map((c) => ({ id: c.id, name: c.name, ws: c.workspaceId ?? null, title: c.thread?.title ?? null, archived: c.thread?.archived === true, lastTs: c.lastTs, floor: c.floor ?? 0, unread: c.unread })))`)
  const threadsOf = async (ws) => (await chans()).filter((c) => c.title !== null && c.ws === ws)
  const rowJs = (label) => `[...document.querySelectorAll('aside div.cursor-pointer')].filter((x) => x.offsetParent !== null && x.innerText.includes(${JSON.stringify(label)}))[0]`
  const ctxOn = (label) => desk.ev(`(() => { const r = ${rowJs(label)}; if (!r) return false; const b = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 20, clientY: b.top + 5 })); return true })()`)
  const menuItems = () => desk.ev(`[...document.querySelectorAll('[role=menuitem]')].map((x) => x.innerText.trim())`)
  const clickMenu = (start) => desk.ev(`(() => { const m = [...document.querySelectorAll('[role=menuitem]')].find((x) => x.innerText.trim().startsWith(${JSON.stringify(start)})); if (!m) return false; m.click(); return true })()`)
  const typeInto = (aria, value) => desk.ev(`(() => { const i = document.querySelector('aside input[aria-label=${JSON.stringify(aria)}]'); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true })()`)
  const clickBtn = (title) => desk.ev(`(() => { const b = document.querySelector('aside button[title=${JSON.stringify(title)}]'); if (!b) return false; b.click(); return true })()`)
  const waitFor = async (fn, tries = 30, gap = 300) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v) return v; await sleep(gap) } return v }
  const idsOf = async (x) => { const r = await x.call('chat_channels'); return Array.isArray(r.data) ? r.data : [] }
  const findDeleted = () => { const out = []; const walk = (d, depth) => { if (depth > 4) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name === 'deleted') out.push(...fs.readdirSync(p).map((n) => path.join(p, n))); else walk(p, depth + 1) } } }; walk(data, 0); return out }


  // ----- helpers for the dialog (components/NewGroupChatDialog) -----
  const dlg = () => desk.ev(`(() => { const d = document.querySelector('[data-new-group-chat]'); if (!d) return null; const opt = [...d.querySelectorAll('[data-ngc-option]')].map((x) => [x.getAttribute('data-ngc-option'), x.getAttribute('aria-checked') === 'true']); const arch = d.querySelector('[data-ngc-archive]'); const sub = d.querySelector('[data-ngc-submit]'); return { kind: d.getAttribute('data-new-group-chat'), title: d.querySelector('[data-ngc-title]')?.value ?? null, count: d.querySelector('[data-ngc-count]')?.innerText.trim() ?? null, opt, first: d.querySelector('[data-ngc-first]') ? true : false, archive: arch ? { disabled: arch.getAttribute('aria-disabled') === 'true', checked: arch.getAttribute('aria-checked') === 'true', text: arch.innerText } : null, submit: sub ? { disabled: sub.disabled, text: sub.innerText.trim() } : null, error: d.querySelector('[data-ngc-error]')?.innerText ?? null, text: d.innerText } })()`)
  const setValue = (sel, value, proto) => desk.ev(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); if (!i) return false; Object.getOwnPropertyDescriptor(${proto}.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const setTitle = (v) => setValue('[data-new-group-chat] [data-ngc-title]', v, 'HTMLInputElement')
  const setFirst = (v) => setValue('[data-new-group-chat] [data-ngc-first]', v, 'HTMLTextAreaElement')
  const click = (sel) => desk.ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true })()`)
  const toggle = (agentId) => click(`[data-new-group-chat] [data-ngc-option="${agentId}"]`)
  const picked = (d) => (d?.opt ?? []).filter((o) => o[1]).map((o) => o[0]).sort()
  const info = (id) => desk.ev(`window.bridge.getState().then((s) => { const c = s.chat.channels.find((x) => x.id === ${JSON.stringify(id)}); return c ? { id: c.id, title: c.thread?.title ?? null, archived: c.thread?.archived === true, partIds: c.partIds ?? null, leadId: c.leadId ?? null } : null })`)
  const listMsgs = (ch) => desk.ev(`window.bridge.listGroupChat({ channel: ${JSON.stringify(ch)}, limit: 20 }).then((l) => l.map((m) => ({ seq: m.seq, from: m.from.kind === 'user' ? 'user' : m.from.id, text: m.text })))`)
  const seen = async (x, ch) => { const r = await x.call('chat_read', { channel: ch, limit: 20, mark_read: false }); return r.isError || !r.data || !Array.isArray(r.data.messages) ? { error: r.raw.slice(0, 200) } : { texts: r.data.messages.map((m) => m.text) } }
  const unreadOf = async (x) => { const l = await idsOf(x); return Object.fromEntries(l.map((c) => [c.id, c.unread ?? 0])) }

  // ===== 0. the main chat of alpha has two of the four AIs picked (like the user's project: 3 of 13) =====
  await desk.ev(`window.bridge.setGroupChatParticipants(${JSON.stringify(CH)}, ['a-1', 'a-2'])`)
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'overview'), localStorage.setItem('wb.projects.expanded', JSON.stringify([${JSON.stringify(ALPHA)}])), location.reload(), 1)`)
  let s = ''
  for (let i = 0; i < 60; i++) { await sleep(500); s = await side().catch(() => ''); if (typeof s === 'string' && s.includes('alpha-proj') && s.includes('最近')) break }
  if (!(await desk.ev(`!!document.querySelector('[data-new-group-chat-button]')`))) { await clickSide('alpha-proj'); await sleep(500) }
  check('0 the main chat has Alice and Bob picked', JSON.stringify((await info(CH))?.partIds) === JSON.stringify(['a-1', 'a-2']), await info(CH))

  // ===== 1. the plus is always there: no hover needed =====
  const plus = await desk.ev(`(() => { const b = document.querySelector('[data-new-group-chat-button=${JSON.stringify(ALPHA)}]'); if (!b) return null; const r = b.getBoundingClientRect(); const cs = getComputedStyle(b); return { w: Math.round(r.width), h: Math.round(r.height), visible: b.offsetParent !== null && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.5, title: b.title } })()`)
  check('1 the main chat row of alpha carries a visible plus (not a hover-only button)', plus && plus.visible && plus.w >= 16 && plus.title === '在「alpha-proj」里新建一个群聊', plus)
  await shot('multi-chat-1-sidebar-plus.png')

  // ===== 2. the plus opens 新建群聊 with the current chat's AIs ticked, not all four =====
  await click(`[data-new-group-chat-button=${JSON.stringify(ALPHA)}]`)
  let d = await waitFor(dlg)
  check('2 the dialog opens as 新建群聊 with Alice and Bob ticked out of four', d?.kind === 'new' && JSON.stringify(picked(d)) === JSON.stringify(['a-1', 'a-2']) && d.opt.length === 4 && /2\/4/.test(d.count ?? '') && d.first === false && d.archive === null && d.submit?.text === '建群', d)
  await shot('multi-chat-2-new-dialog.png')
  await desk.ev(`(() => { const b = [...document.querySelectorAll('[data-new-group-chat] button')].find((x) => x.innerText.trim() === '全不选'); b?.click(); return !!b })()`)
  await sleep(200)
  d = await dlg()
  check('2 全不选: nobody ticked, 建群 is disabled and the hint asks for at least one', picked(d).length === 0 && d?.submit?.disabled === true && d.text.includes('至少勾一个'), d)
  await desk.ev(`(() => { const b = [...document.querySelectorAll('[data-new-group-chat] button')].find((x) => x.innerText.trim() === '和当前群一样'); b?.click(); return !!b })()`)
  await sleep(200)
  check('2 和当前群一样 puts Alice and Bob back', JSON.stringify(picked(await dlg())) === JSON.stringify(['a-1', 'a-2']), await dlg())

  // ===== 3. untick Bob, name it, create: the new chat has exactly Alice, the main chat is untouched =====
  await toggle('a-2')
  await setTitle('界面走查')
  await sleep(200)
  const before = { b: await unreadOf(B), c: await unreadOf(C) }
  await click('[data-new-group-chat] [data-ngc-submit]')
  const made = await waitFor(async () => (await threadsOf(ALPHA)).find((c) => c.title === '界面走查'))
  const TH = made?.id
  await sleep(600)
  check('3 a chat called 界面走查 exists in alpha with only Alice in it', !!TH && JSON.stringify((await info(TH))?.partIds) === JSON.stringify(['a-1']), [made, TH && await info(TH)])
  check('3 the dialog closed and the main area shows the new chat', (await dlg()) === null && String(await mainText()).includes('界面走查'), [await dlg(), String(await mainText()).slice(0, 200)])
  check('3 the main chat still has Alice and Bob', JSON.stringify((await info(CH))?.partIds) === JSON.stringify(['a-1', 'a-2']), await info(CH))
  check('3 the new chat starts empty', JSON.stringify(await listMsgs(TH)) === '[]', await listMsgs(TH))

  // ===== 4. who receives: a message in the new chat reaches Alice only; Bob's and Carol's unread do not move =====
  await desk.ev(`window.bridge.sendGroupChat({ channel: ${JSON.stringify(TH)}, text: '只给界面走查的人看' })`)
  await sleep(600)
  const sa = await seen(A, TH), sb = await seen(B, TH), sc = await seen(C, TH)
  check('4 Alice reads the message', Array.isArray(sa.texts) && sa.texts.includes('只给界面走查的人看'), sa)
  check('4 Bob (in the main chat, not in this one) gets nothing from it', !(sb.texts ?? []).includes('只给界面走查的人看'), sb)
  check('4 Carol (in neither) gets nothing from it', !(sc.texts ?? []).includes('只给界面走查的人看'), sc)
  const after = { b: await unreadOf(B), c: await unreadOf(C) }
  const total = (o) => Object.values(o).reduce((a, n) => a + n, 0)
  check('4 unread counts of Bob and Carol did not grow', total(after.b) === total(before.b) && total(after.c) === total(before.c), [before, after])

  // ===== 5. 另起一个群 from the new chat: same dialog + first message + archive the old one =====
  const so = await desk.ev(`(() => { const b = document.querySelector('[data-start-over]'); return b ? { text: b.innerText.trim(), visible: b.offsetParent !== null } : null })()`)
  check('5 the header of an extra chat has 另起一个群', so?.visible === true && so.text.includes('另起一个群'), so)
  await click('[data-start-over]')
  d = await waitFor(dlg)
  check('5 it opens as 另起 with the name 界面走查 2, Alice ticked, a first-message box and an enabled archive option', d?.kind === 'start-over' && d.title === '界面走查 2' && JSON.stringify(picked(d)) === JSON.stringify(['a-1']) && d.first === true && d.archive?.disabled === false && d.archive.checked === false && d.submit?.text === '另起', d)
  await setFirst('上一个群的结论：加号一直显示。\n待办：改侧栏。')
  await click('[data-new-group-chat] [data-ngc-archive]')
  await sleep(200)
  await shot('multi-chat-3-start-over-dialog.png')
  await click('[data-new-group-chat] [data-ngc-submit]')
  const made2 = await waitFor(async () => (await threadsOf(ALPHA)).find((c) => c.title === '界面走查 2'))
  const TH2 = made2?.id
  await sleep(800)
  const msgs2 = TH2 ? await listMsgs(TH2) : []
  check('5 界面走查 2 exists with Alice only, and its first message is the text the user wrote', !!TH2 && JSON.stringify((await info(TH2))?.partIds) === JSON.stringify(['a-1']) && msgs2.length === 1 && msgs2[0].from === 'user' && msgs2[0].text.startsWith('上一个群的结论'), [made2, msgs2])
  check('5 the old chat is archived, its message is still there', (await info(TH))?.archived === true && (await listMsgs(TH)).some((m) => m.text === '只给界面走查的人看'), [await info(TH), await listMsgs(TH)])
  check('5 the main area moved to the new chat', String(await mainText()).includes('界面走查 2'), String(await mainText()).slice(0, 200))
  const sa2 = await seen(A, TH2), sb2 = await seen(B, TH2)
  check('5 Alice gets the first message; Bob does not', (sa2.texts ?? []).some((t) => t.startsWith('上一个群的结论')) && !(sb2.texts ?? []).some((t) => t.startsWith('上一个群的结论')), [sa2, sb2])
  s = await side()
  await shot('multi-chat-4-after.png')

  // ===== 6. from the main chat the archive option is greyed out, and says why =====
  await clickSide('群聊')
  await sleep(600)
  await click('[data-start-over]')
  d = await waitFor(dlg)
  check('6 另起 from the main chat: Alice and Bob ticked, archive greyed out with the reason', d?.kind === 'start-over' && JSON.stringify(picked(d)) === JSON.stringify(['a-1', 'a-2']) && d.archive?.disabled === true && d.archive.text.includes('常驻'), d)
  await shot('multi-chat-5-start-over-main.png')
  await click('[data-new-group-chat] [data-ngc-archive]')
  await sleep(150)
  check('6 clicking the greyed option does nothing', (await dlg())?.archive?.checked === false, await dlg())
  await desk.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await sleep(300)
  check('6 Esc closes the dialog without creating anything', (await dlg()) === null && (await threadsOf(ALPHA)).length === 2, [await dlg(), await threadsOf(ALPHA)])

  // ===== 7. no 另起 in the lobby =====
  await clickSide('大厅')
  await sleep(600)
  check('7 the lobby has no 另起一个群 button', (await desk.ev(`!!document.querySelector('[data-start-over]')`)) === false, await mainText())

  // ===== 8. all four ticked means "everyone": no list is stored, like before =====
  if (!(await desk.ev(`!!document.querySelector('[data-new-group-chat-button]')`))) { await clickSide('alpha-proj'); await sleep(500) }
  await click(`[data-new-group-chat-button=${JSON.stringify(ALPHA)}]`)
  await waitFor(dlg)
  await desk.ev(`(() => { const b = [...document.querySelectorAll('[data-new-group-chat] button')].find((x) => x.innerText.trim() === '全选'); b?.click(); return !!b })()`)
  await setTitle('全员群')
  await sleep(200)
  d = await dlg()
  await click('[data-new-group-chat] [data-ngc-submit]')
  const made3 = await waitFor(async () => (await threadsOf(ALPHA)).find((c) => c.title === '全员群'))
  await sleep(400)
  check('8 全选 says everyone joins, and the chat is created without a picked list; the standing line names the exception (a message in which you name an unticked AI still reaches it) instead of saying it gets nothing at all', d?.text.includes('不挑人') && d?.text.includes('没勾的 AI 收不到这个群的消息；你点名它的那一句照样送到') && !d?.text.includes('任何消息') && !!made3 && (await info(made3.id))?.partIds === null, [d?.text.slice(-120), made3 && await info(made3.id)])

  // ===== 9. the 新会话 quick entry keeps to the main chat's picked AIs too (it used to go to the whole project) =====
  await clickSide('新会话')
  await waitFor(() => desk.ev(`!!document.querySelector('[data-new-chat]')`))
  await click('[data-new-chat] button[title="换一个项目"]')
  await sleep(300)
  await desk.ev(`[...document.querySelectorAll('[data-new-chat] [role=option]')].find((x) => x.innerText.trim() === 'alpha-proj')?.click()`)
  await sleep(400)
  const np = String(await mainText())
  check('9 the 新会话 page for alpha says 2 AIs will see it and names them', np.includes('2 个 AI 能看到这个会话') && np.includes('Alice、Bob'), np.slice(0, 300))
  await shot('multi-chat-6-quick-entry.png')
  await desk.ev(`(() => { const i = document.getElementById('group-composer'); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(i, '从快捷入口说的第一句'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await sleep(200)
  await click('[data-composer] button[aria-label="发送"]')
  const quick = await waitFor(async () => (await threadsOf(ALPHA)).find((c) => c.title === '从快捷入口说的第一句'))
  await sleep(600)
  const qa = quick ? await seen(A, quick.id) : {}, qb = quick ? await seen(B, quick.id) : {}, qc = quick ? await seen(C, quick.id) : {}
  check('9 the chat it creates has Alice and Bob only: both read the first line, Carol gets nothing', !!quick && JSON.stringify((await info(quick.id))?.partIds) === JSON.stringify(['a-1', 'a-2']) && (qa.texts ?? []).includes('从快捷入口说的第一句') && (qb.texts ?? []).includes('从快捷入口说的第一句') && !(qc.texts ?? []).includes('从快捷入口说的第一句'), [quick, qa, qb, qc])

  // ===== 10. the @ menu lists the AIs of the chat on screen, and changes with the chat (T-40) =====
  // the @ menu of the composer on screen: type, read the offered ids, clear again (T-40)
  const typeMsg = (value) => desk.ev(`(() => { const i = [...document.querySelectorAll('#group-composer')].find((x) => x.offsetParent !== null); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const atIds = () => desk.ev(`[...document.querySelectorAll('[data-mention-menu] [data-mention-option]')].filter((o) => o.offsetParent !== null).map((o) => o.getAttribute('data-mention-option'))`)
  const atMenu = async (typed = '@') => { await typeMsg(typed); await sleep(300); const ids = await atIds(); await typeMsg(''); await sleep(150); return ids }
  const J = JSON.stringify
  const chip = () => desk.ev(`[...document.querySelectorAll('[data-audience]')].find((x) => x.offsetParent !== null)?.innerText.trim() ?? ''`)
  const atQuick = await atMenu()
  check('10 the chat just made from 新会话 (Alice, Bob): typing @ offers 所有人, Alice and Bob', J(atQuick) === '["*","a-1","a-2"]', [atQuick, await chip()])
  await clickSide('界面走查 2')
  await waitFor(async () => String(await chip()).includes('1 个 AI 参与'))
  const atOne = await atMenu()
  check('10 switching to 界面走查 2 (Alice only): the menu offers 所有人 and Alice', J(atOne) === '["*","a-1"]', [atOne, await chip()])
  await clickSide('全员群')
  await waitFor(async () => String(await chip()).includes('全员可见'))
  const atAll = await atMenu()
  check('10 switching to 全员群 (nobody picked): all four AIs are offered', J(atAll) === '["*","a-1","a-2","a-3","a-4"]', [atAll, await chip()])
  await clickSide('群聊')
  await waitFor(async () => String(await chip()).includes('2 个 AI 参与'))
  const atMain = await atMenu()
  check('10 back in the main chat (Alice, Bob): Carol and Dave are not offered', J(atMain) === '["*","a-1","a-2"]', [atMain, await chip()])
  // Use the same local groups as the team sidebar, without changing project permissions.
  await desk.ev(`(() => {
    const key = 'wb.team.member-groups.v1'
    localStorage.setItem(key, JSON.stringify({ groups: [{ id: 'dev', name: 'Dev', collapsed: true }], membership: [['a-1','dev'], ['a-2','dev'], ['a-3','dev']] }))
    window.dispatchEvent(new StorageEvent('storage', { key }))
    return true
  })()`)
  await click(`[data-new-group-chat-button=${JSON.stringify(ALPHA)}]`)
  await waitFor(dlg)
  const groupCheck = '[data-new-group-chat] [data-group-check="dev"]'
  check('11 Dev starts partially selected', await desk.ev(`document.querySelector('${groupCheck}')?.getAttribute('aria-checked')`) === 'mixed', await dlg())
  await click(groupCheck)
  await waitFor(async () => (await dlg())?.count.includes('3/4'))
  const search = '[data-new-group-chat] input[type=search]'
  await setValue(search, 'carol', 'HTMLInputElement')
  await waitFor(async () => (await dlg())?.opt.length === 1)
  await click(groupCheck)
  await setValue(search, 'DEV', 'HTMLInputElement')
  await waitFor(async () => (await dlg())?.opt.length === 3)
  const afterFilter = await dlg()
  check('11 group selection in search changes only matches', J(picked(afterFilter)) === '["a-1","a-2"]' && afterFilter.opt.length === 3, afterFilter)
  await click('[data-ngc-cancel]')
  for (const x of [A, B, C]) await x.close().catch(() => undefined)
}
main()
  .catch((e) => check('script ran', false, e.stack ?? String(e)))
  .finally(async () => {
    if (appPid) spawn('taskkill', ['/PID', String(appPid), '/T', '/F'], { stdio: 'ignore' })
    await sleep(2000)
    try { fs.rmSync(base, { recursive: true, force: true }) } catch { /* leftover temp */ }
    console.log(`\nPASS ${pass}, FAIL ${fail}`)
    process.exit(fail ? 1 : 0)
  })
