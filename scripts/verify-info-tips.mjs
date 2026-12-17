// The small ⓘ buttons (T-41): explanations of what a setting is are folded behind an ⓘ beside the title; what must stay visible (state, errors, the key risk) stays on the page.
// Checks the settings page: the long paragraphs are gone and readable behind the ⓘ; mouse, keyboard and touch all open it; it stays inside the window; an ⓘ inside a label does not flip the switch.
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-info-tips.mjs <out dir> [screenshot dir]
// Isolated: temp data dir, random port, no tunnel. Kills only the Electron tree it started.
// The window is started with occlusion detection off: it keeps painting (and screenshots keep working) while another window covers it.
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

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vtip-'))
const wsA = path.join(base, 'alpha'), wsB = path.join(base, 'beta'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, wsB, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(wsA, 'keep.txt'), 'line one\n')
const TOKENS = { a: 'wb_vtip_aaaaaaaaaaaaaaaaaaaaaa', b: 'wb_vtip_bbbbbbbbbbbbbbbbbbbbbb' }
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
    agents: [{ id: 'a-1', name: 'Alice', color: '#60a5fa', token: TOKENS.a, createdAt: Date.now() }, { id: 'a-2', name: 'Bob', color: '#f472b6', token: TOKENS.b, createdAt: Date.now() }] }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`, '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, ELECTRON_RENDERER_URL: '' }, stdio: 'ignore' })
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


  const J = JSON.stringify
  const waitFor = async (fn, tries = 30, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v) return v; await sleep(gap) } return v }
  const section = () => desk.ev(`localStorage.getItem('wb.nav.section')`)
  const mainText = () => desk.ev(`document.querySelector('main')?.innerText ?? ''`)
  const mouse = (x, y) => desk.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', pointerType: 'mouse' })
  const key = async (k, code, vk) => { await desk.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk }); await desk.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }) }
  // the ⓘ that belongs to a title: the title is its parent's text (rows, switches, form fields) or the element just before it (card titles)
  const tipJs = (title, root = 'document') => `[...${root}.querySelectorAll('[data-info-tip]')].find((t) => t.offsetParent !== null && ((t.parentElement?.innerText ?? '').trim() === ${J(title)} || (t.previousElementSibling?.innerText ?? '').trim() === ${J(title)}))`
  const tipBox = (title) => desk.ev(`(() => { const t = ${tipJs(title)}; if (!t) return null; t.scrollIntoView({ block: 'center' }); const r = t.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), open: t.getAttribute('data-info-tip') === 'open', label: t.getAttribute('aria-label'), expanded: t.getAttribute('aria-expanded') } })()`)
  const clickTip = (title) => desk.ev(`(() => { const t = ${tipJs(title)}; if (!t) return false; t.click(); return true })()`)
  const panel = () => desk.ev(`(() => { const p = document.querySelector('[data-info-tip-panel]'); if (!p || getComputedStyle(p).visibility === 'hidden') return null; const r = p.getBoundingClientRect(); return { text: p.innerText, left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), vw: window.innerWidth, vh: window.innerHeight, font: getComputedStyle(p).fontSize, role: p.getAttribute('role') } })()`)
  const inside = (p) => !!p && p.left >= 0 && p.top >= 0 && p.right <= p.vw && p.bottom <= p.vh
  const closed = () => waitFor(async () => (await panel()) === null, 10, 100)
  const tapAway = () => desk.ev(`(document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })), 1)`)
  const openSettings = async () => {
    await desk.ev(`(localStorage.setItem('wb.nav.section', 'settings'), location.reload(), 1)`)
    await waitFor(async () => (await desk.ev(`!!document.querySelector('[data-settings-row]')`).catch(() => false)) === true, 80, 250)
    await sleep(600)
  }

  await desk.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 900, deviceScaleFactor: 1, mobile: false })
  await openSettings()

  // ===== 1. the page: explanations folded away, what must be seen is still there =====
  const t1 = String(await mainText())
  const n1 = await desk.ev(`document.querySelectorAll('main [data-info-tip]').length`)
  const GONE = ['每次启动得到一个临时的', '不暴露 OAuth 端点', '用手机或平板的浏览器打开这个工作台', '每个工作区可以只给选中的 AI 用', 'AI 提了问题、交活等你验收', '汇总版本、服务和隧道状态', '把工作区、AI 身份、职位']
  const KEPT = ['拿到链接的人就能操作这台电脑', '只在可信的网络里开', '不含 token 和 API Key', '完全权限']
  check('1 settings page: the long explanations are not on the page any more, at least 15 ⓘ buttons are; the lines about risk are still in plain sight', n1 >= 15 && GONE.every((x) => !t1.includes(x)) && KEPT.every((x) => t1.includes(x)), { n1, stillThere: GONE.filter((x) => t1.includes(x)), missing: KEPT.filter((x) => !t1.includes(x)) })
  const acc = await tipBox('模式')
  check('1 an ⓘ is a button for screen readers and the keyboard (role, name 说明, focusable), closed to begin with', !!acc && acc.label === '说明' && acc.expanded === 'false' && acc.open === false && (await desk.ev(`(() => { const t = ${tipJs('模式')}; return t.getAttribute('role') === 'button' && t.tabIndex === 0 })()`)) === true && (await panel()) === null, acc)

  // ===== 2. mouse: move onto it and the explanation shows, above the title so the control under it stays visible; move away and it goes =====
  const m = await tipBox('模式')
  await mouse(m.x - 40, m.y - 60); await sleep(80); await mouse(m.x - 2, m.y); await mouse(m.x, m.y)
  const p2 = await waitFor(panel, 10, 100)
  check('2 moving the mouse onto the ⓘ beside 模式 shows both choices explained, the current one marked; inside the window, above the title (the two choices under it are not covered)', !!p2 && p2.role === 'tooltip' && p2.text.includes('临时地址（现在用的）') && p2.text.includes('自己的域名') && !p2.text.includes('自己的域名（现在用的）') && inside(p2) && p2.bottom <= m.top, [m, p2])
  await shot('info-tip-hover.png')
  // the panel can be entered with the mouse (things in it can be selected or clicked)
  await mouse(m.x, m.y - 6); await mouse(Math.round((p2.left + p2.right) / 2), p2.bottom - 10); await sleep(450)
  const p2b = await panel()
  await mouse(900, 700); await sleep(60); await mouse(905, 705)
  const gone2 = await closed()
  check('2 the mouse can move from the ⓘ into the explanation and it stays; moving right away closes it', !!p2b && gone2 === true, [p2b && p2b.text.slice(0, 20), gone2])
  // opened by the mouse alone (never clicked, no keyboard focus): Esc closes it where it is; it does not pop back while the mouse rests on the ⓘ
  await mouse(m.x - 40, m.y - 60); await sleep(80); await mouse(m.x - 2, m.y); await mouse(m.x, m.y)
  const p2c = await waitFor(panel, 10, 100)
  const state2c = await desk.ev(`(() => { const t = ${tipJs('模式')}; return { focused: document.activeElement === t, open: t.getAttribute('data-info-tip') } })()`)
  await key('Escape', 'Escape', 27)
  const esc2 = await closed()
  await sleep(450)
  const still2 = (await panel()) === null
  await mouse(m.x + 1, m.y); await sleep(60); await mouse(m.x, m.y + 1); await sleep(350)
  const nudge2 = (await panel()) === null
  await mouse(900, 700); await sleep(120); await mouse(m.x - 40, m.y - 60); await sleep(80); await mouse(m.x - 2, m.y); await mouse(m.x, m.y)
  const p2d = await waitFor(panel, 10, 100)
  await mouse(900, 700); await sleep(60); await mouse(905, 705)
  const gone2d = await closed()
  check('2 an explanation opened by the mouse alone closes on Esc, stays closed while the mouse rests on the ⓘ (also when it moves a pixel), and opens again once the mouse has left and come back',
    !!p2c && state2c?.focused === false && esc2 === true && still2 === true && nudge2 === true && !!p2d && gone2d === true, [!!p2c, state2c, esc2, still2, nudge2, !!p2d, gone2d])

  // ===== 3. click pins it; a page named in it is a link =====
  await clickTip('工作区')
  const p3 = await waitFor(panel, 10, 100)
  await mouse(900, 700); await sleep(400)
  const still3 = await panel()
  const link3 = await desk.ev(`(() => { const b = document.querySelector('[data-info-tip-panel] [data-page-link="team"]'); if (!b) return null; const t = b.innerText.trim(); b.click(); return t })()`)
  await waitFor(async () => (await section()) === 'team', 20, 100)
  check('3 a click keeps the explanation open with the mouse elsewhere; 「团队页」 in it is a link that goes to 团队与职位, and the explanation is gone with the page', !!p3 && p3.text.includes('受影响的 AI 会断开重连') && !!still3 && link3 === '团队页' && (await section()) === 'team' && (await panel()) === null, [p3 && p3.text.slice(0, 30), !!still3, link3, await section()])
  await openSettings()

  // ===== 4. inside a label: the ⓘ does not flip the switch; the title text still does =====
  const swJs = `[...document.querySelectorAll('main label')].find((l) => l.innerText.includes('有事等你时弹系统通知'))?.querySelector('[role=switch]')`
  const on0 = await desk.ev(`(${swJs}).getAttribute('aria-checked')`)
  await clickTip('有事等你时弹系统通知')
  const p4 = await waitFor(panel, 10, 100)
  await sleep(500)
  const on1 = await desk.ev(`(${swJs}).getAttribute('aria-checked')`)
  const st1 = await desk.ev(`window.bridge.getState().then((s) => s.notifyAttention)`)
  await clickTip('有事等你时弹系统通知')
  const shut4 = await closed()
  await desk.ev(`(() => { const l = [...document.querySelectorAll('main label')].find((x) => x.innerText.includes('有事等你时弹系统通知')); l.querySelector('span').click(); return 1 })()`)
  const flipped = await waitFor(async () => (await desk.ev(`(${swJs}).getAttribute('aria-checked')`)) !== on0, 15, 100)
  await desk.ev(`(${swJs}).click()`)
  await waitFor(async () => (await desk.ev(`(${swJs}).getAttribute('aria-checked')`)) === on0, 15, 100)
  check('4 the ⓘ beside a switch opens its explanation without flipping the switch (a second click closes it); clicking the title text still flips it', !!p4 && p4.text.includes('同一件事只弹一次') && on1 === on0 && st1 === (on0 === 'true') && shut4 === true && flipped === true, [on0, on1, st1, shut4, flipped])

  // ===== 5. keyboard: Tab onto it shows the explanation, Esc closes, Enter opens and closes =====
  await desk.ev(`(() => { const row = [...document.querySelectorAll('[data-settings-row]')].find((r) => r.innerText.includes('本机地址')); row.querySelector('button').focus(); return 1 })()`)
  await key('Tab', 'Tab', 9)
  const p5 = await waitFor(panel, 10, 100)
  const who5 = await desk.ev(`(document.activeElement?.parentElement?.innerText ?? '').trim()`)
  await key('Escape', 'Escape', 27)
  const esc5 = await closed()
  await key('Enter', 'Enter', 13)
  const p5b = await waitFor(panel, 10, 100)
  await key('Enter', 'Enter', 13)
  const shut5 = await closed()
  check('5 keyboard: Tab from the copy button lands on the ⓘ of 端口 and shows its explanation; Esc closes it; Enter opens it again and closes it', who5 === '端口' && !!p5 && p5.text.includes('MCP 服务用的端口') && esc5 === true && !!p5b && shut5 === true, [who5, p5 && p5.text.slice(0, 20), esc5, !!p5b, shut5])

  // ===== 5b. keyboard: a link inside the explanation can be reached, and the explanation does not close on the way =====
  const keyM = async (k, code, vk, modifiers = 0, text) => { await desk.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) }); await desk.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers }) }
  const active = () => desk.ev(`(() => { const a = document.activeElement; return { inPanel: !!a?.closest('[data-info-tip-panel]'), tip: a?.hasAttribute('data-info-tip') === true, text: (a?.innerText ?? '').trim().slice(0, 12), link: a?.getAttribute('data-page-link') } })()`)
  await desk.ev(`(() => { const b = [...document.querySelectorAll('main button')].find((x) => x.innerText.includes('添加文件夹')); b.focus(); return 1 })()`)
  await keyM('Tab', 'Tab', 9, 8); await sleep(150) // Shift+Tab: back onto the ⓘ of 工作区
  const k1 = await active(); const pk1 = await waitFor(panel, 10, 100)
  await keyM('Tab', 'Tab', 9); await sleep(150) // Tab: into the explanation, onto its link
  const k2 = await active(); const pk2 = await panel()
  await keyM('Tab', 'Tab', 9, 8); await sleep(150) // Shift+Tab: back on the ⓘ, still open
  const k3 = await active(); const pk3 = await panel()
  await keyM('Tab', 'Tab', 9); await sleep(100) // in again
  await keyM('Tab', 'Tab', 9); await sleep(200) // and on: the next thing on the page; the explanation closes behind
  const k4 = await active(); const shut5b = await closed()
  await keyM('Tab', 'Tab', 9, 8); await sleep(150); await keyM('Tab', 'Tab', 9); await sleep(150) // back onto the link
  await keyM('Escape', 'Escape', 27); await sleep(200) // Esc with the focus inside: closes, focus goes back to the ⓘ (not lost)
  const k5 = await active(); const shut5c = await closed()
  await keyM('Enter', 'Enter', 13, 0, '\r'); await sleep(150); await keyM('Tab', 'Tab', 9); await sleep(150) // open again, onto the link
  const k6 = await active()
  await keyM('Enter', 'Enter', 13, 0, '\r')
  await waitFor(async () => (await section()) === 'team', 20, 100)
  check('5 keyboard reaches the link inside an explanation: Tab on the ⓘ of 工作区 goes onto 「团队页」 with the explanation still open; Shift+Tab goes back; Tab past it lands on the next button of the page and the explanation closes; Esc from inside closes it and keeps the focus on the ⓘ; Enter on the link goes to 团队与职位', k1.tip === true && !!pk1 && k2.inPanel === true && k2.link === 'team' && !!pk2 && k3.tip === true && !!pk3 && k4.text.includes('添加文件夹') && shut5b === true && k5.tip === true && shut5c === true && k6.link === 'team' && (await section()) === 'team', [k1, k2, k3, k4, shut5b, k5, shut5c, k6, await section()])
  await openSettings()

  // ===== 6. the rules card: one line stays, the list folds =====
  const r0 = await desk.ev(`({ list: !!document.querySelector('[data-rules-list]'), exp: document.querySelector('[data-rules-toggle]')?.getAttribute('aria-expanded') })`)
  await desk.ev(`document.querySelector('[data-rules-toggle]').click()`)
  await sleep(300)
  const r1 = await desk.ev(`({ list: (document.querySelector('[data-rules-list]')?.innerText ?? ''), exp: document.querySelector('[data-rules-toggle]')?.getAttribute('aria-expanded') })`)
  check('6 现在的规则: folded to one line to begin with (the line about full permission), 展开全部 shows the whole list', r0.list === false && r0.exp === 'false' && r1.exp === 'true' && r1.list.includes('仍然保留的') && r1.list.includes('全部停下'), [r0, r1.exp, r1.list.slice(0, 40)])

  // ===== 6b. team page: the same treatment; an ⓘ inside a radio option or a checkbox label does not pick or tick it =====
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'team'), location.reload(), 1)`)
  const picked = await waitFor(() => desk.ev(`(() => { const el = [...document.querySelectorAll('div.cursor-pointer')].find((d) => d.innerText.split('\\n').map((s) => s.trim()).includes('Alice')); if (!el) return false; el.click(); return true })()`), 60, 250)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-agent-tools="chat"]')`), 40)
  await sleep(300)
  const tt = String(await mainText())
  const nt = await desk.ev(`document.querySelectorAll('main [data-info-tip]').length`)
  const GONE_T = ['按绝对路径（如 D:/xxx）', '工具说明和开场说明换成简短的英文', '看自己是谁、看团队成员', '断开只结束这次会话', '含地址、token 和不支持请求头时的写法', '职位只是发给 AI 的一段职责说明', '重连后拿到新的工具清单', 'OAuth 授权会一并失效', '本应用用你的 API Key 直接调用模型']
  const KEPT_T = ['打开后它能读写这台电脑上任意位置的文件', '只拿到 16 个工具', '只拿到 8 个工具', '换到「只群聊」时，它正在跑的命令会被停掉', '吊销后它的私有记忆一并删除', '完全权限']
  check('6b team page (an AI\'s detail): the long explanations are behind ⓘ buttons (at least 10), the lines about what it can do and what gets lost are still in plain sight', picked === true && nt >= 10 && GONE_T.every((x) => !tt.includes(x)) && KEPT_T.every((x) => tt.includes(x)), { picked, nt, stillThere: GONE_T.filter((x) => tt.includes(x)), missing: KEPT_T.filter((x) => !tt.includes(x)) })
  const agentNow = () => desk.ev(`window.bridge.getState().then((s) => { const a = s.agents.find((x) => x.name === 'Alice'); return { lite: a.lite ?? null, machine: a.machineAccess === true } })`)
  await tipBox('只给文件和终端工具') // scrolls it into view: a person can only click an ⓘ that is on the screen
  await clickTip('只给文件和终端工具')
  const pr = await waitFor(panel, 10, 100)
  await sleep(400)
  const radio = await desk.ev(`document.querySelector('[data-agent-tools="lite"] input').checked`)
  const a1 = await agentNow()
  await clickTip('只给文件和终端工具')
  await closed()
  check('6b the ⓘ beside a tool-range option explains it (which tools, for whom) without picking the option', !!pr && pr.text.includes('给对工具数量、说明写法有限制的客户端用') && inside(pr) && radio === false && a1.lite === null, [pr && pr.text.slice(0, 30), radio, a1])
  await tipBox('允许用整台电脑')
  await clickTip('允许用整台电脑')
  const pm = await waitFor(panel, 10, 100)
  await sleep(400)
  const box = await desk.ev(`document.querySelector('[data-agent-machine] input').checked`)
  const a2 = await agentNow()
  await clickTip('允许用整台电脑')
  await closed()
  check('6b the ⓘ beside 允许用整台电脑 explains it (absolute paths, takes effect at once) without ticking the box', !!pm && pm.text.includes('按绝对路径') && pm.text.includes('开关立刻生效，不用重连') && box === false && a2.machine === false, [pm && pm.text.slice(0, 30), box, a2])
  // the heading is 「当前连接 N」 with the number in its own box, so look the ⓘ up by the list it belongs to
  const sessTip = `document.querySelector('[data-agent-sessions]')?.parentElement?.querySelector('[data-info-tip]')`
  await desk.ev(`(() => { const t = ${sessTip}; if (!t) return false; t.scrollIntoView({ block: 'center' }); t.click(); return true })()`)
  const ps = await waitFor(panel, 10, 100)
  await desk.ev(`(${sessTip})?.click()`)
  await closed()
  check('6b the note about what 断开 does sits behind the ⓘ beside 当前连接', !!ps && ps.text.includes('断开只结束这次会话') && ps.text.includes('更换 token'), ps && ps.text.slice(0, 40))
  // the new-AI form: one line of risk stays, what each kind is sits behind the ⓘ beside 类型, and 「对话」 in it is a link
  await desk.ev(`document.querySelector('button[title="新建接入身份"]').click()`)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-new-agent-risk]')`), 30)
  const nf = String(await mainText())
  await clickTip('类型')
  const pk = await waitFor(panel, 10, 100)
  const linkK = await desk.ev(`(() => { const b = document.querySelector('[data-info-tip-panel] [data-page-link="chat"]'); if (!b) return null; const t = b.innerText.trim(); b.click(); return t })()`)
  await waitFor(async () => (await section()) === 'chat', 20, 100)
  check('6b new-AI form: the line about full permission stays, the two kinds are explained behind the ⓘ beside 类型, and 「对话」 in it goes to the chat page', nf.includes('建好就是完全权限') && !nf.includes('每个 AI 一个身份') && !!pk && pk.text.includes('外部 AI') && pk.text.includes('内置 AI') && linkK === '「对话」' && (await section()) === 'chat', [nf.includes('建好就是完全权限'), pk && pk.text.slice(0, 30), linkK, await section()])

  // ===== 6c. the skills page: what a skill is, where it lives and how to fill the form sit behind an ⓘ; state and risk stay =====
  await A.call('install_skill', { workspace: 'beta-proj', name: 'release-check', description: '发布前要做的检查', body: '# 发布前检查\n\n1. 跑 typecheck\n2. 看一眼改动列表' })
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'skills'), location.reload(), 1)`)
  await waitFor(async () => (await desk.ev(`(() => { const el = [...document.querySelectorAll('div, span')].find((d) => d.childElementCount === 0 && d.innerText.trim() === 'release-check'); if (!el) return false; el.click(); return true })()`).catch(() => false)) === true, 80, 250)
  const bodyText = () => desk.ev(`document.body.innerText`)
  await waitFor(async () => String(await bodyText()).includes('生效中'), 30)
  const sk = String(await bodyText())
  await clickTip('生效中：所有 AI 都能加载这个技能的说明')
  const pc1 = await waitFor(panel, 10, 100)
  await clickTip('生效中：所有 AI 都能加载这个技能的说明')
  await closed()
  await clickTip('技能')
  const pc2 = await waitFor(panel, 10, 100)
  await clickTip('技能')
  await closed()
  check('6c skills: 「生效中」 and the line that an AI wrote it without your review stay on the page; how to stop it sits behind the ⓘ in that card, what a skill is and where it lives behind the ⓘ beside 技能',
    sk.includes('生效中：所有 AI 都能加载这个技能的说明') && sk.includes('没有经过你审阅') && !sk.includes('文件之后被改动也继续生效') && !!pc1 && pc1.text.includes('文件之后被改动也继续生效') && pc1.text.includes('停用') && inside(pc1) && !!pc2 && pc2.text.includes('SKILL.md') && pc2.text.includes('.bridge/skills') && inside(pc2),
    [sk.includes('没有经过你审阅'), !sk.includes('文件之后被改动也继续生效'), pc1 && pc1.text.slice(0, 30), pc2 && pc2.text.slice(0, 30)])
  await desk.ev(`document.querySelector('button[title="新建技能"]').click()`)
  // only the form: the activity list in the right panel shows the path of the skill that was just written
  const formText = () => desk.ev(`document.querySelector('div.mx-auto.max-w-3xl')?.innerText ?? ''`)
  await waitFor(async () => String(await formText()).includes('新技能'), 30)
  const sf = String(await formText())
  await clickTip('描述')
  const pc3 = await waitFor(panel, 10, 100)
  await clickTip('描述')
  await closed()
  await clickTip('范围')
  const pc4 = await waitFor(panel, 10, 100)
  await clickTip('范围')
  await closed()
  check('6c new-skill form: the line saying where the skill will be usable and that saving takes effect at once stay; how to fill 描述 and where the files go sit behind the ⓘ beside each label',
    /只在.+可用/.test(sf) && sf.includes('保存后直接生效') && !sf.includes('一句话说清楚什么时候该用它') && !sf.includes('.bridge/skills') && !!pc3 && pc3.text.includes('AI 按这句话决定要不要加载') && !!pc4 && pc4.text.includes('.bridge/skills') && pc4.text.includes('同名时优先') && inside(pc4),
    [/只在.+可用/.test(sf), sf.includes('保存后直接生效'), !sf.includes('一句话说清楚什么时候该用它'), !sf.includes('.bridge/skills'), pc3 && pc3.text.slice(0, 30), pc4 && pc4.text.slice(0, 40)])

  // ===== 6d. memory, schedules, tool playground: the sidebar title carries the ⓘ, form hints sit beside their labels =====
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'memory'), location.reload(), 1)`)
  await waitFor(() => desk.ev(`!!document.querySelector('button[title="新建共享记忆"]')`), 80, 250)
  await desk.ev(`document.querySelector('button[title="新建共享记忆"]').click()`)
  await waitFor(async () => String(await bodyText()).includes('置顶'), 30)
  const mf = String(await bodyText())
  const pinTip = `[...document.querySelectorAll('label [data-info-tip]')].find((t) => (t.parentElement?.innerText ?? '').trim() === '置顶')`
  await desk.ev(`(${pinTip})?.click()`)
  const pd1 = await waitFor(panel, 10, 100)
  const pinBox = await desk.ev(`(${pinTip})?.closest('label')?.querySelector('input')?.checked`)
  await desk.ev(`(${pinTip})?.click()`)
  await closed()
  await clickTip('记忆')
  const pd2 = await waitFor(panel, 10, 100)
  await clickTip('记忆')
  await closed()
  check('6d memory: what pinning does sits behind the ⓘ beside 置顶 (clicking it does not tick the box); what memory is sits behind the ⓘ beside the sidebar title',
    !mf.includes('随说明一起收到') && !mf.includes('逗号或空格分隔') && !!pd1 && pd1.text.includes('只有你能设') && pinBox === false && !!pd2 && pd2.text.includes('memory_save') && pd2.text.includes('自动归档'),
    [!mf.includes('随说明一起收到'), pd1 && pd1.text.slice(0, 30), pinBox, pd2 && pd2.text.slice(0, 30)])
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'schedules'), location.reload(), 1)`)
  await waitFor(async () => String(await bodyText()).includes('新建定时任务'), 80, 250)
  await clickTip('定时任务')
  const pd3 = await waitFor(panel, 10, 100)
  await clickTip('定时任务')
  await closed()
  await desk.ev(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '新建定时任务')?.click()`)
  await waitFor(async () => String(await bodyText()).includes('频率'), 30)
  const sc = String(await desk.ev(`document.querySelector('main')?.innerText ?? document.body.innerText`))
  await clickTip('频率')
  const pd4 = await waitFor(panel, 10, 100)
  await clickTip('频率')
  await closed()
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'playground'), location.reload(), 1)`)
  await waitFor(async () => String(await bodyText()).includes('选一个工具'), 80, 250)
  const pg = String(await bodyText())
  await clickTip('工具试用')
  const pd5 = await waitFor(panel, 10, 100)
  await clickTip('工具试用')
  await closed()
  check('6d schedules and tool playground: the time-zone note sits behind the ⓘ beside 频率 and what the page does behind the ⓘ beside its title; the playground keeps the one line that calls are real',
    !!pd3 && pd3.text.includes('到点往群聊发消息') && !sc.includes('只补跑最近一次') && !!pd4 && pd4.text.includes('按这台电脑的时区算') && pg.includes('这里的调用是真的会执行') && !pg.includes('走同一条路') && !!pd5 && pd5.text.includes('走同一条路') && inside(pd5),
    [pd3 && pd3.text.slice(0, 20), !sc.includes('只补跑最近一次'), pd4 && pd4.text.slice(0, 20), pg.includes('这里的调用是真的会执行'), !pg.includes('走同一条路'), pd5 && pd5.text.slice(0, 20)])

  // ===== 6e. group chat: the two ways of working are explained behind an ⓘ beside the switch; the picker keeps one line =====
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'group'), location.reload(), 1)`)
  const modeTip = `document.querySelector('[data-mode-info] [data-info-tip]')`
  await waitFor(() => desk.ev(`!!(${modeTip})`), 80, 250)
  await desk.ev(`(${modeTip})?.click()`)
  const pe1 = await waitFor(panel, 10, 100)
  await desk.ev(`(${modeTip})?.click()`)
  await closed()
  await desk.ev(`document.querySelector('[data-part-picker]')?.click()`)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-sub-list]')`), 20, 100)
  const listText = String(await desk.ev(`document.querySelector('[data-sub-list]')?.innerText ?? ''`))
  await desk.ev(`document.querySelector('[data-sub-list] [data-info-tip]')?.click()`)
  const pe2 = await waitFor(panel, 10, 100)
  const stillOpen = await desk.ev(`!!document.querySelector('[data-sub-list]')`)
  await desk.ev(`document.querySelector('[data-sub-list] [data-info-tip]')?.click()`)
  await closed()
  check('6e group chat: the ⓘ beside the switch explains 灵感激荡 and 代理模式 (你把任务交给主脑…); the 参与 list keeps one line that also names the exception (没勾的收不到…；你点名它的那一句照样送到), the same thing its ⓘ says; the ⓘ does not close the list',
    !!pe1 && pe1.text.includes('灵感激荡') && pe1.text.includes('你把任务交给主脑，主脑再分派给你选的 AI') && inside(pe1) && listText.includes('没勾的收不到这个频道的消息；你点名它的那一句照样送到') && !listText.includes('别的 AI @ 不到它') && !!pe2 && pe2.text.includes('照样送到') && pe2.text.includes('全选时') && inside(pe2) && stillOpen === true,
    [pe1 && pe1.text.slice(0, 30), listText.slice(-40), pe2 && pe2.text.slice(0, 30), stillOpen])

  // ===== 6f. the other sidebars: the title carries an ⓘ that says what the page is for =====
  const heads = []
  for (const [sec, title, phrase] of [['changes', '改动', '检查点'], ['commands', 'AI 命令', 'run_command'], ['search', '搜索', 'Enter 立即搜'], ['tasks', '任务', 'task_create'], ['chat', '内置 AI', 'API Key']]) {
    await desk.ev(`(localStorage.setItem('wb.nav.section', ${J(sec)}), location.reload(), 1)`)
    const found = await waitFor(() => desk.ev(`!!(${tipJs(title)})`), 40, 250)
    if (found) await clickTip(title)
    const p = found ? await waitFor(panel, 10, 100) : null
    if (found) { await clickTip(title); await closed() }
    heads.push([sec, !!p && p.text.includes(phrase) && inside(p)])
  }
  check('6f 改动, AI 命令, 搜索, 任务, 内置 AI: the ⓘ beside each sidebar title says what the page is for', heads.every((h) => h[1] === true), heads)

  // ===== 7. phone layout: a finger can hit it, the explanation fits the screen, a tap elsewhere closes it =====
  await desk.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await desk.ev(`(localStorage.setItem('wb.layout.phone', '1'), localStorage.setItem('wb.nav.section', 'settings'), location.reload(), 1)`)
  await waitFor(async () => (await desk.ev(`!!document.querySelector('[data-phone-shell] [data-settings-row]')`).catch(() => false)) === true, 80, 250)
  await sleep(600)
  const sizes = await desk.ev(`[...document.querySelectorAll('[data-phone-shell] [data-info-tip]')].filter((t) => t.offsetParent !== null).map((t) => { const r = t.getBoundingClientRect(); return Math.round(Math.min(r.width, r.height)) })`)
  const m7 = await tipBox('重启后保留')
  await clickTip('重启后保留')
  const p7 = await waitFor(panel, 10, 100)
  await shot('info-tip-phone.png')
  await tapAway()
  const shut7 = await closed()
  const doc7 = await desk.ev(`document.documentElement.scrollWidth`)
  check('7 phone: every ⓘ is at least 30 px for a finger; a tap opens the explanation inside the 390 px screen in a larger type, a tap elsewhere closes it; the page still does not stick out sideways', Array.isArray(sizes) && sizes.length >= 15 && sizes.every((n) => n >= 30) && !!m7 && !!p7 && p7.text.includes('照旧能用') && inside(p7) && p7.vw === 390 && p7.font === '14px' && shut7 === true && doc7 <= 390, { n: sizes?.length, min: sizes && Math.min(...sizes), p7, shut7, doc7 })
  // 7b. phone, the other pages: the same ⓘ beside a sidebar title and beside a form label opens inside the 390 px screen
  const phoneTips = []
  for (const [sec, title, phrase] of [['skills', '技能', 'SKILL.md'], ['memory', '记忆', 'memory_save'], ['schedules', '定时任务', '到点往群聊发消息']]) {
    await desk.ev(`(localStorage.setItem('wb.nav.section', ${J(sec)}), location.reload(), 1)`)
    const found = await waitFor(() => desk.ev(`!!(${tipJs(title)})`), 40, 250)
    const box = found ? await tipBox(title) : null
    if (found) await clickTip(title)
    const p = found ? await waitFor(panel, 10, 100) : null
    await tapAway()
    const shut = await closed()
    phoneTips.push([sec, !!box && Math.min(box.w, box.h) >= 30 && !!p && p.text.includes(phrase) && inside(p) && p.vw === 390 && shut === true, box && [box.w, box.h], p && [p.left, p.right, p.vw]])
  }
  check('7b phone: the ⓘ beside the titles of 技能, 记忆, 定时任务 is at least 30 px, opens inside the 390 px screen and closes on a tap elsewhere', phoneTips.every((x) => x[1] === true), phoneTips)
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
