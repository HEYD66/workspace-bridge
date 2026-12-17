// T-51 独立验收（新 006）：值守报到只留大厅；等消息照旧收所有获准的群。
//
// 看什么：
//   1 磁盘上的旧身份原来设了值守群（项目群、另开的私群，而且现在都还进得去）：新握手不再指向那里，值守群那一行是大厅
//   2 不补催报到：老身份（说不清发没发过言）、在大厅发过言的、只在原来的值守群发过言的、设过值守群但从没接入的，握手都不写「先报到一次」；
//     没设过值守群的全新身份照旧写（口径见 MCP 群 #1260）
//   3 等待没变：不传 channel 的 chat_wait 收得到项目群、私群里的消息；进不去的项目里的消息收不到
//   4 已有成员的详情里没有「值守群」下拉；默认项目照旧能改；开关值守不动别的设置和项目名单
//   5 新建表单里没有「值守群」下拉；默认项目照旧能选，建出来的身份握手在大厅
//   6 老接口再传 dutyChannel 也设不回去
//
// 怎么造「旧磁盘身份」：同一份临时数据目录起两次。第一次用界面接口建身份、建群、发言，然后结束进程；
// 在 config.json 里给这些身份补上 dutyChannel（就是旧版写下的样子）；第二次起来再看握手和界面。
// Seed 是直接写在 config.json 里的（没有发言记录可查的老身份）。
//
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-duty-lobby-only.mjs <out dir> [screenshot dir]
// Isolated: temp data dir, random ports, no tunnel. Kills only the Electron tree it started. 不要点、不要最小化弹出来的窗口。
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
const J = JSON.stringify
let pass = 0, fail = 0
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + String(typeof detail === 'string' ? detail : J(detail)).slice(0, 1400)}`) }
const info = (name, detail) => console.log(`      [信息] ${name}：${String(typeof detail === 'string' ? detail : J(detail)).slice(0, 900)}`)
const waitFor = async (fn, tries = 40, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v && !v.__error) return v; await sleep(gap) } return v }

async function cdp(port, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page')
      if (page) {
        const sock = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((r) => sock.addEventListener('open', r, { once: true }))
        let id = 0; const pending = new Map()
        sock.addEventListener('message', (e) => { const m = JSON.parse(String(e.data)); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } })
        // 窗口被最小化时输入事件等不到回应：20 秒没回就当失败，不一直挂着
        const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; const t = setTimeout(() => { pending.delete(i); resolve({ __timeout: method }) }, 20000); pending.set(i, (m) => { clearTimeout(t); resolve(m.result ?? m.error) }); sock.send(J({ id: i, method, params })) })
        const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r?.__timeout ? { __error: 'timeout' } : r?.exceptionDetails ? { __error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text } : r?.result?.value }
        return { send, ev, close: () => { try { sock.close() } catch { /* gone */ } } }
      }
    } catch { /* not yet */ }
    await sleep(250)
  }
  return null
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vlob-'))
const wsA = path.join(base, 'proj-a'), wsB = path.join(base, 'proj-b'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, wsB, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(wsA, 'in-a.txt'), 'a\n')
fs.writeFileSync(path.join(wsB, 'in-b.txt'), 'b\n')
const SEED_TOKEN = 'wb_vlob_aaaaaaaaaaaaaaaaaaaaa', PEER_TOKEN = 'wb_vlob_bbbbbbbbbbbbbbbbbbbbb'
const A = 'w_10ba0001', B = 'w_10bb0001'
const CH_A = `ws:${A}`, CH_B = `ws:${B}`
const FIRST = '先报到一次', GONE = '原指定的群现在不可用'
const cfgPath = path.join(data, 'config.json')
const readCfg = () => JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
let appPid, PORT

async function launch() {
  const CDP = await freePort()
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`, '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, WB_EXIT_PROBE_URL: 'off', ELECTRON_RENDERER_URL: '' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  const desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page in the desktop window')
  await desk.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await waitFor(() => desk.ev(`typeof window.bridge?.setWorkspaceMembers === 'function' && document.readyState === 'complete'`), 60)
  return desk
}
async function stop(desk) {
  desk?.close()
  if (appPid) { try { execFileSync('taskkill', ['/PID', String(appPid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* gone */ } }
  appPid = undefined
  for (let i = 0; i < 40; i++) { try { await fetch(`http://127.0.0.1:${PORT}/health`); await sleep(250) } catch { break } }
  await sleep(1000)
}

const connectAs = async (token) => { const cl = new Client({ name: 'vt51', version: '1' }); await cl.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return cl }
const textOf = (r) => (r?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
/** 握手：开场说明里「值守群：」那一行，和它前面的入口几行 */
const shake = async (token) => {
  const cl = await connectAs(token)
  const ins = cl.getInstructions() ?? ''
  await cl.close()
  const lines = ins.split('\n')
  const i = lines.findIndex((l) => l.startsWith('值守群：'))
  return { line: i >= 0 ? lines[i] : null, entry: lines.slice(0, i >= 0 ? i + 1 : 2).join('\n'), at: i }
}
const toLobby = (h) => !!h?.line && h.line.startsWith('值守群：大厅（channel=general）')
/** 不传 channel 等消息，直到看见 want 里的字；返回看到的全部文字 */
const waitAll = async (cl, want, rounds = 10) => {
  let seen = ''
  for (let i = 0; i < rounds && !seen.includes(want); i++) {
    const r = await cl.callTool({ name: 'chat_wait', arguments: { timeout_ms: 6000 } })
    seen += '\n' + textOf(r)
  }
  return seen
}
/** 在等到的文字里找带 marker 的那条消息在哪个频道（回包是 JSON 就按字段找，不是就返回 undefined） */
const channelOf = (seen, marker) => {
  const found = []
  const walk = (o) => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) return o.forEach(walk); if (typeof o.text === 'string' && o.text.includes(marker) && typeof o.channel === 'string') found.push(o.channel); Object.values(o).forEach(walk) }
  for (const chunk of seen.split('\n【')) { const a = chunk.indexOf('{'), b = chunk.lastIndexOf('}'); if (a >= 0 && b > a) { try { walk(JSON.parse(chunk.slice(a, b + 1))) } catch { /* 不是 JSON */ } } }
  return found[0]
}

async function main() {
  PORT = await freePort()
  // Seed：直接写在磁盘上的老身份（没有「从创建起就在记」的发言记录），值守开着
  fs.writeFileSync(cfgPath, J({ workspaces: [{ id: A, name: 'proj-a', root: wsA }, { id: B, name: 'proj-b', root: wsB }], activeWorkspaceId: A, host: '127.0.0.1', port: PORT, roles: [],
    agents: [{ id: 'a-seed', name: 'Seed', color: '#60a5fa', token: SEED_TOKEN, createdAt: Date.now(), duty: true }, { id: 'a-peer', name: 'Peer', color: '#f97316', token: PEER_TOKEN, createdAt: Date.now() }] }))
  console.log(`candidate ${OUT}\n`)

  // ===== 第一次起来：建身份、建群、留下发言记录 =====
  let desk = await launch()
  const mk = (name) => desk.ev(`window.bridge.createAgent(${J(name)}, undefined, false, { defaultWorkspace: 'none', duty: true }).then((a) => a.id, (e) => ({ __error: String(e?.message ?? e) }))`)
  await desk.ev(`window.bridge.setWorkspaceMembers(${J(B)}, ['a-peer']).then(() => 'ok', (e) => 'ERR ' + (e?.message ?? e))`)
  const ids = {}
  for (const n of ['Priv', 'Moved', 'Fresh', 'Never']) ids[n] = await mk(n)
  const priv = await desk.ev(`window.bridge.newGroupChatThread(${J(A)}, { title: 'priv-room', participants: [${J(ids.Priv)}, 'a-peer'] }).then((c) => c.id, (e) => ({ __error: String(e?.message ?? e) }))`)
  await waitFor(() => { try { const c = readCfg(); return ['Priv', 'Moved', 'Fresh', 'Never'].every((n) => c.agents.some((a) => a.name === n && a.token)) } catch { return false } }, 40)
  const tok = Object.fromEntries(readCfg().agents.map((a) => [a.name, a.token]))
  const say = async (token, channel, text) => { const cl = await connectAs(token); const r = await cl.callTool({ name: 'chat_send', arguments: { channel, text } }); await cl.close(); return !r.isError }
  const said1 = await say(tok.Priv, 'general', 'Priv 在大厅说过一句')
  const said2 = await say(tok.Moved, CH_A, 'Moved 在 proj-a 的群里报过到')
  await sleep(1200)
  check('0a 准备：隔离实例里建了 4 个开着值守的新身份、一个只有 Priv 和 Peer 的私群；Priv 在大厅发过言，Moved 只在 proj-a 的群里发过言', Object.values(ids).every((x) => typeof x === 'string') && typeof priv === 'string' && priv.startsWith(`${CH_A}.c_`) && said1 && said2, [ids, priv, said1, said2])
  await stop(desk)

  // ===== 两次之间：把旧版会写下的 dutyChannel 补到磁盘上 =====
  const cfg = readCfg()
  const preset = { Seed: CH_A, Priv: priv, Moved: CH_A, Never: CH_A }
  for (const a of cfg.agents) if (preset[a.name]) { a.duty = true; a.dutyChannel = preset[a.name] }
  fs.writeFileSync(cfgPath, J(cfg, null, 2))
  const mine = (list) => J(list.filter((x) => x[0] === A || x[0] === B))
  const membersBefore = mine(cfg.workspaces.map((w) => [w.id, w.members ?? null]))
  check('0b 准备：磁盘上 Seed、Moved、Never 的值守群是 proj-a 的群，Priv 的是那个私群；proj-a 对谁都开放，proj-b 只有 Peer', ['Seed', 'Priv', 'Moved', 'Never'].every((n) => readCfg().agents.find((a) => a.name === n)?.dutyChannel === preset[n]) && membersBefore === J([[A, null], [B, ['a-peer']]]), readCfg().agents.map((a) => [a.name, a.duty, a.dutyChannel]))

  // ===== 第二次起来：握手 =====
  desk = await launch()
  const hSeed = await shake(SEED_TOKEN), hPriv = await shake(tok.Priv), hMoved = await shake(tok.Moved), hFresh = await shake(tok.Fresh), hNever = await shake(tok.Never)
  for (const [n, h] of [['Seed', hSeed], ['Priv', hPriv], ['Moved', hMoved], ['Fresh', hFresh], ['Never', hNever]]) console.log(`      [握手 ${n}] ${h.line}`)
  check('1a 老身份 Seed 原来的值守群是 proj-a 的群（现在还进得去）：握手的值守群那一行是大厅，入口几行里没有那个群的名字和频道号', toLobby(hSeed) && !hSeed.entry.includes(CH_A) && !hSeed.entry.includes('proj-a'), hSeed)
  check('1b Priv 原来的值守群是私群（它还在里面）：握手的值守群那一行是大厅，入口几行里没有私群的名字和频道号', toLobby(hPriv) && !hPriv.entry.includes(priv) && !hPriv.entry.includes('priv-room') && !hPriv.entry.includes(CH_A), hPriv)
  check('1c Moved、Never 原来的值守群是 proj-a 的群：握手的值守群那一行是大厅', toLobby(hMoved) && toLobby(hNever) && !hMoved.entry.includes(CH_A) && !hNever.entry.includes(CH_A), [hMoved, hNever])
  check('1d 那些群都还能用，握手里没有「原指定的群现在不可用」这句不实的话', [hSeed, hPriv, hMoved, hNever].every((h) => h.line && !h.entry.includes(GONE)), [hSeed.line, hPriv.line, hMoved.line, hNever.line])
  check('2a 老身份 Seed 说不清发没发过言：不催它报到', !!hSeed.line && !hSeed.line.includes(FIRST), hSeed.line)
  check('2b Priv 以前在大厅发过言：不催它报到', !!hPriv.line && !hPriv.line.includes(FIRST), hPriv.line)
  check('2c Moved 以前只在原来的值守群报过到、没在大厅发过言：也不催它去大厅补报到', !!hMoved.line && !hMoved.line.includes(FIRST), hMoved.line)
  check('2d 全新身份 Fresh（没设过值守群、哪里都没发过言）：值守群是大厅，照旧写着先报到一次', toLobby(hFresh) && hFresh.line.includes(FIRST), hFresh.line)
  // 005 #1260 定的口径：旧身份只要还带着非大厅的预设，就不因为这次改地点被催去大厅补报到，哪怕它从没接入过
  check('2e Never 设过值守群、但哪里都没发过言（建了从没接入）：也不当成新建身份，不催它报到', !!hNever.line && !hNever.line.includes(FIRST), hNever.line)

  // ===== 等待照旧收所有获准的群 =====
  const post = (channel, text) => desk.ev(`window.bridge.sendGroupChat({ channel: ${J(channel)}, text: ${J(text)} }).then((m) => m.channel ?? 'sent', (e) => ({ __error: String(e?.message ?? e) }))`)
  const cs = await connectAs(SEED_TOKEN)
  const pB = await post(CH_B, 'MARK-B 这条在 Seed 进不去的 proj-b')
  const pA = await post(CH_A, 'MARK-A 这条在 proj-a 的群')
  const seenSeed = await waitAll(cs, 'MARK-A')
  await cs.close()
  const chA = channelOf(seenSeed, 'MARK-A')
  check('3a Seed 不传 channel 等消息：收到了 proj-a 群里的那条（频道是 proj-a 的群）；它进不去的 proj-b 里的那条没收到', seenSeed.includes('MARK-A') && (chA === undefined ? seenSeed.includes(CH_A) : chA === CH_A) && !seenSeed.includes('MARK-B'), [pA, pB, chA, seenSeed.slice(0, 700)])
  const cpv = await connectAs(tok.Priv)
  const pP = await post(priv, 'MARK-P 这条在私群')
  const seenPriv = await waitAll(cpv, 'MARK-P')
  await cpv.close()
  const chP = channelOf(seenPriv, 'MARK-P')
  check('3b Priv 不传 channel 等消息：收到了私群里的那条（频道是那个私群）', seenPriv.includes('MARK-P') && (chP === undefined ? seenPriv.includes(priv) : chP === priv), [pP, chP, seenPriv.slice(0, 700)])

  // ===== 界面 =====
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await Promise.race([desk.send('Page.captureScreenshot', { format: 'png' }), sleep(10000)]); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }
  const stateOf = () => desk.ev(`window.bridge.getState().then((s) => ({ agents: s.agents.map((a) => ({ id: a.id, name: a.name, defaultWorkspace: a.defaultWorkspace ?? null, duty: a.duty ?? null, dutyChannel: a.dutyChannel ?? null })), ws: s.workspaces.map((w) => [w.id, w.members ?? null]) }))`)
  const choose = (sel, value) => desk.ev(`(() => { const s = document.querySelector(${J(sel)}); if (!s) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${J(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
  /** 页面上和「选值守群」有关的东西：带群频道选项的下拉、单独写着「值守群」的标签、「原来选的群用不了」的提醒 */
  const dutyPicker = () => desk.ev(`(() => { const vis = (e) => e.getClientRects().length > 0; const sels = [...document.querySelectorAll('main select')].filter(vis); const withCh = sels.filter((s) => [...s.options].some((o) => o.value === 'general' || o.value.startsWith('ws:') || o.textContent.includes('没指定群'))).map((s) => [...s.options].map((o) => o.textContent.trim())); const label = [...document.querySelectorAll('main span, main label, main div')].some((e) => vis(e) && e.childElementCount === 0 && e.textContent.trim() === '值守群'); return { selects: sels.length, channelSelects: withCh, marked: !!document.querySelector('[data-agent-duty-channel], [data-new-agent-duty-channel]'), label, gone: !!document.querySelector('[data-agent-duty-gone]'), lines: (document.querySelector('main')?.innerText ?? '').split('\\n').map((s) => s.trim()).filter((s) => s.includes('值守群')) } })()`)
  const noPicker = (p) => !!p && p.channelSelects.length === 0 && p.marked === false && p.label === false && p.gone === false
  const clickReal = async (sel) => {
    const r = await desk.ev(`(() => { const b = document.querySelector(${J(sel)}); if (!b) return null; b.scrollIntoView({ block: 'center' }); const q = b.getBoundingClientRect(); return { w: q.width, h: q.height } })()`)
    if (!r || !r.w || !r.h) return false
    await sleep(150)
    const p = await desk.ev(`(() => { const q = document.querySelector(${J(sel)}).getBoundingClientRect(); const x = q.left + q.width / 2, y = q.top + q.height / 2; const e = document.elementFromPoint(x, y); return { x, y, hit: !!e && !!e.closest(${J(sel)}) } })()`)
    if (p?.hit !== true) return false
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) { const a = await desk.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) }); if (a?.__timeout) return false }
    return true
  }

  // 4 已有成员的详情
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'team'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('button[title="新建接入身份"]')`), 60)
  const opened = await waitFor(() => desk.ev(`(() => { const el = [...document.querySelectorAll('div.cursor-pointer')].find((d) => d.innerText.split('\\n').map((s) => s.trim()).includes('Seed')); if (!el) return false; el.click(); return true })()`), 60, 250)
  const duty4 = await waitFor(() => desk.ev(`(() => { const l = document.querySelector('[data-agent-duty]'); return l ? { checked: l.querySelector('input').checked, disabled: l.querySelector('input').disabled } : null })()`), 40)
  await sleep(800)
  const p4 = await dutyPicker()
  await shot('t51-member-detail.png')
  check('4a 打开 Seed 的详情：「接入后进群值守」勾着；页面上没有选值守群的下拉、没有单独的「值守群」标签、没有「原来选的群用不了」的提醒', opened === true && duty4?.checked === true && noPicker(p4), [opened, duty4, p4])
  if (p4?.lines?.length) info('详情页里带「值守群」三个字的句子', p4.lines)
  const ws4 = await desk.ev(`(() => { const s = document.querySelector('[data-agent-default-ws]'); return s ? { value: s.value, options: [...s.options].map((o) => o.value) } : null })()`)
  await choose('[data-agent-default-ws]', A)
  const saved4 = await waitFor(async () => { const s = await stateOf(); return s.agents.find((a) => a.id === 'a-seed')?.defaultWorkspace === A ? s : null }, 30)
  check('4b 详情里「默认项目」下拉还在，改成 proj-a 存得上', !!ws4 && ws4.options.includes(A) && !!saved4, [ws4, saved4?.agents?.find((a) => a.id === 'a-seed')])
  await desk.ev(`document.querySelector('[data-agent-duty] input').click()`)
  const off4 = await waitFor(async () => { const s = await stateOf(); return s.agents.find((a) => a.id === 'a-seed')?.duty !== true ? s : null }, 30)
  const hOff = await shake(SEED_TOKEN)
  await desk.ev(`document.querySelector('[data-agent-duty] input').click()`)
  const on4 = await waitFor(async () => { const s = await stateOf(); return s.agents.find((a) => a.id === 'a-seed')?.duty === true ? s : null }, 30)
  await sleep(500)
  const p4c = await dutyPicker()
  const hOn = await shake(SEED_TOKEN)
  check('4c 在详情里把值守关掉再打开：关着时握手没有值守入口；再开以后仍是大厅、不催报到，页面上还是没有值守群下拉；默认项目还是 proj-a；两个项目的名单没变', !!off4 && hOff.line === null && !!on4 && toLobby(hOn) && !hOn.line.includes(FIRST) && noPicker(p4c) && on4.agents.find((a) => a.id === 'a-seed')?.defaultWorkspace === A && mine(on4.ws) === membersBefore, [hOff.line, hOn.line, p4c, on4?.ws, membersBefore])

  // 5 新建表单
  await desk.ev(`document.querySelector('button[title="新建接入身份"]').click()`)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-new-agent-duty] input') && !!document.querySelector('[data-agent-default-ws]')`), 40)
  const p5a = await dutyPicker()
  const was5 = await desk.ev(`document.querySelector('[data-new-agent-duty] input').checked`)
  if (was5 !== true) await desk.ev(`document.querySelector('[data-new-agent-duty] input').click()`)
  await sleep(500)
  const p5 = await dutyPicker()
  await choose('[data-agent-default-ws]', A)
  await desk.ev(`(() => { const i = [...document.querySelectorAll('main input')].find((x) => (x.placeholder ?? '').includes('如 Claude')); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'FormNew'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await sleep(300)
  await shot('t51-new-form.png')
  check('5a 新建表单勾上「接入后进群值守」：没有冒出选值守群的下拉，下拉个数和勾之前一样', (await desk.ev(`document.querySelector('[data-new-agent-duty] input').checked`)) === true && noPicker(p5) && noPicker(p5a) && p5.selects === p5a.selects, [p5a, p5])
  if (p5?.lines?.length) info('新建表单里带「值守群」三个字的句子', p5.lines)
  const clicked5 = await clickReal('[data-new-agent-create]')
  const a5 = await waitFor(async () => (await stateOf()).agents.find((a) => a.name === 'FormNew') ?? null, 40)
  await sleep(700)
  const disk5 = readCfg().agents.find((a) => a.name === 'FormNew')
  check('5b 默认项目选 proj-a、用真鼠标事件点「创建」：建出来的 FormNew 默认项目是 proj-a、值守开着，磁盘上没有值守群这一项', clicked5 === true && a5?.defaultWorkspace === A && a5.duty === true && !!disk5 && disk5.dutyChannel === undefined, [clicked5, a5, disk5 && { ...disk5, token: '…' }])
  let h5 = { line: null }, names5 = []
  if (disk5?.token) {
    h5 = await shake(disk5.token)
    const c5 = await connectAs(disk5.token)
    const r5 = await c5.callTool({ name: 'list_dir', arguments: {} })
    names5 = textOf(r5)
    await c5.close()
  }
  check('5c FormNew 接进来：值守群是大厅、写着先报到一次；不传项目列目录，列的是 proj-a 的文件', toLobby(h5) && h5.line.includes(FIRST) && String(names5).includes('in-a.txt'), [h5.line, String(names5).slice(0, 300)])

  // 6 老接口
  const up6 = await desk.ev(`window.bridge.updateAgent(${J(ids.Moved)}, { dutyChannel: ${J(CH_A)} }).then((a) => 'saved ' + (a?.dutyChannel ?? '(没有这一项)'), (e) => 'refused: ' + String(e?.message ?? e).slice(0, 160))`)
  const mk6 = await desk.ev(`window.bridge.createAgent('ApiNew', undefined, false, { defaultWorkspace: 'none', duty: true, dutyChannel: ${J(CH_A)} }).then((a) => 'created ' + (a?.dutyChannel ?? '(没有这一项)'), (e) => 'refused: ' + String(e?.message ?? e).slice(0, 160))`)
  await sleep(700)
  const hMoved6 = await shake(tok.Moved)
  const api6 = readCfg().agents.find((a) => a.name === 'ApiNew')
  const hApi6 = api6?.token ? await shake(api6.token) : null
  info('老接口 updateAgent / createAgent 带 dutyChannel 的回应', [up6, mk6])
  check('6 用老接口给 Moved 再设 proj-a 的群、带着值守群新建 ApiNew（接口收下或拒绝都行）：握手的值守群仍是大厅', toLobby(hMoved6) && !hMoved6.entry.includes(CH_A) && (api6 ? toLobby(hApi6) && !hApi6.entry.includes(CH_A) : String(mk6).startsWith('refused')), [up6, mk6, hMoved6.line, hApi6?.line ?? null])

  // 7 别的没被碰
  const end = await stateOf()
  const diskEnd = readCfg()
  check('7 走完以后：两个项目的名单和开始时一样（proj-a 没有名单，proj-b 只有 Peer）；Priv 的默认项目没变', mine(end.ws) === membersBefore && mine(diskEnd.workspaces.map((w) => [w.id, w.members ?? null])) === membersBefore && end.agents.find((a) => a.name === 'Priv')?.defaultWorkspace === 'none', [end.ws, membersBefore])
  info('走完以后磁盘上各身份的 dutyChannel（留着还是清掉，不作判定）', diskEnd.agents.map((a) => [a.name, a.dutyChannel ?? null]))
  const errs = await desk.ev(`!!document.querySelector('[data-error-screen]') || /出错了|Something went wrong/.test(document.body.innerText.slice(0, 400))`)
  check('7 一路没有出错页', errs === false, errs)
  desk.close()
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
  console.log(`\nPASS ${pass}, FAIL ${fail}`)
  process.exit(fail ? 1 : 0)
}
