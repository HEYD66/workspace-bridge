// T-49 交互验收：团队页新建表单里选「仅指定成员」的项目——说明和按钮、换回大厅不改名单、点「创建并加入」才加成员。
// 骨架取自 verify-agent-defaults.mjs（隔离实例、临时数据目录、随机端口、不开隧道；只结束自己起的 Electron）。
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-new-agent-join.mjs <out dir> [screenshot dir]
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


const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vdef-'))
const wsA = path.join(base, 'proj-a'), wsB = path.join(base, 'proj-b'), wsC = path.join(base, 'proj-c'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, wsB, wsC, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(wsA, 'in-a.txt'), 'a\n')
fs.writeFileSync(path.join(wsB, 'in-b.txt'), 'b\n')
const TOKEN = 'wb_vdef_aaaaaaaaaaaaaaaaaaaaa', PEER_TOKEN = 'wb_vdef_bbbbbbbbbbbbbbbbbbbbb'
const A = 'w_defa0001', B = 'w_defb0001', C = 'w_defc0001'
let appPid

async function main() {
  const PORT = await freePort(), CDP = await freePort()
  // Old 没有 defaultWorkspace 字段：这个字段出现以前建的身份
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ workspaces: [{ id: A, name: 'proj-a', root: wsA }, { id: B, name: 'proj-b', root: wsB }, { id: C, name: 'proj-c', root: wsC }], activeWorkspaceId: A, host: '127.0.0.1', port: PORT, roles: [],
    agents: [{ id: 'a-old', name: 'Old', color: '#60a5fa', token: TOKEN, createdAt: Date.now() }, { id: 'a-peer', name: 'Peer', color: '#f97316', token: PEER_TOKEN, createdAt: Date.now() }] }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`, '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, WB_EXIT_PROBE_URL: 'off', ELECTRON_RENDERER_URL: '' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  const desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page in the desktop window')
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await Promise.race([desk.send('Page.captureScreenshot', { format: 'png' }), sleep(10000)]); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }
  const waitFor = async (fn, tries = 40, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v && !v.__error) return v; await sleep(gap) } return v }
  const J = JSON.stringify

  // ===== T-49 交互验收（新 006）：团队页新建表单里选受限项目 =====
  const stateOf = () => desk.ev(`window.bridge.getState().then((s) => ({ agents: s.agents.map((a) => ({ id: a.id, name: a.name, defaultWorkspace: a.defaultWorkspace ?? null, duty: a.duty ?? null })), ws: s.workspaces.map((w) => ({ id: w.id, name: w.name, kind: w.kind ?? null, members: w.members ?? null })) }))`)
  const choose = (sel, value) => desk.ev(`(() => { const s = document.querySelector(${J(sel)}); if (!s) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${J(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
  const selectState = (sel) => desk.ev(`(() => { const s = document.querySelector(${J(sel)}); return s ? { value: s.value, options: [...s.options].map((o) => o.value + '=' + o.textContent.trim()) } : null })()`)
  const form = () => desk.ev(`(() => { const h = document.querySelector('[data-new-agent-join]'); const b = document.querySelector('[data-new-agent-create]'); return { hint: h ? { id: h.getAttribute('data-new-agent-join'), text: h.innerText.trim(), visible: h.getClientRects().length > 0 } : null, button: b ? { text: b.innerText.trim(), disabled: b.disabled } : null } })()`)
  const typeName = (name) => desk.ev(`(() => { const i = [...document.querySelectorAll('main input')].find((x) => (x.placeholder ?? '').includes('如 Claude')); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${J(name)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const openNew = async () => { await desk.ev(`document.querySelector('button[title="新建接入身份"]').click()`); return waitFor(() => selectState('[data-agent-default-ws]'), 30) }
  const membersOf = async (id) => (await stateOf()).ws.find((w) => w.id === id)?.members ?? null
  /** 真鼠标事件点一下（调试口发按下、抬起），不是脚本里调 click() */
  const clickReal = async (sel) => {
    const r = await desk.ev(`(() => { const b = document.querySelector(${J(sel)}); if (!b) return null; b.scrollIntoView({ block: 'center' }); const q = b.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2, w: q.width, h: q.height } })()`)
    if (!r || !r.w || !r.h) return false
    await sleep(150)
    const r2 = await desk.ev(`(() => { const q = document.querySelector(${J(sel)}).getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 } })()`)
    const hit = await desk.ev(`(() => { const e = document.elementFromPoint(${r2.x}, ${r2.y}); return !!e && !!e.closest(${J(sel)}) })()`)
    if (hit !== true) return false
    await desk.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r2.x, y: r2.y })
    await desk.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r2.x, y: r2.y, button: 'left', clickCount: 1 })
    await desk.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r2.x, y: r2.y, button: 'left', clickCount: 1 })
    return true
  }
  const diskMembers = () => { const c = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')); return { B: c.workspaces.find((w) => w.id === B)?.members ?? null, A: c.workspaces.find((w) => w.id === A)?.members ?? null, agents: c.agents.map((a) => a.name) } }
  const connectAs = async (token) => { const cl = new Client({ name: 'vt49', version: '1' }); await cl.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return cl }
  const listDir = async (cl, args = {}) => { const r = await cl.callTool({ name: 'list_dir', arguments: args }); const body = (r.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).find((t) => !t.startsWith('【')) ?? ''; let d = body; try { d = JSON.parse(body) } catch { /* 纯文本 */ } return { isError: !!r.isError, data: d, names: (d?.entries ?? []).map((e) => e.name) } }

  // 准备：proj-b 只对 Peer 开放；proj-a 对谁都开放
  await waitFor(() => desk.ev(`typeof window.bridge?.setWorkspaceMembers === 'function' && document.readyState === 'complete'`), 40)
  const set0 = await desk.ev(`window.bridge.setWorkspaceMembers(${J(B)}, ['a-peer']).then(() => 'ok', (e) => 'ERR ' + (e?.message ?? e))`)
  if (set0 !== 'ok') console.log('setWorkspaceMembers ->', J(set0))
  await desk.ev(`window.bridge.setWorkspaceMembers(${J(C)}, ['a-peer']).then(() => 'ok', (e) => 'ERR ' + (e?.message ?? e))`)
  const s0 = await waitFor(async () => { const s = await stateOf(); return J(s.ws.find((w) => w.id === B)?.members) === J(['a-peer']) ? s : null }, 30)
  check('0 准备：proj-b 的名单只有 Peer，proj-a 没有名单（对谁都开放），现有 2 个身份', s0 && s0.ws.find((w) => w.id === A)?.members === null && s0.agents.length === 2, s0)

  // 1 打开团队页的新建表单
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'team'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('button[title="新建接入身份"]')`), 40)
  const s1 = await openNew()
  const f1 = await form()
  check('1a 下拉列出全部普通项目：大厅、proj-a、proj-b、proj-c；受限的两个标着「仅指定成员」；没有整台电脑', s1 && s1.value === 'none' && J(s1.options) === J(['none=大厅（不选项目）', `${A}=proj-a`, `${B}=proj-b · 仅指定成员`, `${C}=proj-c · 仅指定成员`]), s1)
  check('1b 默认选着大厅：没有那句说明，按钮写「创建」', f1 && f1.hint === null && f1.button?.text === '创建', f1)

  // 2 选受限项目：出说明，按钮换字；只是选，什么都没改
  await choose('[data-agent-default-ws]', B)
  const f2 = await waitFor(async () => { const f = await form(); return f?.hint ? f : null }, 20)
  check('2a 选 proj-b：下面出现说明，写明只加这个新 AI、原有成员和别的项目不动、不点就不改', f2?.hint && f2.hint.id === B && f2.hint.visible === true && ['「proj-b」只对指定成员开放', '创建并加入 proj-b', '会把这个新 AI 加为它的成员', '原有成员和别的项目都不动', '不点就什么都不改'].every((t) => f2.hint.text.includes(t)), f2)
  check('2b 按钮写「创建并加入 proj-b」；名字还没填，按钮点不了', f2?.button?.text === '创建并加入 proj-b' && f2.button.disabled === true, f2)
  await shot('t49-join-hint.png')
  const m2 = await stateOf()
  check('2c 只是选中：proj-b 的名单没变，没有多出身份', J(m2.ws.find((w) => w.id === B)?.members) === J(['a-peer']) && m2.agents.length === 2, m2)

  // 3 换回大厅、换到对谁都开放的项目：说明消失，按钮变回「创建」，名单没变
  await choose('[data-agent-default-ws]', 'none')
  const f3 = await waitFor(async () => { const f = await form(); return f && !f.hint ? f : null }, 20)
  await choose('[data-agent-default-ws]', A)
  await sleep(300)
  const f3a = await form()
  const m3 = await stateOf()
  check('3a 换回大厅：说明没了，按钮变回「创建」', f3 && f3.hint === null && f3.button?.text === '创建', f3)
  check('3b 换到 proj-a（对谁都开放）：没有说明，按钮是「创建」', f3a && f3a.hint === null && f3a.button?.text === '创建', f3a)
  check('3c 来回换了几次：proj-b 的名单还是只有 Peer，没有多出身份', J(m3.ws.find((w) => w.id === B)?.members) === J(['a-peer']) && m3.agents.length === 2, m3)

  // 4 选过受限项目又换回大厅，再点「创建」：建出来的身份在大厅，名单没变
  await choose('[data-agent-default-ws]', B)
  await sleep(200)
  await choose('[data-agent-default-ws]', 'none')
  await typeName('PlainLobby')
  const f4 = await waitFor(async () => { const f = await form(); return f?.button && !f.button.disabled && !f.hint ? f : null }, 20)
  const clicked4 = await clickReal('[data-new-agent-create]')
  const a4 = await waitFor(async () => (await stateOf()).agents.find((a) => a.name === 'PlainLobby') ?? null, 40)
  const m4 = await stateOf()
  check('4a 填了名字、选着大厅：按钮是「创建」，用真鼠标事件点下去', f4?.button?.text === '创建' && clicked4 === true, [f4, clicked4])
  check('4b 建出来的 PlainLobby 默认项目是大厅；proj-b 的名单还是只有 Peer', a4?.defaultWorkspace === 'none' && J(m4.ws.find((w) => w.id === B)?.members) === J(['a-peer']), [a4, m4.ws])

  // 5 选受限项目，点「创建并加入 proj-b」：这时名单里才多它一个
  await desk.ev(`document.querySelector('button[title="新建接入身份"]').click()`)
  await waitFor(async () => { const s = await selectState('[data-agent-default-ws]'); const f = await form(); return s && s.value === 'none' && f?.button?.text === '创建' ? s : null }, 30)
  await choose('[data-agent-default-ws]', B)
  await typeName('Joiner')
  const f5 = await waitFor(async () => { const f = await form(); return f?.hint && f.button && !f.button.disabled ? f : null }, 20)
  const before5 = await stateOf()
  check('5a 点之前：按钮写「创建并加入 proj-b」、可以点；名单仍只有 Peer，没有 Joiner', f5?.button?.text === '创建并加入 proj-b' && J(before5.ws.find((w) => w.id === B)?.members) === J(['a-peer']) && !before5.agents.some((a) => a.name === 'Joiner'), [f5, before5])
  const clicked5 = await clickReal('[data-new-agent-create]')
  const a5 = await waitFor(async () => (await stateOf()).agents.find((a) => a.name === 'Joiner') ?? null, 40)
  const m5 = await stateOf()
  const bMembers = m5.ws.find((w) => w.id === B)?.members
  check('5b 用真鼠标事件点了「创建并加入 proj-b」：Joiner 建出来，默认项目是 proj-b', clicked5 === true && a5?.defaultWorkspace === B, [clicked5, a5])
  check('5c proj-b 的名单只多了 Joiner 一个：Peer 还在，Old 和 PlainLobby 不在；proj-a 仍然没有名单', a5 && J(bMembers) === J(['a-peer', a5.id]) && m5.ws.find((w) => w.id === A)?.members === null, m5.ws)
  await shot('t49-after-join.png')
  await sleep(600)
  const disk = diskMembers()
  check('5d 磁盘上的配置也是这样：proj-b 名单是 Peer 加 Joiner', a5 && J(disk.B) === J(['a-peer', a5.id]) && disk.A === null && disk.agents.includes('Joiner'), disk)

  // 6 权限真的生效，而且只给了它：Joiner 不传项目就在 proj-b 里；Old 仍然进不去 proj-b
  const cfg = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8'))
  const joinerToken = cfg.agents.find((a) => a.name === 'Joiner')?.token
  const plainToken = cfg.agents.find((a) => a.name === 'PlainLobby')?.token
  const cj = await connectAs(joinerToken), co = await connectAs(TOKEN), cp = await connectAs(plainToken)
  const dj = await listDir(cj), doB = await listDir(co, { workspace: 'proj-b' }), dpB = await listDir(cp, { workspace: 'proj-b' }), dpA = await listDir(cp, { workspace: 'proj-a' })
  check('6a Joiner 连上来不传项目：列出来的是 proj-b 的文件', !dj.isError && dj.names.includes('in-b.txt'), dj.data)
  check('6b Old 和 PlainLobby 指名要 proj-b：被拒；PlainLobby 用 proj-a 照常', doB.isError && dpB.isError && !dpA.isError && dpA.names.includes('in-a.txt'), [doB.data, dpB.data, dpA.data])
  await cj.close(); await co.close(); await cp.close()

  // 7 受限项目的目录不在了（e708854）：选好以后目录才消失，点「创建并加入」被后台拒绝、什么都没留下；重开表单那一项标「目录找不到」而且不能选
  const optState = () => desk.ev(`(() => { const s = document.querySelector('[data-agent-default-ws]'); return s ? { value: s.value, options: [...s.options].map((o) => ({ value: o.value, text: o.textContent.trim(), disabled: o.disabled })) } : null })()`)
  const errText = () => desk.ev(`(() => { const e = document.querySelector('main .text-bad'); return e ? e.innerText.trim() : '' })()`)
  await desk.ev(`document.querySelector('button[title="新建接入身份"]').click()`)
  await waitFor(async () => { const s = await selectState('[data-agent-default-ws]'); const f = await form(); return s && s.value === 'none' && f?.button?.text === '创建' ? s : null }, 30)
  await choose('[data-agent-default-ws]', C)
  await typeName('Ghost')
  const f7 = await waitFor(async () => { const f = await form(); return f?.hint && f.button && !f.button.disabled ? f : null }, 20)
  let rmErr = ''
  try { fs.rmSync(wsC, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }) } catch (e) { rmErr = String(e?.message ?? e) }
  const dirGone = !fs.existsSync(wsC)
  check('7a 目录还在时选 proj-c：按钮是「创建并加入 proj-c」；然后把它的目录删掉', f7?.button?.text === '创建并加入 proj-c' && dirGone, [f7, rmErr])
  const clicked7 = await clickReal('[data-new-agent-create]')
  const err7 = await waitFor(async () => { const t = await errText(); return t ? t : null }, 40)
  await sleep(500)
  const m7 = await stateOf()
  const disk7 = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8'))
  console.log('      [7b 表单上的报错] ' + J(err7))
  check('7b 点下去被拒：表单上有报错；没有建出 Ghost；proj-c 的名单还是只有 Peer；磁盘上的配置里也没有 Ghost', clicked7 === true && typeof err7 === 'string' && err7.length > 0 && !m7.agents.some((a) => a.name === 'Ghost') && J(m7.ws.find((w) => w.id === C)?.members) === J(['a-peer']) && !disk7.agents.some((a) => a.name === 'Ghost') && J(disk7.workspaces.find((w) => w.id === C)?.members) === J(['a-peer']), [clicked7, err7, m7, disk7.agents.map((a) => a.name)])
  check('7c 报错是中文、说得出原因（提到目录或项目），不是一串英文代码', typeof err7 === 'string' && CJK.test(err7) && /目录|项目/.test(err7), err7)
  const f7b = await form(); const o7b = await optState()
  console.log('      [7 失败后的表单] ' + J({ form: f7b, selected: o7b?.value, cOption: o7b?.options.find((o) => o.value === C) }))
  await shot('t49-dir-missing-error.png')
  await desk.ev(`(location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('button[title="新建接入身份"]')`), 40)
  await desk.ev(`document.querySelector('button[title="新建接入身份"]').click()`)
  const o7 = await waitFor(async () => { const o = await optState(); return o && o.options.some((x) => x.value === C) ? o : null }, 30)
  const c7 = o7?.options.find((o) => o.value === C), b7 = o7?.options.find((o) => o.value === B)
  check('7d 重开新建表单：proj-c 那一项写着「目录找不到」而且不能选；proj-b 照常能选', c7?.text === 'proj-c · 仅指定成员 · 目录找不到' && c7.disabled === true && b7?.text === 'proj-b · 仅指定成员' && b7.disabled === false && o7.value === 'none', o7)
  await shot('t49-dir-missing-option.png')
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
