// The phone layout: one column at a time, tabs at the bottom, list -> detail -> back, 全部停下 always there,
// pages not laid out for phones keep the desktop look (drawn 1100 wide, scaled down) with a big button back.
// Checked on an isolated instance whose window is made to look like a 390 x 844 phone; the layout is forced with wb.layout.phone = 1
// (on a real phone it switches on by itself when the page is opened through the remote link on a small screen).
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-phone.mjs <out dir> [screenshot dir]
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

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vph-'))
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

  // ===== 0. the desktop window is not a phone =====
  await waitFor(() => desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`), 80, 250)
  check('0 the ordinary desktop window keeps the desktop layout: no phone shell, the icon rail is there, no "back to phone" button', (await shell()) === null && (await desk.ev(`document.querySelectorAll('nav[aria-label="页面"] button').length`)) === 11 && (await desk.ev(`!document.querySelector('[data-phone-return]')`)) === true)

  // ===== 1. the phone shell (forced here with wb.layout.phone = 1, on a 390 x 844 screen) =====
  await desk.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await desk.ev(`(localStorage.setItem('wb.layout.phone', '1'), localStorage.setItem('wb.nav.section', 'overview'), localStorage.setItem('wb.projects.expanded', ${J(J(['w_aaaa0001']))}), location.reload(), 1)`)
  await waitFor(async () => (await shell().catch(() => null)) !== null, 80, 250)
  await sleep(700)
  const t = await tabs()
  const f1 = await fits()
  check('1 one column: no icon rail, no side-by-side panels; four tabs at the bottom (会话, 任务, 活动, 更多), 会话 is on, each at least 44 px tall', (await shell()) === 'main' && J(t.map((x) => x.text)) === J(['会话', '任务', '活动', '更多']) && t[0].on && t.every((x) => x.h >= 44) && (await desk.ev(`document.querySelectorAll('aside').length`)) === 0, [await shell(), t])
  check('1 the page is laid out at the phone width and fills the screen: nothing sticks out sideways', f1.vw === 390 && f1.doc <= 390 && f1.shell === 390 && Math.abs(f1.shellH - f1.vh) <= 1 && (await viewport()) === 'width=device-width, initial-scale=1, viewport-fit=cover', [f1, await viewport()])
  const top = await desk.ev(`({ online: document.querySelector('[data-phone-online]')?.innerText.trim(), stop: document.querySelector('[data-phone-stop]')?.innerText.trim(), list: document.querySelector('[data-phone-list]')?.innerText ?? '' })`)
  check('1 the top bar has how many AIs are online and 全部停下; the list is the home list (新会话, 新任务, 大厅, the project and its 群聊)', top.online === '2 / 2 在线' && top.stop === '全部停下' && ['新会话', '新任务', '大厅', 'alpha-proj', '群聊'].every((x) => top.list.includes(x)), top)
  // T-42: the online count is a button here too: it opens 团队与职位; then back to the home list
  const pillTag = await desk.ev(`document.querySelector('[data-phone-online]')?.tagName ?? null`)
  await tap('[data-phone-online]')
  const onTeam = await waitFor(async () => (await desk.ev(`localStorage.getItem('wb.nav.section')`)) === 'team' && String(await desk.ev(`document.querySelector('[data-phone-shell] header')?.innerText ?? ''`)).includes('团队与职位'), 30)
  check('1 tapping the online count opens 团队与职位', pillTag === 'BUTTON' && onTeam === true, [pillTag, await desk.ev(`document.querySelector('[data-phone-shell] header')?.innerText ?? ''`)])
  await tap('[data-phone-tab="chats"]')
  await waitFor(async () => String(await desk.ev(`document.querySelector('[data-phone-list]')?.innerText ?? ''`)).includes('新会话'), 30)
  await sleep(300)
  const rows = await desk.ev(`[...document.querySelectorAll('[data-phone-list] div.cursor-pointer')].filter((x) => x.offsetParent !== null).map((x) => Math.round(x.getBoundingClientRect().height))`)
  check('1 every row of the list is at least 44 px tall (finger-sized)', rows.length >= 5 && rows.every((h) => h >= 44), rows)
  // buttons that only appeared under a hovering mouse (Tailwind's hover / group-hover do nothing on a device that cannot hover)
  const acts = await desk.ev(`(() => { const vis = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0.9 && r.width >= 30 && r.height >= 30 }; const pa = [...document.querySelectorAll('[data-phone-list] [data-project-actions]')].find((x) => x.offsetParent !== null); return { actions: pa ? { opacity: getComputedStyle(pa).opacity, buttons: [...pa.querySelectorAll('button')].map(vis) } : null, more: [...document.querySelectorAll('[data-phone-list] [data-row-more]')].filter((x) => x.offsetParent !== null).map(vis), archive: [...document.querySelectorAll('[data-phone-list] [data-thread-archive]')].filter((b) => getComputedStyle(b).display !== 'none').length, lost: [...document.querySelectorAll('[data-phone-list] div.cursor-pointer')].filter((x) => x.offsetParent !== null && x.scrollWidth > x.clientWidth + 1).length } })()`)
  check('1 buttons that needed a hovering mouse are there without one: the project row shows its three buttons, rows that have a right-click menu get a … button, all finger-sized, no row is pushed wider than the screen', acts?.actions?.opacity === '1' && acts.actions.buttons.length === 3 && acts.actions.buttons.every(Boolean) && acts.more.length >= 2 && acts.more.every(Boolean) && acts.archive === 0 && acts.lost === 0, acts)
  await desk.ev(`(() => { const r = [...document.querySelectorAll('[data-phone-list] div.cursor-pointer')].find((x) => x.offsetParent !== null && x.innerText.trim().startsWith('群聊')); const b = r?.querySelector('[data-row-more]'); b?.click(); return !!b })()`)
  const menu = await waitFor(() => desk.ev(`(() => { const m = document.querySelector('[role="menu"]'); return m ? { text: m.innerText, rows: [...m.querySelectorAll('[role="menuitem"]')].map((x) => Math.round(x.getBoundingClientRect().height)) } : null })()`))
  check('1 tapping … on the 群聊 row opens the menu a right-click would (清空消息 is in it), its rows are finger-sized, and the conversation itself is not opened', !!menu && menu.text.includes('清空消息') && menu.rows.every((h) => h >= 40) && (await shell()) === 'main', [menu, await shell()])
  await desk.ev(`document.querySelector('[role="menu"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
  await waitFor(() => desk.ev(`!document.querySelector('[role="menu"]')`))
  await shot('phone-list.png')

  // ===== 1b. one more chat in the project: the plus on its 群聊 row opens the same box as on the desktop =====
  const setValue = (sel, value, proto) => desk.ev(`(() => { const i = document.querySelector(${J(sel)}); if (!i) return false; Object.getOwnPropertyDescriptor(${proto}.prototype, 'value').set.call(i, ${J(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const box = () => desk.ev(`(() => { const d = document.querySelector('[data-new-group-chat]'); if (!d) return null; const R = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) } }; const t = d.querySelector('[data-ngc-title]'); return { kind: d.getAttribute('data-new-group-chat'), panel: R(d.querySelector('[role="dialog"]')), titleFont: t ? getComputedStyle(t).fontSize : null, options: [...d.querySelectorAll('[data-ngc-option]')].map((o) => ({ id: o.getAttribute('data-ngc-option'), on: o.getAttribute('aria-checked') === 'true', h: Math.round(o.getBoundingClientRect().height) })), first: !!d.querySelector('[data-ngc-first]'), archive: R(d.querySelector('[data-ngc-archive]')), submit: R(d.querySelector('[data-ngc-submit]')), cancel: R(d.querySelector('[data-ngc-cancel]')), vw: window.innerWidth, vh: window.innerHeight, doc: document.documentElement.scrollWidth } })()`)
  const inScreen = (r, b) => !!r && r.x >= 0 && r.right <= b.vw && r.y >= 0 && r.bottom <= b.vh
  const hasChat = async (x, name) => { const r = await x.call('chat_channels'); return Array.isArray(r.data) ? r.data.some((c) => String(c.name ?? '').includes(name)) : null }
  const chatCount = async (x) => { const r = await x.call('chat_channels'); return Array.isArray(r.data) ? r.data.length : -1 }
  const n0 = [await chatCount(A), await chatCount(B)]
  const plus = await desk.ev(`(() => { const b = [...document.querySelectorAll('[data-phone-list] [data-new-group-chat-button]')].find((x) => x.offsetParent !== null); if (!b) return null; const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) } })()`)
  check('1b the project\'s 群聊 row has a plus for one more chat: finger-sized, inside the screen', !!plus && plus.w >= 30 && plus.h >= 30 && plus.right <= 390, plus)
  await tap('[data-phone-list] [data-new-group-chat-button]')
  const nb = await waitFor(() => box())
  check('1b tapping it opens the 新建群聊 box (it does not make a chat with a made-up name): the box fits the screen, the name is typed at 16 px, both AIs are ticked, the AI rows and both buttons are finger-sized', !!nb && nb.kind === 'new' && inScreen(nb.panel, nb) && nb.doc <= 390 && nb.titleFont === '16px' && nb.options.length === 2 && nb.options.every((o) => o.on && o.h >= 44) && inScreen(nb.submit, nb) && nb.submit.h >= 40 && !!nb.cancel && nb.cancel.h >= 40 && !nb.first && (await shell()) === 'main', nb)
  await shot('phone-new-chat.png')
  await tap('[data-new-group-chat] [data-ngc-cancel]')
  const cancelled = await waitFor(async () => (await box()) === null)
  const n1 = [await chatCount(A), await chatCount(B)]
  check('1b 取消 puts the box away and nothing was made: both AIs see the same chats as before, the list is still showing', cancelled === true && n0[0] > 0 && J(n0) === J(n1) && (await shell()) === 'main' && !(await text('[data-phone-list]')).includes('新会话 '), [n0, n1, await shell()])
  await tap('[data-phone-list] [data-new-group-chat-button]')
  await waitFor(() => box())
  await setValue('[data-new-group-chat] [data-ngc-title]', '手机上建的群', 'HTMLInputElement')
  await tap('[data-new-group-chat] [data-ngc-option="a-2"]')
  await tap('[data-new-group-chat] [data-ngc-submit]')
  const made = await waitFor(async () => (await box()) === null && (await shell()) === 'detail' && (await text('[data-phone-detail]')).includes('手机上建的群'), 40)
  const head = (await text('[data-phone-detail]')).slice(0, 120)
  const n2 = await chatCount(A)
  check('1b with a name typed and Bob unticked, 建群 opens the new chat full-screen under that name; only Alice takes part (the header says so); one chat was made, not two', made === true && /只有 Alice 参与/.test(head) && n2 === n0[0] + 1 && (await hasChat(A, '手机上建的群')) === true, [made, head, n0, n2])
  await tap('[data-phone-back-button]')
  await waitFor(async () => (await shell()) === 'main' && (await text('[data-phone-list]')).includes('手机上建的群'))

  // ===== 2. into a conversation and back =====
  await tapRow('群聊')
  const inChat = await waitFor(async () => (await shell()) === 'detail' && (await desk.ev(`!!document.getElementById('group-composer')`)))
  const c = await desk.ev(`(() => { const col = document.querySelector('[data-chat-column]').getBoundingClientRect(); const box = document.querySelector('[data-composer]').getBoundingClientRect(); return { col: Math.round(col.width), boxBottom: Math.round(box.bottom), vh: window.innerHeight, tabs: !!document.querySelector('[data-phone-tabs]'), back: !!document.querySelector('[data-phone-back-button]'), panel: !!document.querySelector('[data-phone-panel]'), stop: !!document.querySelector('[data-phone-stop]'), font: getComputedStyle(document.getElementById('group-composer')).fontSize, msg: document.querySelector('[data-phone-detail]').innerText.includes('Bob 说：登录页我来改') } })()`)
  const f2 = await fits()
  check('2 tapping the project\'s 群聊 opens it full-screen: the message is there, 返回 at the top left, 变更 · 任务 at the top right, 全部停下 still there, the bottom tabs are gone', inChat === true && c.msg && c.back && c.panel && c.stop && !c.tabs, c)
  check('2 the conversation fits the phone: the column is as wide as the screen, the box you type in sits at the bottom edge, its text is 16 px (so iPhones do not zoom in), nothing sticks out sideways', c.col === 390 && c.vh - c.boxBottom <= 2 && c.font === '16px' && f2.doc <= 390, [c, f2])
  await shot('phone-chat.png')
  // 另起一个群, from inside the conversation: the same box, with a first message and the archive choice
  const so = await desk.ev(`(() => { const b = document.querySelector('[data-phone-detail] [data-start-over]'); if (!b) return null; const r = b.getBoundingClientRect(); return { h: Math.round(r.height), right: Math.round(r.right), visible: b.offsetParent !== null } })()`)
  await tap('[data-phone-detail] [data-start-over]')
  const sb = await waitFor(() => box())
  check('2 另起一个群 is in the conversation header, finger-sized; its box fits the screen and has the first message and the archive choice', !!so && so.visible && so.h >= 30 && so.right <= 390 && !!sb && sb.kind === 'start-over' && inScreen(sb.panel, sb) && sb.doc <= 390 && sb.first && !!sb.archive && sb.archive.h >= 44 && inScreen(sb.submit, sb) && sb.submit.h >= 40, [so, sb])
  await shot('phone-start-over.png')
  await tap('[data-new-group-chat] [data-ngc-cancel]')
  const sbGone = await waitFor(async () => (await box()) === null)
  check('2 取消 puts the box away; the conversation is still open', sbGone === true && (await shell()) === 'detail' && (await desk.ev(`!!document.getElementById('group-composer')`)) === true, [await shell()])
  // the 参与 picker: on the phone its button sits at the left edge, so the list must open to the right and stay on the screen
  await tap('[data-phone-detail] [data-part-picker]')
  const pl = await waitFor(() => desk.ev(`(() => { const l = document.querySelector('[data-phone-detail] [data-sub-list]'); const b = document.querySelector('[data-phone-detail] [data-part-picker]'); if (!l || !b) return null; const r = l.getBoundingClientRect(), br = b.getBoundingClientRect(); const first = l.querySelector('[data-sub-option]'); const fr = first?.getBoundingClientRect(); const ok = l.querySelector('button.bg-ok, button:last-of-type'); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), side: l.getAttribute('data-side'), btnLeft: Math.round(br.left), btnRight: Math.round(br.right), optLeft: fr ? Math.round(fr.left) : null, optH: fr ? Math.round(fr.height) : null, vw: window.innerWidth, vh: window.innerHeight, hit: (() => { if (!fr) return false; const e = document.elementFromPoint(fr.left + 12, fr.top + fr.height / 2); return !!e && first.contains(e) })() } })()`))
  await shot('phone-part-picker.png')
  check('2 the 参与 list opens inside the phone screen: its left edge, the tick boxes and its right edge are all visible, and a tick box can be hit with a finger', !!pl && pl.left >= 0 && pl.right <= pl.vw && pl.bottom <= pl.vh && pl.optLeft !== null && pl.optLeft >= 0 && pl.hit === true && pl.w >= 200, pl)
  await tap('[data-phone-detail] [data-part-picker]')
  await waitFor(async () => (await desk.ev(`!document.querySelector('[data-sub-list]')`)) === true)
  await desk.ev(`(() => { const i = document.getElementById('group-composer'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(i, '手机上发的一句'); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1 })()`)
  const sent = await waitFor(async () => (await text('[data-phone-detail]')).includes('手机上发的一句'))
  const live = await waitFor(() => desk.ev(`!!document.querySelector('[data-phone-detail] [data-chat-live]')`))
  check('2 you can send from there, and the lines saying what the AIs are doing show up under it', sent === true && live === true)
  // 回复 / 私聊 on a message used to need a hovering mouse: now a tap on the message brings them up
  const openTools = `[...document.querySelectorAll('[data-phone-detail] [data-msg-tools]')].filter((x) => getComputedStyle(x).display !== 'none')`
  const toolsBefore = await desk.ev(`${openTools}.length`)
  await desk.ev(`(() => { const m = [...document.querySelectorAll('[data-phone-detail] [id^="gm-"]')].find((x) => x.innerText.includes('Bob 说')); m?.click(); return !!m })()`)
  const tools = await waitFor(() => desk.ev(`(() => { const t = ${openTools}; return t.length === 1 ? [...t[0].querySelectorAll('button')].map((b) => ({ label: b.getAttribute('aria-label'), w: Math.round(b.getBoundingClientRect().width), h: Math.round(b.getBoundingClientRect().height) })) : null })()`))
  check('2 tapping a message brings up 回复 and 私聊 for that message only, finger-sized', toolsBefore === 0 && Array.isArray(tools) && tools[0]?.label === '回复' && tools.some((b) => String(b.label).startsWith('私聊给')) && tools.every((b) => b.w >= 32 && b.h >= 32), [toolsBefore, tools])
  await desk.ev(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)
  const toolsAway = await waitFor(async () => (await desk.ev(`${openTools}.length`)) === 0)
  await desk.ev(`(() => { const m = [...document.querySelectorAll('[data-phone-detail] [id^="gm-"]')].find((x) => x.innerText.includes('Bob 说')); m?.click(); return !!m })()`)
  await waitFor(async () => (await desk.ev(`${openTools}.length`)) === 1)
  await desk.ev(`${openTools}[0]?.querySelector('button[aria-label="回复"]')?.click()`)
  const replying = await waitFor(() => desk.ev(`${openTools}.length === 0 && (document.querySelector('[data-composer]')?.innerText ?? '').includes('回复 Bob')`))
  check('2 touching anywhere else puts them away; 回复 starts a reply to that message (shown above the box you type in) and puts them away too', toolsAway === true && replying === true, [toolsAway, replying])
  await desk.ev(`document.querySelector('[data-composer] button[aria-label="取消引用"]')?.click()`); await sleep(200)
  await tap('[data-phone-panel]')
  const panel = await waitFor(async () => (await shell()) === 'panel' && (await desk.ev(`!!document.querySelector('[data-right-panel]')`)))
  const panelText = await text('[data-right-panel]')
  check('2 变更 · 任务 opens the right panel as a page of its own (变更, 任务, 活动), with 返回', panel === true && ['变更', '任务', '活动'].every((x) => panelText.includes(x)) && (await desk.ev(`!!document.querySelector('[data-phone-back-button]')`)), panelText.slice(0, 200))
  await tap('[data-phone-back-button]')
  const backToChat = await waitFor(async () => (await shell()) === 'detail')
  await tap('[data-phone-back-button]')
  const backToList = await waitFor(async () => (await shell()) === 'main' && (await desk.ev(`!!document.querySelector('[data-phone-tabs]')`)))
  check('2 返回 goes back one step each time: from the panel to the conversation, from the conversation to the list (tabs are back)', backToChat === true && backToList === true)

  // ===== 3. 任务 =====
  await tap('[data-phone-tab="tasks"]')
  const taskList = await waitFor(async () => { const x = await text('[data-phone-list]'); return x.includes('做登录页') ? x : '' })
  check('3 the 任务 tab shows the task list (not the wide board)', !!taskList && (await tabs())[1].on && (await fits()).doc <= 390, [String(taskList).slice(0, 120), await tabs()])
  await tapRow('T-1') || await desk.ev(`(() => { const r = [...document.querySelectorAll('[data-phone-list] .cursor-pointer')].find((x) => x.offsetParent !== null && x.innerText.includes('做登录页')); r?.click(); return !!r })()`)
  const taskDetail = await waitFor(async () => (await shell()) === 'detail' && (await text('[data-phone-detail]')).includes('做登录页'))
  check('3 tapping a task opens it full-screen with 返回', taskDetail === true && (await desk.ev(`!!document.querySelector('[data-phone-back-button]')`)) && (await fits()).doc <= 390, [await shell(), (await text('[data-phone-detail]')).slice(0, 100), await fits()])
  await shot('phone-task.png')
  await tap('[data-phone-back-button]'); await sleep(300)

  // ===== 4. 活动 =====
  await tap('[data-phone-tab="activity"]')
  const act = await waitFor(async () => { const x = await text('[data-phone-shell]'); return (await shell()) === 'activity' && x.includes('Alice') && x.includes('Bob') ? x : '' })
  check('4 the 活动 tab is the activity list on its own page (filters, what Alice and Bob did)', !!act && ['全部', '改文件', '协作', '失败'].every((x) => act.includes(x)) && (await tabs())[2].on && (await fits()).doc <= 390, String(act).slice(0, 200))
  await shot('phone-activity.png')

  // ===== 5. 全部停下 =====
  await tap('[data-phone-stop]')
  const paused = await waitFor(async () => (await text('[data-phone-stop]')).trim() === '恢复 AI' && (await desk.ev(`window.bridge.getState().then((s) => s.paused)`)) === true)
  await tap('[data-phone-stop]')
  const resumed = await waitFor(async () => (await text('[data-phone-stop]')).trim() === '全部停下' && (await desk.ev(`window.bridge.getState().then((s) => s.paused)`)) === false)
  check('5 全部停下 pauses every AI from the phone and turns into 恢复 AI; tapping that resumes', paused === true && resumed === true, [paused, resumed])

  // ===== 6. 更多: all 13 pages under 更多 are laid out for phones =====
  await tap('[data-phone-tab="more"]')
  const more = await waitFor(() => desk.ev(`(() => { const m = document.querySelector('[data-phone-more]'); if (!m) return null; return [...m.querySelectorAll('[data-phone-more-item]')].map((b) => [b.getAttribute('data-phone-more-item'), b.innerText.includes('电脑版样子'), Math.round(b.getBoundingClientRect().height)]) })()`))
  const PHONE_PAGES = ['canvas', 'chat', 'changes', 'commands', 'schedules', 'files', 'search', 'settings', 'team', 'memory', 'skills', 'playground', 'audit']
  check('6 更多 lists all 13 pages with no 电脑版样子 mark left, and rows are finger-sized', J(more.map((x) => x[0])) === J(PHONE_PAGES) && more.every((x) => !x[1] && x[2] >= 44), more)
  await shot('phone-more.png')
  await tap('[data-phone-more-item="schedules"]')
  const sched = await waitFor(async () => (await shell()) === 'main' && (await desk.ev(`localStorage.getItem('wb.nav.section')`)) === 'schedules')
  check('6 定时任务 opens as a phone page (its list), with 更多 still the lit tab', sched === true && (await tabs())[3].on && (await fits()).doc <= 390, [await shell(), await tabs(), await fits()])

  // ===== 6b. pages that used to keep the desktop look and are one column now =====
  // what sticks out of the screen sideways (inside a sideways scroller that itself fits, like a wide table, is fine) and buttons too small for a finger
  const look = () => desk.ev(`(() => { const vw = window.innerWidth; const root = document.querySelector('[data-phone-shell]'); if (!root) return null; const desc = (e) => e.tagName.toLowerCase() + ' "' + (e.innerText || e.value || e.title || '').trim().slice(0, 16).replace(/\\n/g, ' ') + '"'; const sticks = [], small = []; for (const e of root.querySelectorAll('*')) { if (e.offsetParent === null) continue; const r = e.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0 || r.bottom < 0 || r.top > window.innerHeight) continue; if (r.right > vw + 1 || r.left < -1) { let p = e.parentElement, scrolled = false; while (p && p !== root) { const o = getComputedStyle(p).overflowX; const pr = p.getBoundingClientRect(); if ((o === 'auto' || o === 'scroll') && pr.right <= vw + 1 && pr.left >= -1) { scrolled = true; break } p = p.parentElement } if (!scrolled && !sticks.some((s) => s.el.contains(e))) sticks.push({ el: e, d: desc(e) + ' ' + Math.round(r.left) + '..' + Math.round(r.right) }) } if ((e.tagName === 'BUTTON' || e.tagName === 'SELECT') && e.getAttribute('role') !== 'switch' && (r.height < 30 || r.width < 30)) small.push(desc(e) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height)) } return { doc: document.documentElement.scrollWidth, sticks: sticks.slice(0, 6).map((s) => s.d), small: small.slice(0, 8) } })()`)
  const okLook = (l) => !!l && l.doc <= 390 && l.sticks.length === 0 && l.small.length === 0
  const openMore = async (s) => { await tap('[data-phone-tab="more"]'); await waitFor(() => desk.ev(`!!document.querySelector('[data-phone-more]')`)); await tap(`[data-phone-more-item="${s}"]`); return waitFor(async () => (await shell()) === 'main' && (await desk.ev(`localStorage.getItem('wb.nav.section')`)) === s) }
  const tapListRow = (label) => desk.ev(`(() => { const r = [...document.querySelectorAll('[data-phone-list] div.cursor-pointer')].find((x) => x.offsetParent !== null && x.innerText.split('\\n').map((s) => s.trim()).includes(${J(label)})); if (!r) return false; r.click(); return true })()`)
  // list -> detail -> back, for the pages that have a list on the left
  for (const [s, label, row, probe] of [
    ['team', '团队与职位', 'Alice', `!!document.querySelector('[data-phone-detail] [data-agent-tools="chat"]')`],
    ['memory', '记忆', '发布前检查', `[...document.querySelectorAll('[data-phone-detail] input')].some((i) => i.value === '发布前检查')`],
    ['skills', '技能', 'release-check', `(document.querySelector('[data-phone-detail]')?.innerText ?? '').includes('发布前要做的检查')`],
    ['playground', '工具试用', 'whoami', `(document.querySelector('[data-phone-detail]')?.innerText ?? '').includes('whoami')`]
  ]) {
    const opened = await openMore(s)
    const listed = await waitFor(async () => (await text('[data-phone-list]')).includes(row), 40)
    const l1 = await look()
    await shot(`phone-${s}-list.png`)
    const tapped = await tapListRow(row)
    const inDetail = await waitFor(async () => (await shell()) === 'detail' && (await desk.ev(probe)) === true, 40)
    await sleep(300)
    const l2 = await look()
    await shot(`phone-${s}.png`)
    // long pages scroll: the last thing on the page can be brought onto the screen
    const reach = await desk.ev(`(() => { const d = document.querySelector('[data-phone-detail]'); const all = [...d.querySelectorAll('button, input, textarea, select')].filter((e) => e.offsetParent !== null); const last = all[all.length - 1]; if (!last) return null; last.scrollIntoView({ block: 'center' }); const r = last.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight } })()`)
    await tap('[data-phone-back-button]')
    const back = await waitFor(async () => (await shell()) === 'main' && (await text('[data-phone-list]')).includes(row))
    check(`6b ${label}: its list is a phone page; tapping ${row} opens it full-screen with 返回, the last control on the page can be scrolled onto the screen, 返回 goes back to the list; nothing sticks out sideways and no button is smaller than a finger on either screen`, opened === true && listed === true && tapped === true && inDetail === true && okLook(l1) && okLook(l2) && !!reach && reach.top >= 0 && reach.bottom <= reach.vh && back === true, { opened, listed, tapped, inDetail, l1, l2, reach, back })
  }
  // one page, no list: 设置 and 审计日志
  const openedSet = await openMore('settings')
  const set = await waitFor(() => desk.ev(`(() => { const p = document.querySelector('[data-phone-single]'); const rows = [...(p?.querySelectorAll('[data-settings-row]') ?? [])]; if (!rows.length) return null; return { tabs: !!document.querySelector('[data-phone-tabs]'), back: !!document.querySelector('[data-phone-back-button]'), cols: rows.map((r) => getComputedStyle(r).gridTemplateColumns.split(' ').length), scrolls: p.scrollHeight > p.clientHeight + 100, text: p.innerText.slice(0, 2000) } })()`), 40)
  const lSet = await look()
  await shot('phone-settings.png')
  check('6b 设置 is one page in the phone layout (the tabs stay, no 返回): it scrolls, every row has its label above its content instead of beside it, nothing sticks out sideways', openedSet === true && !!set && set.tabs && !set.back && set.scrolls && set.cols.every((n) => n === 1) && set.text.includes('工作区') && okLook(lSet), { set: set && { ...set, text: set.text.slice(0, 60) }, lSet })
  const openedAud = await openMore('audit')
  const aud = await waitFor(() => desk.ev(`(() => { const p = document.querySelector('[data-phone-single]'); const t = p?.querySelector('table'); if (!t || t.rows.length < 2) return null; let s = t.parentElement; while (s && s !== p && !['auto', 'scroll'].includes(getComputedStyle(s).overflowX)) s = s.parentElement; const sr = s?.getBoundingClientRect(); return { rows: t.rows.length, tableW: Math.round(t.getBoundingClientRect().width), scrollerRight: sr ? Math.round(sr.right) : null, range: [...p.querySelectorAll('[data-audit-range] button')].map((b) => Math.round(b.getBoundingClientRect().height)), text: p.innerText.slice(0, 600) } })()`), 40)
  const lAud = await look()
  await shot('phone-audit.png')
  check('6b 审计日志 is one page in the phone layout: the calls made so far are listed, the wide table scrolls sideways inside its own box (the page does not), the filters are finger-sized', openedAud === true && !!aud && aud.rows >= 3 && aud.scrollerRight !== null && aud.scrollerRight <= 390 && aud.range.length === 4 && aud.range.every((h) => h >= 30) && aud.text.includes('Alice') && okLook(lAud), { aud: aud && { ...aud, text: aud.text.slice(0, 60) }, lAud })
  // 画布: the board fills the screen; one finger moves the view, two fingers zoom, the tools at the bottom are finger-sized
  const openedCv = await openMore('canvas')
  const cvState = () => desk.ev(`(() => { const p = document.querySelector('[data-phone-single]'); const tools = p?.querySelector('[data-cv-tools]'); const world = p?.querySelector('[data-cv-world]'); if (!tools || !world || p.querySelectorAll('[data-cv-card]').length < 2) return null; const R = (e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) } }; const map = p.querySelector('[data-cv-map]'); const t = R(tools), m = map ? R(map) : null; const k = new DOMMatrixReadOnly(getComputedStyle(world).transform); return { cards: p.querySelectorAll('[data-cv-card]').length, tools: t, map: m, overlap: !!m && !(m.right <= t.x || m.x >= t.right || m.bottom <= t.y || m.y >= t.bottom), buttons: [...tools.querySelectorAll('button')].map((b) => Math.round(Math.min(b.getBoundingClientRect().width, b.getBoundingClientRect().height))), cam: { x: Math.round(k.e), y: Math.round(k.f), z: Math.round(k.a * 1000) / 1000 }, tabs: !!document.querySelector('[data-phone-tabs]'), doc: document.documentElement.scrollWidth } })()`)
  await waitFor(() => cvState(), 60)
  await sleep(900) // the view settles (it flies to fit everything)
  const cv0 = await cvState()
  await shot('phone-canvas.png')
  check('6b 画布 is one page in the phone layout: both AI cards are on it, every tool is finger-sized and inside the screen, the small map is not under the tools, nothing sticks out sideways', openedCv === true && !!cv0 && cv0.cards >= 2 && cv0.tabs && cv0.doc <= 390 && cv0.tools.x >= 0 && cv0.tools.right <= 390 && cv0.buttons.length >= 8 && cv0.buttons.every((n) => n >= 30) && cv0.overlap === false, cv0)
  const touch = (type, pts) => desk.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: i + 1, radiusX: 4, radiusY: 4, force: 1 })) })
  const spot = await desk.ev(`(() => { for (const y of [600, 560, 640, 520, 300, 260, 220]) for (const x of [195, 120, 280]) { const e = document.elementFromPoint(x, y); if (e && e.closest('[data-phone-single]') && !e.closest('[data-cv-ui], [data-cv-card], [data-cv-frame], [data-cv-note], button')) return [x, y] } return null })()`)
  if (spot) {
    await touch('touchStart', [spot])
    for (let i = 1; i <= 6; i++) { await touch('touchMove', [[spot[0] - i * 10, spot[1] - i * 15]]); await sleep(20) }
    await touch('touchEnd', [])
    await sleep(300)
  }
  const cv1 = await cvState()
  check('6b on the 画布, dragging one finger across empty space moves the view by that much (the zoom stays)', !!spot && !!cv1 && Math.abs(cv1.cam.x - cv0.cam.x + 60) <= 10 && Math.abs(cv1.cam.y - cv0.cam.y + 90) <= 10 && cv1.cam.z === cv0.cam.z, { spot, from: cv0?.cam, to: cv1?.cam })
  await touch('touchStart', [[140, 300], [250, 300]])
  for (let i = 1; i <= 6; i++) { await touch('touchMove', [[140 - i * 10, 300], [250 + i * 10, 300]]); await sleep(20) }
  await touch('touchEnd', [])
  await sleep(300)
  const cv2 = await cvState()
  check('6b spreading two fingers zooms in (to about twice the size here); the page itself does not zoom or scroll', !!cv2 && cv2.cam.z > cv1.cam.z * 1.6 && cv2.cam.z < cv1.cam.z * 2.6 && cv2.doc <= 390 && (await viewport()) === 'width=device-width, initial-scale=1, viewport-fit=cover', { from: cv1?.cam, to: cv2?.cam })
  // 文件: explorer list -> open long-code.ts in full-screen editor (long code scrolls sideways inside editor only, page stays <= 390) -> 返回 keeps tree expanded
  const openedFiles = await openMore('files')
  const filesListed = await waitFor(async () => (await text('[data-phone-list]')).includes('long-code.ts'), 40)
  const lFiles1 = await look()
  await shot('phone-files-list.png')
  const tappedFile = await desk.ev(`(() => { const r = [...document.querySelectorAll('[data-phone-list] [data-explorer-row]')].find((x) => x.offsetParent !== null && x.innerText.includes('long-code.ts')); if (!r) return false; r.click(); return true })()`)
  const inFileDetail = await waitFor(async () => (await shell()) === 'detail' && (await desk.ev(`(document.querySelector('[data-phone-detail]')?.innerText ?? '').includes('PHONE_SEARCH_HIT_42')`)) === true, 50)
  await sleep(300)
  const fileEditor = await desk.ev(`(() => { const body = document.querySelector('[data-phone-detail] [data-editor-body]'); const scrollable = document.querySelector('[data-phone-detail] .monaco-scrollable-element'); const br = body?.getBoundingClientRect(); return { doc: document.documentElement.scrollWidth, bodyRight: br ? Math.round(br.right) : null, hasMonaco: !!scrollable, tabClose: [...document.querySelectorAll('[data-phone-detail] [data-editor-tab-close]')].map((b) => [Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]) } })()`)
  const lFiles2 = await look()
  await shot('phone-files.png')
  await tap('[data-phone-back-button]')
  const backFiles = await waitFor(async () => (await shell()) === 'main' && (await text('[data-phone-list]')).includes('long-code.ts'))
  check('6b 文件: explorer list opens as a phone page, tapping long-code.ts opens the code editor full-screen with long lines kept inside the editor box (page <= 390), finger-sized tab close button, and 返回 preserves the expanded tree', openedFiles === true && filesListed === true && tappedFile === true && inFileDetail === true && !!fileEditor && fileEditor.doc <= 390 && fileEditor.bodyRight !== null && fileEditor.bodyRight <= 390 && fileEditor.hasMonaco && fileEditor.tabClose.length >= 1 && fileEditor.tabClose.every(([w, h]) => w >= 30 && h >= 30) && okLook(lFiles1) && okLook(lFiles2) && backFiles === true, { openedFiles, filesListed, tappedFile, inFileDetail, fileEditor, lFiles1, lFiles2, backFiles })

  // 搜索: enter query -> match row appears -> tap match opens editor at file -> 返回 keeps query and results
  const openedSearch = await openMore('search')
  await desk.ev(`(() => { const inp = document.querySelector('[data-phone-list] [data-search-input]'); if (!inp) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(inp, 'PHONE_SEARCH_HIT_42'); inp.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const searchHit = await waitFor(async () => (await desk.ev(`document.querySelectorAll('[data-phone-list] [data-search-match]').length`)) >= 1, 50)
  const lSearch1 = await look()
  await shot('phone-search-list.png')
  const tappedMatch = await tap('[data-phone-list] [data-search-match]')
  const inSearchDetail = await waitFor(async () => (await shell()) === 'detail' && (await desk.ev(`(document.querySelector('[data-phone-detail]')?.innerText ?? '').includes('PHONE_SEARCH_HIT_42')`)) === true, 50)
  await sleep(300)
  const lSearch2 = await look()
  await shot('phone-search.png')
  await tap('[data-phone-back-button]')
  const backSearch = await waitFor(async () => (await shell()) === 'main' && (await desk.ev(`document.querySelector('[data-phone-list] [data-search-input]')?.value`)) === 'PHONE_SEARCH_HIT_42' && (await desk.ev(`document.querySelectorAll('[data-phone-list] [data-search-match]').length`)) >= 1, 40)
  check('6b 搜索: query finds long-code.ts with finger-sized controls and rows, tapping the match opens the file in full-screen editor, and 返回 preserves both the query and match list', openedSearch === true && searchHit === true && tappedMatch === true && inSearchDetail === true && okLook(lSearch1) && okLook(lSearch2) && backSearch === true, { openedSearch, searchHit, tappedMatch, inSearchDetail, lSearch1, lSearch2, backSearch })

  await tap('[data-phone-tab="more"]'); await waitFor(() => desk.ev(`!!document.querySelector('[data-phone-more]')`))

  // ===== 7. choosing the desktop look for everything, and coming back =====
  await tap('[data-phone-desktop]')
  const forced = await waitFor(async () => (await desk.ev(`localStorage.getItem('wb.layout.phone')`).catch(() => null)) === '0' && (await shell().catch(() => 'x')) === null && (await desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`).catch(() => false)) === true, 60, 250)
  check('7 整个界面都用电脑版样子 switches the whole thing to the desktop layout and remembers it', forced === true, [await desk.ev(`localStorage.getItem('wb.layout.phone')`), await shell()])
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
