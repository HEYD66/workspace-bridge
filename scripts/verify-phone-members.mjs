// T-53. On the phone, the 成员 / 添加 AI button in a project chat's header did nothing: the box it opens (WorkspaceMembersDialog)
// was only mounted in the desktop shell. Checked here on an isolated instance made to look like a 390 x 844 phone
// (the layout is forced with wb.layout.phone = 1): the box opens inside the screen with finger-sized rows, 取消 writes nothing,
// a refused save keeps the box open with the reason and writes nothing, a real save writes the list, 大厅 has no such button.
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-phone-members.mjs <out dir> [screenshot dir]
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

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vpm-'))
const wsA = path.join(base, 'alpha'), wsB = path.join(base, 'beta'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, wsB, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(wsA, 'keep.txt'), 'line one\n')
fs.writeFileSync(path.join(wsA, 'long-code.ts'), `export const NEEDLE = 'PHONE_SEARCH_HIT_42'\nexport const WIDE = '${'x'.repeat(240)}'\n`)
const TOKENS = { a: 'wb_vph_aaaaaaaaaaaaaaaaaaaaaa', b: 'wb_vph_bbbbbbbbbbbbbbbbbbbbbb', c: 'wb_vph_cccccccccccccccccccccc' }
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
  const J = JSON.stringify
  const waitFor = async (fn, tries = 30, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v) return v; await sleep(gap) } return v }
  const PORT = await freePort(), CDP = await freePort()
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ workspaces: [{ id: 'w_aaaa0001', name: 'alpha-proj', root: wsA }], activeWorkspaceId: 'w_aaaa0001', host: '127.0.0.1', port: PORT, roles: [{ id: 'r-1', name: '前端', description: '写界面，改样式；动手前先看设计稿。' }],
    agents: [{ id: 'a-1', name: 'Alice', color: '#60a5fa', token: TOKENS.a, createdAt: Date.now() }, { id: 'a-2', name: 'Bob', color: '#f472b6', token: TOKENS.b, createdAt: Date.now() }] }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  // the three switches keep the test window drawing when it is covered or the display is off: touch input sent through CDP is
  // only answered after a frame, so without them the finger gestures below wait for ever on an unattended machine
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`, '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, ELECTRON_RENDERER_URL: '', WB_EXIT_PROBE_URL: 'off' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  const desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page in the desktop window')
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await desk.send('Page.captureScreenshot', { format: 'png' }); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }
  const A = await connect(TOKENS.a, PORT), B = await connect(TOKENS.b, PORT)
  for (const x of [A, B]) await x.call('whoami')
  const CH = 'ws:w_aaaa0001'
  await B.call('chat_send', { channel: CH, text: 'Bob 说：登录页我来改' })
  const t1 = await A.call('task_create', { workspace: 'alpha-proj', title: '做登录页', assigneeId: 'Bob' })
  // for the pages under 更多: one shared memory and one skill
  await A.call('memory_save', { title: '发布前检查', content: '先跑 typecheck，再跑全量测试，最后看一眼改动列表。', tags: ['流程'] })
  await A.call('install_skill', { workspace: 'alpha-proj', name: 'release-check', description: '发布前要做的检查', body: '# 发布前检查\n\n1. 跑 typecheck\n2. 跑全量测试\n3. 看一眼改动列表' })
  await sleep(500)
  const shell = () => desk.ev(`document.querySelector('[data-phone-shell]')?.getAttribute('data-phone-shell') ?? null`)
  const tabs = () => desk.ev(`[...document.querySelectorAll('[data-phone-tabs] [data-phone-tab]')].map((b) => ({ id: b.getAttribute('data-phone-tab'), text: b.innerText.trim().split('\\n').pop(), on: b.getAttribute('aria-current') === 'page', h: Math.round(b.getBoundingClientRect().height) }))`)
  const tap = (css) => desk.ev(`(() => { const b = document.querySelector(${J(css)}); if (!b) return false; b.click(); return true })()`)
  const tapRow = (label) => desk.ev(`(() => { const r = [...document.querySelectorAll('[data-phone-list] div.cursor-pointer')].find((x) => x.offsetParent !== null && x.innerText.trim().startsWith(${J(label)})); if (!r) return false; r.click(); return true })()`)
  const fits = () => desk.ev(`({ vw: window.innerWidth, doc: document.documentElement.scrollWidth, shell: Math.round(document.querySelector('[data-phone-shell]')?.getBoundingClientRect().width ?? 0), shellH: Math.round(document.querySelector('[data-phone-shell]')?.getBoundingClientRect().height ?? 0), vh: window.innerHeight })`)
  const viewport = () => desk.ev(`document.querySelector('meta[name="viewport"]')?.content ?? null`)
  const text = (css) => desk.ev(`document.querySelector(${J(css)})?.innerText ?? ''`)


  // ===== the phone shell (forced with wb.layout.phone = 1, on a 390 x 844 screen) =====
  await waitFor(() => desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`), 80, 250)
  await desk.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await desk.ev(`(localStorage.setItem('wb.layout.phone', '1'), localStorage.setItem('wb.nav.section', 'overview'), localStorage.setItem('wb.projects.expanded', ${J(J(['w_aaaa0001']))}), location.reload(), 1)`)
  await waitFor(async () => (await shell().catch(() => null)) !== null, 80, 250)
  await sleep(700)
  /** who may use the project, as the back end has it: 'all' (no list), or the list of ids */
  const members = () => desk.ev(`window.bridge.getState().then((s) => { const w = s.workspaces.find((x) => x.id === 'w_aaaa0001'); return w ? (w.members ?? 'all') : 'gone' })`)
  const dlg = () => desk.ev(`(() => { const w = document.querySelector('[data-workspace-members]'); if (!w) return null; const p = w.querySelector('[role="dialog"]'); const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) } }; const seg = [...p.querySelectorAll('button')].filter((b) => ['只给勾选的 AI', '所有 AI'].includes(b.innerText.trim())); return { title: p.getAttribute('aria-label'), panel: r(p), vw: window.innerWidth, vh: window.innerHeight, doc: document.documentElement.scrollWidth, inShell: !!w.closest('[data-phone-shell]'), seg: seg.map((b) => ({ text: b.innerText.trim(), h: r(b).h })), options: [...p.querySelectorAll('[data-member-option]')].map((o) => ({ id: o.getAttribute('data-member-option'), on: o.getAttribute('aria-checked') === 'true', h: r(o).h })), cancel: r(p.querySelector('[data-wm-cancel]')), submit: r(p.querySelector('[data-wm-submit]')), submitText: p.querySelector('[data-wm-submit]')?.innerText.trim() ?? null, error: p.querySelector('[data-wm-error]')?.innerText ?? '' } })()`)
  const tapText = (label) => desk.ev(`(() => { const b = [...document.querySelectorAll('[data-workspace-members] button')].find((x) => x.innerText.trim() === ${J(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
  const inScreen = (r, d) => !!r && r.left >= 0 && r.right <= d.vw && r.top >= 0 && r.bottom <= d.vh
  const headText = () => desk.ev(`document.querySelector('[data-phone-detail] [data-chat-header]')?.innerText ?? ''`)
  /** open the box from the header button, switch to 只给勾选的 AI and untick Bob */
  const openAndUntickBob = async () => {
    await tap('[data-phone-detail] [data-workspace-members-button]')
    await waitFor(() => dlg())
    await tapText('只给勾选的 AI')
    await waitFor(async () => ((await dlg())?.options.length ?? 0) === 2)
    await tap('[data-workspace-members] [data-member-option="a-2"]')
    return waitFor(async () => { const d = await dlg(); return d && d.options.find((o) => o.id === 'a-2')?.on === false ? d : null })
  }

  // ===== 1. the button, and the box it opens =====
  await tapRow('群聊')
  const inChat = await waitFor(async () => (await shell()) === 'detail' && (await desk.ev(`!!document.getElementById('group-composer')`)))
  const btn = await desk.ev(`(() => { const b = document.querySelector('[data-phone-detail] [data-workspace-members-button]'); if (!b) return null; const r = b.getBoundingClientRect(); return { text: b.innerText.trim(), h: Math.round(r.height), left: Math.round(r.left), right: Math.round(r.right), visible: b.offsetParent !== null } })()`)
  check('1 in a project chat on the phone, the header has the 成员 button: visible, finger-sized, inside the screen', inChat === true && !!btn && btn.visible && btn.text === '成员' && btn.h >= 30 && btn.left >= 0 && btn.right <= 390, btn)
  const m0 = await members()
  await tap('[data-phone-detail] [data-workspace-members-button]')
  const d1 = await waitFor(() => dlg(), 20)
  check('1 tapping it opens the box (it used to do nothing): it is inside the phone shell and inside the screen, its title names the project, 所有 AI is what the project has now, both buttons are finger-sized, nothing sticks out sideways', !!d1 && d1.inShell && /alpha-proj/.test(d1.title ?? '') && inScreen(d1.panel, d1) && d1.doc <= 390 && d1.seg.length === 2 && d1.options.length === 0 && !!d1.cancel && d1.cancel.h >= 40 && !!d1.submit && d1.submit.h >= 40 && d1.submitText === '保存' && m0 === 'all', { d1, m0 })
  await tapText('只给勾选的 AI')
  const d2 = await waitFor(async () => { const d = await dlg(); return d && d.options.length === 2 ? d : null }, 20)
  check('1 只给勾选的 AI lists both AIs, both ticked, each row finger-sized; the box still fits the screen', !!d2 && d2.options.every((o) => o.on && o.h >= 44) && inScreen(d2.panel, d2) && d2.doc <= 390, d2)
  await shot('phone-members.png')

  // ===== 2. 取消 writes nothing =====
  await tap('[data-workspace-members] [data-member-option="a-2"]')
  const d3 = await waitFor(async () => { const d = await dlg(); return d && d.options.find((o) => o.id === 'a-2')?.on === false ? d : null }, 20)
  await tap('[data-workspace-members] [data-wm-cancel]')
  const gone1 = await waitFor(async () => (await dlg()) === null, 20)
  const m1 = await members()
  check('2 with Bob unticked, 取消 puts the box away and nothing is written: the project is still open to all AIs, the chat is still showing', !!d3 && gone1 === true && m1 === 'all' && (await shell()) === 'detail', { d3: !!d3, gone1, m1 })

  // ===== 3. a refused save: the reason is shown, the box stays, nothing is written =====
  // (what a phone gets if the computer refuses the call. The page's bridge object cannot be swapped in the desktop window, so this is skipped there and says so.)
  const stubbed = await desk.ev(`(() => { try { const o = window.bridge.setWorkspaceMembers; window.__wmOrig = o; window.bridge.setWorkspaceMembers = () => Promise.reject(new Error('REMOTE_UNAVAILABLE：这个操作只能在电脑上的工作台里做')); return window.bridge.setWorkspaceMembers !== o } catch { return false } })()`)
  if (stubbed === true) {
    await openAndUntickBob()
    await tap('[data-workspace-members] [data-wm-submit]')
    const d4 = await waitFor(async () => { const d = await dlg(); return d && d.error ? d : null }, 20)
    const m2 = await members()
    check('3 when the save is refused, the box stays open and shows the reason as given; nothing is written and nothing claims it worked', !!d4 && /REMOTE_UNAVAILABLE/.test(d4.error) && d4.submitText === '保存' && m2 === 'all', { d4, m2 })
    await desk.ev(`(window.bridge.setWorkspaceMembers = window.__wmOrig, 1)`)
    await tap('[data-workspace-members] [data-wm-cancel]')
    await waitFor(async () => (await dlg()) === null, 20)
  } else {
    console.log('SKIP  3 a refused save keeps the box open with the reason (window.bridge could not be swapped in this window)')
  }

  // ===== 4. a real save writes the list =====
  const d5 = await openAndUntickBob()
  await tap('[data-workspace-members] [data-wm-submit]')
  const gone2 = await waitFor(async () => (await dlg()) === null, 40)
  const m3 = await waitFor(async () => { const m = await members(); return Array.isArray(m) ? m : null }, 20)
  const head = await waitFor(async () => { const t = await headText(); return /1 个 AI/.test(t) ? t : null }, 20)
  check('4 with Bob unticked, 保存 puts the box away and the project is now open to Alice only; the chat header says 1 个 AI', !!d5 && gone2 === true && J(m3) === J(['a-1']) && !!head, { d5: !!d5, gone2, m3, head: String(head ?? await headText()).slice(0, 160) })

  // ===== 5. 大厅 has no such button =====
  await tap('[data-phone-back-button]')
  await waitFor(async () => (await shell()) === 'main')
  await tapRow('大厅')
  const inLobby = await waitFor(async () => (await shell()) === 'detail' && (await desk.ev(`!!document.getElementById('group-composer')`)))
  const lobbyBtn = await desk.ev(`!!document.querySelector('[data-phone-detail] [data-workspace-members-button]')`)
  check('5 大厅 is not a project: its header has no 成员 button, as before', inLobby === true && lobbyBtn === false, { inLobby, lobbyBtn })
  for (const x of [A, B]) await x.close().catch(() => undefined)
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
