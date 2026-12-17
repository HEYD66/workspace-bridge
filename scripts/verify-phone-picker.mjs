// The 参与 / 子代理 picker in the group header on a phone (user report, MCP #1381): its list used to open leftwards from a
// button that sits at the left edge of a phone screen, so the tick boxes and avatars were cut off.
// Checked on an isolated instance with 16 AIs (so the list has to scroll): the ordinary desktop window first (the list must
// still open leftwards from the button at the right of the header), then the phone layout at 390 x 844, 320 x 480 and a low
// 390 x 420 screen, and 代理模式 at 320 x 480 where the 子代理 button sits in the middle of the row:
// the whole list is on the screen, a long list scrolls, the tick boxes, 取消 and 确定 can be hit, and ticking still works.
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-phone-picker.mjs <out dir> [screenshot dir]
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

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vpp-'))
const wsA = path.join(base, 'alpha'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(wsA, 'keep.txt'), 'line one\n')
const NAMES = ['Alice', 'Bob', 'arena-002-gemini-4-carbon-high', 'arena-005-gpt-6.2Astramax', 'arena-006-fable52high', 'gemini-lite', 'arena-006-claude-fable-5.2-high', 'arena-007-claude-fable-5.2-high', 'arena-实例8', 'deepseek-001', '实例6', 'arena-实例9', 'arena-实例4-半死', 'deepseek-002', 'arena-实例5-半死', '最后一个']
const COLORS = ['#60a5fa', '#f472b6', '#a78bfa', '#34d399', '#fbbf24', '#f87171']
const tokenOf = (i) => 'wb_vpp_' + String.fromCharCode(97 + i).repeat(22)
let appPid

async function connect(token, port) {
  const c = new Client({ name: 'vpp', version: '1' })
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
  const J = JSON.stringify
  const waitFor = async (fn, tries = 30, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v) return v; await sleep(gap) } return v }
  const PORT = await freePort(), CDP = await freePort()
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ workspaces: [{ id: 'w_aaaa0001', name: 'alpha-proj', root: wsA }], activeWorkspaceId: 'w_aaaa0001', host: '127.0.0.1', port: PORT,
    agents: NAMES.map((name, i) => ({ id: `a-${i + 1}`, name, color: COLORS[i % COLORS.length], token: tokenOf(i), createdAt: Date.now() })) }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  // the three switches keep the test window drawing when it is covered or the display is off
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`, '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, ELECTRON_RENDERER_URL: '', WB_EXIT_PROBE_URL: 'off' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  const desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page in the desktop window')
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await Promise.race([desk.send('Page.captureScreenshot', { format: 'png' }), sleep(10000).then(() => null)]); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }
  const A = await connect(tokenOf(0), PORT)
  await A.call('whoami')
  await A.call('chat_send', { channel: 'ws:w_aaaa0001', text: 'Alice 说：我先看构建脚本' })
  await sleep(400)

  // everything about the open list, measured in the page (root: '' on the desktop, '[data-phone-detail] ' on the phone)
  const measure = (root, pick = '[data-part-picker]') => desk.ev(`(() => {
    const q = (s) => document.querySelector(${J(root)} + s)
    const b = q(${J(pick)}), l = q('[data-sub-list]')
    if (!b || !l) return null
    const R = (el) => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) } }
    const hit = (el) => { const r = el.getBoundingClientRect(); const e = document.elementFromPoint(r.left + Math.min(14, r.width / 2), r.top + r.height / 2); return !!e && (el === e || el.contains(e)) }
    const options = [...l.querySelectorAll('[data-sub-option]')]
    const box = l.querySelector('[data-sub-options]') ?? options[0]?.parentElement
    const acts = [...(l.querySelector('[data-sub-actions]') ?? l.lastElementChild).querySelectorAll('button')]
    return { vw: window.innerWidth, vh: window.innerHeight, doc: document.documentElement.scrollWidth, side: l.getAttribute('data-side'), text: b.innerText.replace(/\\s+/g, ' ').trim(), btn: R(b), list: R(l), n: options.length,
      opt0: options[0] ? { ...R(options[0]), hit: hit(options[0]) } : null,
      box: box ? { h: box.clientHeight, scrollH: box.scrollHeight } : null,
      cancel: acts[0] ? { ...R(acts[0]), hit: hit(acts[0]) } : null, apply: acts[1] ? { ...R(acts[1]), hit: hit(acts[1]), disabled: acts[1].disabled } : null }
  })()`)
  const openList = async (root, pick = '[data-part-picker]') => { await desk.ev(`document.querySelector(${J(root)} + ${J(pick)})?.click()`); await waitFor(() => measure(root, pick), 20, 100); await sleep(250); return measure(root, pick) }
  const listGone = () => waitFor(async () => (await desk.ev(`!document.querySelector('[data-sub-list]')`)) === true, 20, 100)
  const closeList = async (root, pick = '[data-part-picker]') => { await desk.ev(`document.querySelector(${J(root)} + ${J(pick)})?.click()`); return listGone() }
  // untick the last name: 确定 becomes live; measure, then 取消 (nothing is changed)
  const untickLastThenCancel = async (root, pick = '[data-part-picker]') => {
    await desk.ev(`(() => { const o = [...document.querySelectorAll(${J(root + '[data-sub-list] [data-sub-option]')})]; o[o.length - 1].click(); return 1 })()`)
    const m = await waitFor(async () => { const x = await measure(root, pick); return x?.apply?.disabled === false ? x : null }, 20, 100)
    await desk.ev(`(() => { document.querySelector(${J(root + '[data-sub-list] [data-sub-actions]')}).querySelectorAll('button')[0].click(); return 1 })()`)
    await listGone()
    return m
  }
  // the list and the button that opens it are both on the screen, and the page has not grown wider than the screen
  const onScreen = (m) => !!m && m.list.left >= 0 && m.list.right <= m.vw && m.list.top >= 0 && m.list.bottom <= m.vh && m.btn.left >= 0 && m.btn.right <= m.vw && m.doc <= m.vw
  const inView = (r, m) => !!r && r.left >= 0 && r.right <= m.vw && r.top >= 0 && r.bottom <= m.vh
  // the first tick box and 取消 can be hit; 确定 is on the screen (it is greyed out until a tick changes: see untickLastThenCancel)
  const reachable = (m) => !!m && !!m.opt0 && m.opt0.left >= 0 && m.opt0.hit === true && inView(m.cancel, m) && m.cancel.hit === true && inView(m.apply, m)
  const applyLive = (m) => !!m && m.apply.disabled === false && m.apply.hit === true && inView(m.apply, m)
  // scroll the names to the end: the last one comes into view and can be hit
  const lastReachable = (root) => desk.ev(`(() => { const l = document.querySelector(${J(root + '[data-sub-list]')}); const options = [...l.querySelectorAll('[data-sub-option]')]; const box = l.querySelector('[data-sub-options]') ?? options[0].parentElement; box.scrollTop = box.scrollHeight; const last = options[options.length - 1]; const r = last.getBoundingClientRect(), br = box.getBoundingClientRect(); const e = document.elementFromPoint(r.left + 14, r.top + r.height / 2); return { inBox: r.top >= br.top - 1 && r.bottom <= br.bottom + 1, hit: !!e && last.contains(e), name: last.innerText.replace(/\\s+/g, ' ').trim(), scrolled: box.scrollTop > 0 } })()`)

  // ===== 0. the ordinary desktop window: unchanged, the list opens leftwards from the button =====
  await waitFor(() => desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`), 80, 250)
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'group'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-part-picker]')`).catch(() => false), 80, 250)
  await sleep(600)
  const d0 = await openList('')
  check('0 desktop: the 参与 list still opens leftwards from the button (right edges line up), inside the window, all 16 AIs listed', !!d0 && (d0.side === 'right' || d0.side === null) && Math.abs(d0.list.right - d0.btn.right) <= 2 && onScreen(d0) && d0.n === 16 && d0.text.includes('全部 16'), d0)
  await shot('picker-desktop.png')
  await closeList('')

  // ===== 1. the phone layout, 390 x 844 =====
  await desk.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await desk.ev(`(localStorage.setItem('wb.layout.phone', '1'), localStorage.setItem('wb.nav.section', 'overview'), localStorage.setItem('wb.projects.expanded', ${J(J(['w_aaaa0001']))}), location.reload(), 1)`)
  await waitFor(async () => (await desk.ev(`document.querySelector('[data-phone-shell]')?.getAttribute('data-phone-shell') ?? null`).catch(() => null)) !== null, 80, 250)
  await sleep(700)
  await desk.ev(`(() => { const r = [...document.querySelectorAll('[data-phone-list] div.cursor-pointer')].find((x) => x.offsetParent !== null && x.innerText.trim().startsWith('群聊')); if (!r) return false; r.click(); return true })()`)
  const P = '[data-phone-detail] '
  await waitFor(() => desk.ev(`!!document.querySelector(${J(P + '[data-part-picker]')})`), 40, 200)
  await sleep(400)
  const p1 = await openList(P)
  await shot('picker-phone-390.png')
  check('1 phone 390 wide: the whole list is on the screen (left edge, tick boxes, right edge, bottom); the button sits at the left so the list opens to the right', onScreen(p1) && p1.btn.left < 60 && p1.side === 'left' && p1.list.left >= p1.btn.left - 2 && p1.n === 16, p1)
  check('1 the first tick box, 取消 and 确定 can all be hit with a finger; rows are at least 40 px tall, the two buttons at least 36', reachable(p1) && p1.opt0.h >= 40 && p1.cancel.h >= 36 && p1.apply.h >= 36, p1)
  const last1 = await lastReachable(P)
  check('1 sixteen names do not fit: the names scroll inside the list, and the last one can be reached', !!p1 && p1.box.scrollH > p1.box.h + 20 && last1.scrolled && last1.inBox && last1.hit && last1.name.includes('最后一个'), [p1 && p1.box, last1])
  // ticking still works: untick the last one, 确定 -> the button says 15/16; 取消 leaves it alone; 全选 + 确定 puts it back
  await desk.ev(`(() => { const o = [...document.querySelectorAll(${J(P + '[data-sub-list] [data-sub-option]')})]; o[o.length - 1].click(); return 1 })()`)
  const p1b = await measure(P)
  await desk.ev(`(() => { const a = document.querySelector(${J(P + '[data-sub-list] [data-sub-actions]')}).querySelectorAll('button'); a[1].click(); return 1 })()`)
  const gone1 = await listGone()
  const text1 = await waitFor(async () => { const t = await desk.ev(`document.querySelector(${J(P + '[data-part-picker]')})?.innerText.replace(/\\s+/g, ' ').trim() ?? ''`); return t.includes('15/16') ? t : null }, 30, 100)
  const p1c = await openList(P)
  await desk.ev(`(() => { const o = [...document.querySelectorAll(${J(P + '[data-sub-list] [data-sub-option]')})]; o[0].click(); const a = document.querySelector(${J(P + '[data-sub-list] [data-sub-actions]')}).querySelectorAll('button'); a[0].click(); return 1 })()`)
  const gone1c = await listGone()
  const text1c = await desk.ev(`document.querySelector(${J(P + '[data-part-picker]')})?.innerText.replace(/\\s+/g, ' ').trim() ?? ''`)
  check('1 ticking still means what it meant: untick one (确定 lights up and can be hit) + 确定 -> 15/16; untick another + 取消 -> still 15/16', applyLive(p1b) && gone1 === true && !!text1 && !!p1c && gone1c === true && text1c.includes('15/16'), [p1b && p1b.apply, text1, text1c])
  await openList(P)
  // 全选 first, 确定 in a later step: 确定 is disabled until the page has taken the new ticks in
  await desk.ev(`(() => { const l = document.querySelector(${J(P + '[data-sub-list]')}); (l.querySelector('[data-sub-all]') ?? l).querySelector('button').click(); return 1 })()`)
  await waitFor(async () => (await measure(P))?.apply?.disabled === false, 20, 100)
  await desk.ev(`(() => { document.querySelector(${J(P + '[data-sub-list] [data-sub-actions]')}).querySelectorAll('button')[1].click(); return 1 })()`)
  await listGone()
  const text1d = await waitFor(async () => { const t = await desk.ev(`document.querySelector(${J(P + '[data-part-picker]')})?.innerText.replace(/\\s+/g, ' ').trim() ?? ''`); return t.includes('全部 16') ? t : null }, 30, 100)
  check('1 全选 + 确定 puts everyone back (全部 16)', !!text1d, text1d)

  // ===== 2. a narrow, low phone, 320 x 480 =====
  await desk.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 480, deviceScaleFactor: 2, mobile: true })
  await sleep(600)
  const p2 = await openList(P)
  await shot('picker-phone-320.png')
  const last2 = await lastReachable(P)
  const p2b = await untickLastThenCancel(P)
  check('2 phone 320 x 480: the whole list is on the screen, the tick boxes and 取消 can be hit, the names scroll to the last one, and 确定 can be hit once a tick changes', onScreen(p2) && reachable(p2) && p2.box.h >= 72 && p2.box.scrollH > p2.box.h + 20 && last2.inBox && last2.hit && applyLive(p2b), [p2, last2, p2b && p2b.apply])

  // ===== 3. a low screen, 390 x 420 (phone held sideways, or the keyboard up) =====
  await desk.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 420, deviceScaleFactor: 2, mobile: true })
  await sleep(600)
  const p3 = await openList(P)
  await shot('picker-phone-low.png')
  const last3 = await lastReachable(P)
  const p3b = await untickLastThenCancel(P)
  check('3 a low screen (420 px): the list gets shorter instead of running off the bottom; 取消 and 确定 stay on the screen, the names still scroll to the last one', onScreen(p3) && reachable(p3) && p3.box.h >= 72 && p3.box.h < p1.box.h && p3.box.scrollH > p3.box.h + 20 && last3.inBox && last3.hit && applyLive(p3b), [p3, last3, p3b && p3b.apply])

  // ===== 4. 代理模式 at 320 x 480: the 主脑 box takes the left of the row, the 子代理 button comes after it =====
  await desk.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 480, deviceScaleFactor: 2, mobile: true })
  const led = await desk.ev(`window.bridge.setGroupChatLead('ws:w_aaaa0001', 'a-1').then(() => 'ok', (e) => String(e.message ?? e))`)
  const SUB = '[data-sub-picker]'
  await waitFor(() => desk.ev(`(() => { const b = document.querySelector(${J(P + SUB)}); return !!b && !b.disabled })()`), 40, 150)
  await sleep(600)
  const p4 = await openList(P, SUB)
  await shot('picker-phone-subs-320.png')
  const last4 = await lastReachable(P)
  const p4b = await untickLastThenCancel(P, SUB)
  const row4 = await desk.ev(`[...document.querySelectorAll(${J(P + '[data-mode-row] button, ' + P + '[data-mode-row] select, ' + P + '[data-mode-row] [data-info-tip]')})].filter((x) => x.offsetParent !== null).map((x) => { const r = x.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)] })`)
  check('4 代理模式 at 320 x 480: every control of that row (主脑, 子代理, 成员, the two ways of working, ⓘ) is on the screen: the row wraps instead of running off the right edge', Array.isArray(row4) && row4.length >= 5 && row4.every(([l, r]) => l >= 0 && r <= 320), row4)
  check('4 代理模式 at 320 x 480, 15 candidates: the whole 子代理 list is on the screen, the first tick box, the last name, 取消 and (after a change) 确定 can all be hit', led === 'ok' && onScreen(p4) && p4.n === 15 && reachable(p4) && p4.box.scrollH > p4.box.h + 20 && last4.inBox && last4.hit && applyLive(p4b), [led, p4, last4, p4b && p4b.apply])
  // the same picker with room on neither side: push the button to the middle of a 320 px screen and open it again
  await desk.ev(`(() => { const b = document.querySelector(${J(P + SUB)}); const w = b.parentElement; w.style.marginLeft = Math.max(0, 96 - Math.round(w.getBoundingClientRect().left)) + 'px'; return 1 })()`)
  await sleep(250)
  const p5 = await openList(P, SUB)
  await shot('picker-phone-subs-middle.png')
  check('4 with the button in the middle of a 320 px screen (no room on either side) the list is moved onto the screen instead of being cut off', onScreen(p5) && p5.side === 'shift' && p5.btn.left > 60 && reachable(p5), p5)
  await closeList(P, SUB)
  const doc = await desk.ev(`[document.documentElement.scrollWidth, window.innerWidth]`)
  check('4 nothing sticks out of the page sideways', doc[0] <= doc[1], doc)
  await A.close().catch(() => undefined)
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
