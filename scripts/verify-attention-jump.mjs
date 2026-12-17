// T-19 + T-18 together: a click on the "something is waiting for you" desktop notification lands on the right canvas card.
//
// What is real here: the main process decides to notify (collectAttention / AttentionTracker, the 3 s throttle), builds the real
// Notification object and attaches the real click handler; that handler runs (focusWindow + send 'app:navigate'); the message
// goes through the real preload and App.tsx into the navigation store; the canvas page finds the card and selects it.
// What is replaced: Notification.prototype.show. It is swapped for a recorder through the main-process inspector before anything
// needs attention, so NOTHING pops up on the desktop, and the "click" is `notification.emit('click')` on that recorded object.
// So the layer NOT covered is the operating system: the toast itself and Windows handing the click back to Electron.
// No product code, protocol or setting is touched; there is no test hook inside the app.
//
// Cases: (a) cross-project: the AI's card lives in project A, the question is asked in project B, the notification says B, the card
// selected is the one in A; (b) the same notification clicked again jumps again; (c) same project; (d) the AI is gone by the time of
// the click: nobody else gets selected, a toast says so, no blocking dialog; (e) each matter popped exactly once.
//
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-attention-jump.mjs <out dir>
// Isolated: temp data dir, random ports, no tunnel. Kills only the Electron tree it started. A window opens for about a minute:
// do not click into it while it runs (a focused window is, correctly, not notified).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const OUT = path.resolve(process.argv[2] ?? 'out')
const electronPath = createRequire(import.meta.url)('electron')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const J = JSON.stringify
let pass = 0, fail = 0
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + String(typeof detail === 'string' ? detail : J(detail)).slice(0, 1200)}`) }
const waitFor = async (fn, tries = 40, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v) return v; await sleep(gap) } return v }

// type 'page' is the window, type 'node' is the main process (started with --inspect)
async function cdp(port, type, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try {
      const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === type)
      if (target) {
        const sock = new WebSocket(target.webSocketDebuggerUrl)
        await new Promise((r) => sock.addEventListener('open', r, { once: true }))
        let id = 0; const pending = new Map(); const handlers = new Map()
        sock.addEventListener('message', (e) => {
          const m = JSON.parse(String(e.data))
          if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else if (m.method && handlers.has(m.method)) handlers.get(m.method)(m.params)
        })
        const send = (method, params = {}) => new Promise((resolve) => { const n = ++id; pending.set(n, (m) => resolve(m.result ?? m.error)); sock.send(J({ id: n, method, params })) })
        const ev = async (expr) => {
          const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, includeCommandLineAPI: type === 'node' })
          return r?.exceptionDetails ? { __error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text } : r?.result?.value
        }
        return { send, ev, on: (method, fn) => handlers.set(method, fn) }
      }
    } catch { /* not yet */ }
    await sleep(250)
  }
  return null
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vaj-'))
const wsA = path.join(base, 'alpha'), wsB = path.join(base, 'beta'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, wsB, home, data, ud]) fs.mkdirSync(d, { recursive: true })
const TOKENS = { a: 'wb_vaj_aaaaaaaaaaaaaaaaaaaaaa', b: 'wb_vaj_bbbbbbbbbbbbbbbbbbbbbb', c: 'wb_vaj_cccccccccccccccccccccc' }
let appPid

async function connect(token, port) {
  const c = new Client({ name: 'vaj', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 60000 })
    const parts = (r.content ?? []).filter((p) => p.type === 'text').map((p) => p.text)
    const body = parts.find((t) => !t.startsWith('【通知】')) ?? ''
    let d; try { d = JSON.parse(body) } catch { d = body }
    return { isError: Boolean(r.isError), data: d, raw: body }
  }
  return { call, close: () => c.close() }
}

async function main() {
  const PORT = await freePort(), CDP = await freePort(), INSPECT = await freePort()
  const WA = 'w_aaaa0001', WB = 'w_bbbb0002'
  fs.writeFileSync(path.join(data, 'config.json'), J({ workspaces: [{ id: WA, name: 'alpha-proj', root: wsA }, { id: WB, name: 'beta-proj', root: wsB }], activeWorkspaceId: WB, host: '127.0.0.1', port: PORT, roles: [],
    agents: [{ id: 'a-1', name: 'Alice', color: '#60a5fa', token: TOKENS.a, createdAt: Date.now() }, { id: 'a-2', name: 'Bob', color: '#f472b6', token: TOKENS.b, createdAt: Date.now() }, { id: 'a-3', name: 'Carol', color: '#34d399', token: TOKENS.c, createdAt: Date.now() }] }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  // the last three flags keep the page drawing while the window is behind others (the script takes the focus away on purpose)
  const app = spawn(electronPath, [`--inspect=${INSPECT}`, path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`, '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion'],
    { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, ELECTRON_RENDERER_URL: '' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  const desk = await cdp(CDP, 'page')
  if (!desk) throw new Error('no CDP page in the desktop window')
  const mainProc = await cdp(INSPECT, 'node', 40)
  if (!mainProc) throw new Error('no inspector on the main process')

  // a blocking dialog (alert / confirm) would freeze the page: answer it so the script goes on, and count it as a failure below
  const dialogs = []
  desk.on('Page.javascriptDialogOpening', (p) => { dialogs.push(p?.message ?? ''); void desk.send('Page.handleJavaScriptDialog', { accept: true }) })
  await desk.send('Page.enable')

  // ---------- the stand-in for the desktop: recorded instead of shown ----------
  const setup = await mainProc.ev(`(async () => {
    let E
    try { E = (typeof require === 'function' ? require : process.mainModule.require)('electron') } catch { E = await import('electron') }
    const { Notification, BrowserWindow } = E
    const w = BrowserWindow.getAllWindows()[0]
    if (!w) return { error: 'no window' }
    const g = (globalThis.__vaj = { shown: [], sent: [], w })
    const stub = function () { g.shown.push(this) }
    Notification.prototype.show = stub
    // listen in on what the main process sends to the window; the message still goes out unchanged
    const realSend = w.webContents.send.bind(w.webContents)
    w.webContents.send = (channel, ...args) => { if (channel === 'app:navigate') g.sent.push(args[0]); return realSend(channel, ...args) }
    return { stubbed: Notification.prototype.show === stub, supported: Notification.isSupported() }
  })()`)
  check('0 the desktop notification is replaced by a recorder before anything needs attention (nothing will pop up), and the system supports notifications', setup?.stubbed === true && setup?.supported === true, setup)
  if (setup?.stubbed !== true) throw new Error('could not replace Notification.show; stopping before anything would pop up on the desktop')

  // take the focus away from the window (a focused window is not notified). Real blur first; only if the system refuses, answer "not focused" for it
  const unfocus = () => mainProc.ev(`(async () => { const g = globalThis.__vaj; delete g.w.isFocused; g.w.blur(); await new Promise((r) => setTimeout(r, 400)); if (g.w.isFocused()) { g.w.isFocused = () => false; return 'forced' } return 'blur' })()`)
  const shown = () => mainProc.ev(`globalThis.__vaj.shown.map((n) => ({ title: n.title, body: n.body }))`)
  const sent = () => mainProc.ev(`globalThis.__vaj.sent.slice()`)
  const noticeFor = (name) => waitFor(async () => { const all = await shown(); const i = Array.isArray(all) ? all.findIndex((n) => String(n.title).includes(name)) : -1; return i >= 0 ? { i, ...all[i] } : null }, 60, 250)
  // the real click handler of that notification: the same listeners Electron calls when the user clicks the toast
  const clickNotice = (i) => mainProc.ev(`(() => { const n = globalThis.__vaj.shown[${i}]; if (!n) return 'none'; n.emit('click', {}); return 'clicked' })()`)

  const section = () => desk.ev(`localStorage.getItem('wb.nav.section')`)
  const clickRail = (start) => desk.ev(`(() => { const b = [...document.querySelectorAll('nav[aria-label="页面"] button')].find((x) => (x.getAttribute('aria-label') ?? '').startsWith(${J(start)})); if (!b) return false; b.click(); return true })()`)
  const cards = () => desk.ev(`[...document.querySelectorAll('[data-cv-card]')].map((e) => e.dataset.cvCard)`)
  const selected = () => desk.ev(`[...document.querySelectorAll('[data-cv-card][data-selected]')].map((e) => e.dataset.cvCard)`)
  const frameOf = (key) => desk.ev(`(() => { const c = document.querySelector('[data-cv-card="${key}"]'); if (!c) return null; const r = c.getBoundingClientRect(); const cx = r.left + r.width / 2, cy = r.top + r.height / 2; const f = [...document.querySelectorAll('[data-cv-frame]')].find((x) => { const q = x.getBoundingClientRect(); return cx >= q.left && cx <= q.right && cy >= q.top && cy <= q.bottom }); return f ? f.dataset.cvFrame : 'none' })()`)
  const inView = (key) => desk.ev(`(() => { const c = document.querySelector('[data-cv-card="${key}"]'), h = document.querySelector('[data-canvas]'); if (!c || !h) return null; const r = c.getBoundingClientRect(), q = h.getBoundingClientRect(); return r.left >= q.left && r.right <= q.right && r.top >= q.top && r.bottom <= q.bottom })()`)
  const toast = () => desk.ev(`document.querySelector('[data-cv-toast]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null`)
  const key = async (k) => { for (const type of ['keyDown', 'keyUp']) await desk.send('Input.dispatchKeyEvent', { type, key: k, code: k }) }
  // nothing selected, no menu, no toast
  const calm = async () => { await desk.ev(`(document.activeElement?.blur?.(), document.querySelector('[data-canvas]')?.focus({ preventScroll: true }), 1)`); await key('Escape'); await sleep(150); await key('Escape'); await desk.ev(`(document.querySelector('[data-cv-toast]')?.click(), 1)`); await sleep(250) }
  const onlySelected = (k) => waitFor(async () => { const s = await selected(); return Array.isArray(s) && s.length === 1 && s[0] === k ? true : null }, 40, 200)

  const ALICE = `a-1@${WA}`, BOB = `a-2@${WB}`, CAROL = `a-3@${WB}`

  // ---------- who sits where: Alice works in alpha; Bob and Carol work in beta ----------
  const A = await connect(TOKENS.a, PORT), B = await connect(TOKENS.b, PORT), C = await connect(TOKENS.c, PORT)
  for (const x of [A, B, C]) await x.call('whoami')
  const tA = await A.call('task_create', { workspace: WA, title: '甲项目的活', assigneeId: 'Alice' })
  const sA = await A.call('task_update', { task: tA.data?.ref, workspace: WA, status: 'in_progress' })
  const tB = await B.call('task_create', { workspace: WB, title: '乙项目的活', assigneeId: 'Bob' })
  const sB = await B.call('task_update', { task: tB.data?.ref, workspace: WB, status: 'in_progress' })
  const tC = await C.call('task_create', { workspace: WB, title: '乙项目的另一件', assigneeId: 'Carol' })
  const sC = await C.call('task_update', { task: tC.data?.ref, workspace: WB, status: 'in_progress' })
  const made = [tA, sA, tB, sB, tC, sC].map((r) => (r.isError ? String(r.raw).slice(0, 160) : 'ok'))

  await waitFor(async () => (await desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`)) === true, 80, 250)
  const went1 = await clickRail('画布')
  const there1 = await waitFor(async () => (await desk.ev(`!!document.querySelector('[data-canvas]')`)) === true, 50, 200)
  const c1 = await waitFor(async () => { const c = await cards(); return Array.isArray(c) && c.length === 3 ? c : null }, 50, 200)
  const where1 = [await frameOf(ALICE), await frameOf(BOB), await frameOf(CAROL)]
  check('1 before anything: Alice has one card and it is in the alpha frame; Bob and Carol are in beta', J([...(c1 ?? [])].sort()) === J([ALICE, BOB, CAROL].sort()) && J(where1) === J([WA, WB, WB]),
    { cards: c1 ?? (await cards()), where1, made, went1, there1, section: await section(), frames: await desk.ev(`[...document.querySelectorAll('[data-cv-frame]')].map((f) => f.dataset.cvFrame)`), rail: await desk.ev(`[...document.querySelectorAll('nav[aria-label="页面"] button')].map((x) => x.getAttribute('aria-label'))`) })

  // the first look only takes stock (what is already there is not popped); give it time to happen, with the window out of focus
  const focus1 = await unfocus()
  await sleep(4500)
  const quiet1 = await shown()
  check('1 work in progress alone pops nothing', Array.isArray(quiet1) && quiet1.length === 0, quiet1)

  // ---------- (a) cross-project: Alice (card in alpha) asks on a task in beta ----------
  const askA = await A.call('task_question', { task: tB.data?.ref, workspace: WB, action: 'ask', text: '乙项目这个接口要不要鉴权？' })
  const nA = await noticeFor('Alice')
  check('2 Alice asks in beta: one notification, it names Alice and beta-proj', !!nA && String(nA.title).includes('beta-proj') && String(nA.body).includes('鉴权'), [askA.isError ? askA.raw : 'ok', nA, await shown(), `focus: ${focus1}`])
  const still2 = [await cards(), await frameOf(ALICE)]
  check('2 her card has not moved: still the one in alpha, there is no Alice card in beta', Array.isArray(still2[0]) && still2[0].includes(ALICE) && !still2[0].includes(`a-1@${WB}`) && still2[1] === WA, still2)

  await clickRail('任务'); await sleep(500)
  const away3 = await section()
  const sentBefore3 = (await sent())?.length ?? 0
  const did3 = nA ? await clickNotice(nA.i) : 'none'
  const sent3 = await waitFor(async () => { const s = await sent(); return Array.isArray(s) && s.length > sentBefore3 ? s[s.length - 1] : null }, 20, 100)
  check('3 the click handler of that notification sends the window to the canvas with "project of the matter : AI" (beta, Alice)', did3 === 'clicked' && J(sent3) === J({ section: 'canvas', id: `${WB}:a-1` }), [did3, sent3])
  const at3 = await waitFor(async () => ((await section()) === 'canvas' ? true : null), 30, 150)
  const sel3 = await onlySelected(ALICE)
  const view3 = await waitFor(async () => ((await inView(ALICE)) === true ? true : null), 30, 200)
  check('3 from another page the window opens the canvas and selects exactly Alice\'s real card, the one in the alpha frame, and brings it into view', away3 === 'tasks' && at3 === true && sel3 === true && view3 === true && (await frameOf(ALICE)) === WA, { away3, at3, sel3, view3, selected: await selected(), toast: await toast() })

  // ---------- (b) the same notification clicked again ----------
  await calm()
  const cleared4 = await selected()
  await clickRail('任务'); await sleep(400)
  if (nA) await clickNotice(nA.i)
  const sel4 = await onlySelected(ALICE)
  await calm()
  if (nA) await clickNotice(nA.i)
  const sel4b = await onlySelected(ALICE)
  check('4 clicking the same notification again jumps again, from another page and with the canvas already open', J(cleared4) === '[]' && sel4 === true && sel4b === true && (await section()) === 'canvas', { cleared4, sel4, sel4b, selected: await selected() })

  // ---------- (c) same project: Bob asks on his own task in beta ----------
  await calm()
  const focus5 = await unfocus()
  const askB = await B.call('task_question', { task: tB.data?.ref, workspace: WB, action: 'ask', text: '返回值用哪种格式？' })
  const nB = await noticeFor('Bob')
  const did5 = nB ? await clickNotice(nB.i) : 'none'
  const sel5 = await onlySelected(BOB)
  const sent5 = (await sent())?.slice(-1)[0]
  check('5 same project: Bob asks in beta, the click selects exactly Bob\'s card', !!nB && did5 === 'clicked' && J(sent5) === J({ section: 'canvas', id: `${WB}:a-2` }) && sel5 === true, { ask: askB.isError ? askB.raw : 'ok', nB, sent5, sel5, selected: await selected(), focus: focus5 })

  // ---------- (d) the AI is gone by the time of the click ----------
  await calm()
  const focus6 = await unfocus()
  const askC = await C.call('task_question', { task: tC.data?.ref, workspace: WB, action: 'ask', text: '这个要今天做完吗？' })
  const nC = await noticeFor('Carol')
  await desk.ev(`window.bridge.removeAgent('a-3').then(() => 1)`)
  const gone6 = await waitFor(async () => { const c = await cards(); return Array.isArray(c) && !c.includes(CAROL) ? true : null }, 40, 200)
  await calm()
  const dialogsBefore6 = dialogs.length
  const did6 = nC ? await clickNotice(nC.i) : 'none'
  const said6 = await waitFor(async () => { const t = await toast(); return t ? t : null }, 30, 150)
  await sleep(800)
  const sel6 = await selected()
  check('6 the AI was removed before the click: nobody else gets selected, the canvas says why in a toast, no blocking dialog', !!nC && gone6 === true && did6 === 'clicked' && J(sel6) === '[]' && !!said6 && dialogs.length === dialogsBefore6 && (await section()) === 'canvas', { ask: askC.isError ? askC.raw : 'ok', nC, gone6, did6, sel6, said6, dialogs, focus: focus6 })
  if (said6) console.log(`      toast: ${said6}`)
  console.log(`      how the window lost the focus each time (blur = the system did it, forced = the system refused and the script answered "not focused" for the window): ${[focus1, focus5, focus6].join(', ')}`)

  // ---------- (e) once per matter ----------
  await sleep(3500)
  const all7 = await shown()
  check('7 three matters, three notifications: each one popped once however many times the state changed afterwards', Array.isArray(all7) && all7.length === 3, all7)
  check('7 no blocking dialog anywhere along the way', dialogs.length === 0, dialogs)
  const errors = await desk.ev(`document.body.innerText.includes('出错了') || document.body.innerText.includes('Something went wrong')`)
  check('7 no error screen anywhere along the way', errors === false, errors)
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
