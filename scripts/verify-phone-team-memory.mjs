// 团队页、记忆页在窄屏下的样子：手机两种尺寸（390 x 844、320 x 568）下成员列表、成员详情、职位页、记忆列表、记忆详情
// 没有东西伸出屏幕左右边、页面不横着滚、文字不溢出自己的框、关键按钮整个在屏幕里而且点得到；
// 电脑上侧栏拖到 200 宽时，记忆页左栏那排筛选（全部 / 全局 / 共享 / AI 私有 / 归档）不折成两行（改成了一条能横着滑的标签条，
// 判断办法：每个筛选按钮里的字只占一行、所有按钮顶边对齐、按钮不比原来矮，这条本身不伸出侧栏，放不下的部分能在这条里横着滑到）。
// 版面是在电脑窗口里强制手机外壳（wb.layout.phone = 1）再用调试口把窗口模拟成手机尺寸量出来的，同 verify-phone.mjs。
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-phone-team-memory.mjs <out dir> [screenshot dir]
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
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1200)}`) }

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

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vptm-'))
const wsA = path.join(base, 'alpha'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(wsA, 'keep.txt'), 'line one\n')
const TOKENS = { a: 'wb_vptm_aaaaaaaaaaaaaaaaaaaaa', b: 'wb_vptm_bbbbbbbbbbbbbbbbbbbbb', c: 'wb_vptm_ccccccccccccccccccccc' }
const LONG_CN = 'Claude-Code（前端重构专用，名字特别特别长的一个身份）'
const LONG_EN = 'VeryLongAgentNameWithoutAnySpaces_ABCDEFGHIJKLMNOP'
const LONG_ROLE = '超长职位名称：用来看手机上标题会不会把删除按钮挤出屏幕'
let appPid

async function connect(token, port, clientName) {
  const c = new Client({ name: clientName, version: '1' })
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

/**
 * 量一页：外壳里看得见的元素有没有伸出屏幕左右边（只有代码块、标了 data-hscroll 的横滑条里面的不算）；
 * 能滚的框有没有横向滚动（同样除了那两种）；块级元素里的字有没有溢出自己的框（overflow 是 visible 的，字会压到旁边的东西上）
 */
const AUDIT = `(() => {
  const vw = window.innerWidth; const root = document.querySelector('[data-phone-shell]') ?? document.body
  const desc = (e) => e.tagName.toLowerCase() + (e.getAttribute('data-member-row') ? '[' + e.getAttribute('data-member-row') + ']' : '') + ' "' + (e.innerText || e.value || e.title || '').trim().slice(0, 24).replace(/\\n/g, ' ') + '"'
  const allowed = (e) => !!e.closest('pre, [data-hscroll], select, textarea, input')
  const sticks = [], hscroll = [], spill = []
  for (const e of root.querySelectorAll('*')) {
    if (e.offsetParent === null && getComputedStyle(e).position !== 'fixed') continue
    const r = e.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) continue
    const s = getComputedStyle(e); if (s.visibility === 'hidden') continue
    if ((r.right > vw + 1 || r.left < -1) && !allowed(e) && !sticks.some((x) => x.el.contains(e))) sticks.push({ el: e, d: desc(e) + ' ' + Math.round(r.left) + '..' + Math.round(r.right) })
    if (['auto', 'scroll'].includes(s.overflowX) && e.scrollWidth > e.clientWidth + 1 && !allowed(e)) hscroll.push(desc(e) + ' ' + e.clientWidth + '<' + e.scrollWidth)
    if (s.display !== 'inline' && s.overflowX === 'visible' && e.childElementCount === 0 && (e.textContent ?? '').trim() && e.scrollWidth > e.clientWidth + 1 && !allowed(e)) spill.push(desc(e) + ' ' + e.clientWidth + '<' + e.scrollWidth)
  }
  return { vw, doc: document.documentElement.scrollWidth, sticks: sticks.slice(0, 6).map((s) => s.d), hscroll: hscroll.slice(0, 6), spill: spill.slice(0, 6) }
})()`
const okAudit = (a) => !!a && !a.__error && a.doc <= a.vw && a.sticks.length === 0 && a.hscroll.length === 0 && a.spill.length === 0

async function main() {
  const J = JSON.stringify
  const waitFor = async (fn, tries = 30, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v && !v.__error) return v; await sleep(gap) } return v }
  const PORT = await freePort(), CDP = await freePort()
  const now = Date.now()
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ workspaces: [{ id: 'w_aaaa0001', name: 'alpha-proj', root: wsA }], activeWorkspaceId: 'w_aaaa0001', host: '127.0.0.1', port: PORT,
    roles: [{ id: 'r-1', name: '前端', description: '写界面，改样式；动手前先看设计稿。' }, { id: 'r-long', name: LONG_ROLE, description: '这个职位的名字很长。' }],
    agents: [
      { id: 'a-1', name: 'Alice', color: '#60a5fa', token: TOKENS.a, createdAt: now, duty: true, roleId: 'r-1' },
      { id: 'a-2', name: LONG_CN, color: '#f472b6', token: TOKENS.b, createdAt: now, duty: true, roleId: 'r-long', machineAccess: true },
      { id: 'a-3', name: LONG_EN, color: '#34d399', token: TOKENS.c, createdAt: now, lite: true }
    ] }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`, '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, ELECTRON_RENDERER_URL: '', WB_EXIT_PROBE_URL: 'off' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  const desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page in the desktop window')
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await Promise.race([desk.send('Page.captureScreenshot', { format: 'png' }), sleep(10000)]); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }

  // ===== 造数据：Alice 连一条；长名字那个连两条，都调过工具（两条「在用」）；几条记忆 =====
  const A = await connect(TOKENS.a, PORT, 'alice-client')
  const B1 = await connect(TOKENS.b, PORT, 'claude-code-desktop-very-long-client-name-for-testing')
  const B2 = await connect(TOKENS.b, PORT, 'cursor-agent-another-long-client-name')
  for (const x of [A, B1, B2]) await x.call('whoami')
  const LONG_TAG = '一个特别特别长的标签名字用来测试会不会撑破'
  await A.call('memory_save', { title: '发布前检查', content: '先跑 typecheck，再跑全量测试，最后看一眼改动列表。', tags: ['流程', LONG_TAG] })
  await A.call('memory_save', { scope: 'private', title: 'Alice 自己的笔记：这一条标题故意写得很长很长，看列表里会不会截断', content: '只给自己看。', tags: [LONG_TAG] })
  await A.call('memory_save', { scope: 'global', title: '用户偏好：中文回复', content: '所有项目都用中文回复，说大白话。', tags: ['偏好'] })
  await B1.call('memory_save', { scope: 'personal', title: '长名字身份的个人笔记', content: '跨项目带着走。', tags: ['personal-note-with-a-very-long-english-tag-name'] })
  const old = await A.call('memory_save', { title: '旧的部署说明', content: '早就不用了。' })
  await sleep(500)
  const oldId = old.data?.id ?? old.data?.memory?.id
  if (oldId) await desk.ev(`window.bridge.archiveMemory(${J(oldId)}, true).then(() => 1, (e) => String(e))`)
  else console.log('note: could not read the id of 旧的部署说明; 归档 count not shown')

  const shellKind = () => desk.ev(`document.querySelector('[data-phone-shell]')?.getAttribute('data-phone-shell') ?? null`)
  const tap = (css) => desk.ev(`(() => { const b = document.querySelector(${J(css)}); if (!b) return false; b.click(); return true })()`)
  const text = (css) => desk.ev(`document.querySelector(${J(css)})?.innerText ?? ''`)
  const tapListRow = (label) => desk.ev(`(() => { const r = [...document.querySelectorAll('[data-phone-list] div.cursor-pointer')].find((x) => x.offsetParent !== null && x.innerText.split('\\n').map((s) => s.trim()).includes(${J(label)})); if (!r) return false; r.click(); return true })()`)
  const openMore = async (s) => { await tap('[data-phone-tab="more"]'); await waitFor(() => desk.ev(`!!document.querySelector('[data-phone-more]')`)); await tap(`[data-phone-more-item="${s}"]`); return waitFor(async () => (await shellKind()) === 'main' && (await desk.ev(`localStorage.getItem('wb.nav.section')`)) === s) }
  const audit = () => desk.ev(AUDIT)
  /** 一个按钮：滚到屏幕中间（只竖着滚），整个在屏幕里、中心点得到、不比手指小；量完把横向滚动归零 */
  const reach = (finder) => desk.ev(`(() => { const b = (${finder})(); if (!b) return null; b.scrollIntoView({ block: 'center', inline: 'nearest' }); const scrollers = [document.scrollingElement, ...document.querySelectorAll('[data-phone-detail], [data-phone-list], [data-phone-single]')].filter(Boolean); const sx = scrollers.map((s) => s.scrollLeft); const r = b.getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); const out = { text: (b.innerText || b.title || b.getAttribute('aria-label') || '').trim().slice(0, 20), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight, hit: !!e && (b === e || b.contains(e)), lines: (() => { if (!['BUTTON', 'A'].includes(b.tagName)) return 1; const ys = []; const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT); for (let n = w.nextNode(); n; n = w.nextNode()) { if (!n.textContent.trim()) continue; const rg = document.createRange(); rg.selectNodeContents(n); for (const q of rg.getClientRects()) if (q.width > 1 && !ys.some((y) => Math.abs(y - (q.top + q.height / 2)) < 4)) ys.push(q.top + q.height / 2) } return ys.length })(), sideScrolled: sx.some((x) => x > 0) }; scrollers.forEach((s) => (s.scrollLeft = 0)); return out })()`)
  const okReach = (r) => !!r && !r.__error && r.left >= 0 && r.right <= r.vw && r.top >= 0 && r.bottom <= r.vh && r.hit && r.lines <= 1 && !r.sideScrolled && r.w >= 28 && r.h >= 28
  const byText = (scope, label) => `() => [...document.querySelectorAll(${J(scope + ' button')})].find((b) => b.offsetParent !== null && b.innerText.trim() === ${J(label)})`
  const bySel = (sel) => `() => [...document.querySelectorAll(${J(sel)})].find((b) => b.offsetParent !== null)`
  /** 详情页一屏一屏往下截 */
  const shotPages = async (prefix) => {
    if (!SHOTS) return
    await desk.ev(`(document.querySelector('[data-phone-detail]').scrollTop = 0, 1)`)
    for (let i = 0; i < 10; i++) {
      await sleep(150)
      await shot(`${prefix}-${i + 1}.png`)
      const more = await desk.ev(`(() => { const d = document.querySelector('[data-phone-detail]'); const before = d.scrollTop; d.scrollTop += d.clientHeight * 0.85; return d.scrollTop > before })()`)
      if (!more) break
    }
    await desk.ev(`(document.querySelector('[data-phone-detail]').scrollTop = 0, 1)`)
  }
  /** 记忆页左栏的筛选：每个按钮的字占几行、顶边、高度；这一条本身的左右边和能不能横着滑 */
  const tabsOf = (containerSel) => desk.ev(`(() => { const box = document.querySelector(${J(containerSel)}); if (!box) return null; const b0 = [...box.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.innerText.trim() === 'AI 私有'); if (!b0) return null; const seg = b0.parentElement; let strip = seg; while (strip && strip !== box && !['auto', 'scroll'].includes(getComputedStyle(strip).overflowX)) strip = strip.parentElement; if (strip === box) strip = null; const lines = (b) => { const rg = document.createRange(); rg.selectNodeContents(b); const tops = new Set([...rg.getClientRects()].filter((q) => q.width > 0).map((q) => Math.round(q.top))); return tops.size }; const R = (e) => { const q = e.getBoundingClientRect(); return { left: Math.round(q.left), right: Math.round(q.right) } }; const outer = strip ?? seg; return { buttons: [...seg.querySelectorAll('button')].map((b) => ({ text: b.innerText.trim(), lines: lines(b), top: Math.round(b.getBoundingClientRect().top), h: Math.round(b.getBoundingClientRect().height), overflowY: b.scrollHeight > b.clientHeight + 1 })), strip: R(outer), box: R(box), scrolls: !!strip, scrollW: outer.scrollWidth, clientW: outer.clientWidth } })()`)
  const okTabs = (t, minH) => !!t && !t.__error && t.buttons.length === 5 && t.buttons.every((b) => b.lines === 1 && !b.overflowY && b.top === t.buttons[0].top && b.h >= minH) && t.strip.left >= t.box.left - 1 && t.strip.right <= t.box.right + 1 && (t.scrollW <= t.clientW + 1 || t.scrolls)

  // ===== 0. 电脑尺寸（1280 x 800）：原来的样子，截图留着对比；侧栏 264 宽时记忆筛选一行放下 =====
  await waitFor(() => desk.ev(`!!document.querySelector('nav[aria-label="页面"]')`), 80, 250)
  await desk.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  const deskOpen = async (section, side) => {
    await desk.ev(`(localStorage.setItem('wb.layout.phone', '0'), localStorage.setItem('wb.layout.sideOpen', 'true'), localStorage.setItem('wb.layout.sideWidth', ${J(J(side))}), localStorage.setItem('wb.nav.section', ${J(section)}), location.reload(), 1)`)
    await sleep(800)
    return waitFor(async () => (await desk.ev(`!!document.querySelector('nav[aria-label="页面"]') && !document.querySelector('[data-phone-shell]')`)) === true, 80, 250)
  }
  await deskOpen('memory', 264)
  await waitFor(() => tabsOf('aside'), 40)
  await desk.ev(`(() => { const r = [...document.querySelectorAll('[data-memory-row]')].find((x) => x.innerText.includes('发布前检查')); r?.click(); return !!r })()`)
  await sleep(500)
  const t264 = await tabsOf('aside')
  await shot('defixture_key_memory-side264.png')
  check('0 电脑 1280 宽、侧栏 264：记忆页的筛选一行放下，字都是一行，不用横着滑', okTabs(t264, 22) && t264.scrollW <= t264.clientW + 1, t264)
  await deskOpen('memory', 200)
  await waitFor(() => tabsOf('aside'), 40)
  await sleep(300)
  const t200 = await tabsOf('aside')
  await shot('defixture_key_memory-side200.png')
  check('0 电脑侧栏拖到 200 宽：记忆页的筛选不折成两行（每个按钮的字一行、顶边对齐、按钮不变矮），这一条不伸出侧栏，放不下的能在条里横着滑到', okTabs(t200, 22), t200)
  // 拖窄之后横着滑到最右边，「归档」整个露出来、点得到
  const lastTab = await desk.ev(`(() => { const b0 = [...document.querySelectorAll('aside button')].find((b) => b.innerText.trim() === 'AI 私有'); const seg = b0?.parentElement; const last = seg?.lastElementChild; if (!last) return null; last.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = last.getBoundingClientRect(); const a = document.querySelector('aside').getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { text: last.innerText.trim(), left: Math.round(r.left), right: Math.round(r.right), asideL: Math.round(a.left), asideR: Math.round(a.right), hit: !!e && last.contains(e) } })()`)
  check('0 侧栏 200 宽时，最右边的「归档」滑过去能整个露出来、点得到', !!lastTab && lastTab.left >= lastTab.asideL && lastTab.right <= lastTab.asideR && lastTab.hit === true, lastTab)
  await deskOpen('team', 264)
  await waitFor(() => desk.ev(`!!document.querySelector('[data-member-row="a-2"]')`), 40)
  await tap('[data-member-row="a-2"]')
  await waitFor(() => desk.ev(`!!document.querySelector('[data-agent-sessions]')`), 40)
  await sleep(500)
  await shot('defixture_key_team-agent.png')
  await desk.ev(`(() => { const s = document.querySelector('[data-agent-sessions]'); s?.scrollIntoView({ block: 'start' }); return 1 })()`)
  await sleep(200)
  await shot('defixture_key_team-agent-sessions.png')

  // ===== 1. 手机：两种尺寸 =====
  for (const [W, H] of [[390, 844], [320, 568]]) {
    const tag = `p${W}`
    await desk.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true })
    await desk.ev(`(localStorage.setItem('wb.layout.phone', '1'), localStorage.setItem('wb.nav.section', 'overview'), location.reload(), 1)`)
    await waitFor(async () => (await shellKind().catch(() => null)) !== null, 80, 250)
    await sleep(700)

    // 团队：成员列表
    const opened = await openMore('team')
    const listed = await waitFor(async () => { const t = await text('[data-phone-list]'); return t.includes(LONG_EN) && t.includes(LONG_ROLE) }, 40)
    await sleep(300)
    const aList = await audit()
    const rows = await desk.ev(`[...document.querySelectorAll('[data-phone-list] [data-member-row]')].map((r) => { const n = r.querySelector('.truncate'); const q = r.getBoundingClientRect(); return { id: r.getAttribute('data-member-row'), right: Math.round(q.right), nameW: n ? Math.round(n.getBoundingClientRect().width) : 0, title: n?.getAttribute('title') ?? null } })`)
    const plus = await reach(bySel('[data-phone-list] button[title="新建接入身份"]'))
    await shot(`${tag}-team-list.png`)
    check(`${W} 团队列表：三个成员和两个职位都在，长名字截断不撑破（行在屏幕里、完整名字放在鼠标提示里），没有东西伸出屏幕、不横着滚、字不溢出；「新建接入身份」点得到`, opened === true && listed === true && okAudit(aList) && Array.isArray(rows) && rows.length === 3 && rows.every((r) => r.right <= W) && rows.filter((r) => r.id !== 'a-1').every((r) => r.nameW > 100 && r.title && r.title.length > 20) && okReach(plus), { opened, listed, aList, rows, plus })

    // 团队：长名字、两条在用连接、开了值守的成员详情
    const tapped = await tapListRow(LONG_CN)
    const inDetail = await waitFor(async () => (await shellKind()) === 'detail' && (await desk.ev(`!!document.querySelector('[data-phone-detail] [data-agent-sessions]') && document.querySelectorAll('[data-phone-detail] [data-session-active]').length === 2`)) === true, 60)
    await sleep(400)
    const aDet = await audit()
    const sessRows = await desk.ev(`[...document.querySelectorAll('[data-phone-detail] [data-agent-sessions] > div')].map((r) => { const name = r.querySelector('.flex-1'); const q = r.getBoundingClientRect(); return { right: Math.round(q.right), nameW: name ? Math.round(name.getBoundingClientRect().width) : 0, title: name?.getAttribute('title') ?? null, h: Math.round(q.height) } })`)
    const keys = []
    for (const [label, finder] of [
      ['Token 显示', bySel('[data-phone-detail] button[title="显示"], [data-phone-detail] button[title="隐藏"]')],
      ['复制接入说明', byText('[data-phone-detail]', '复制接入说明')],
      ['全部断开', byText('[data-phone-detail]', '全部断开')],
      ['断开（第一条）', byText('[data-phone-detail] [data-agent-sessions]', '断开')],
      ['值守勾选', bySel('[data-phone-detail] [data-agent-duty]')],
      ['默认项目', bySel('[data-phone-detail] [data-agent-default-ws]')],
      ['更换 token', byText('[data-phone-detail]', '更换 token')],
      ['吊销', byText('[data-phone-detail]', '吊销')]
    ]) keys.push([label, await reach(finder)])
    await shotPages(`${tag}-team-agent`)
    check(`${W} 长名字成员的详情（两条在用连接、开了值守、默认项目）：没有东西伸出屏幕、不横着滚、字不溢出`, tapped === true && inDetail === true && okAudit(aDet), { tapped, inDetail, aDet })
    check(`${W} 当前连接两条：每条在屏幕里，客户端名字不被挤没（至少 60 宽，完整名字在鼠标提示里）`, Array.isArray(sessRows) && sessRows.length === 2 && sessRows.every((r) => r.right <= W && r.nameW >= 60 && r.title), sessRows)
    check(`${W} 关键按钮（Token 显示、复制接入说明、全部断开、断开、值守、默认项目、更换 token、吊销）整个在屏幕里、点得到、不比手指小`, keys.every(([, r]) => okReach(r)), keys.filter(([, r]) => !okReach(r)))
    await tap('[data-phone-back-button]')
    await waitFor(async () => (await shellKind()) === 'main')

    // 团队：职位页（长名字的职位）
    const tappedRole = await tapListRow(LONG_ROLE)
    const inRole = await waitFor(async () => (await shellKind()) === 'detail' && (await desk.ev(`[...document.querySelectorAll('[data-phone-detail] input')].some((i) => i.value === ${J(LONG_ROLE)})`)) === true, 40)
    await sleep(300)
    const aRole = await audit()
    const roleDel = await reach(byText('[data-phone-detail]', '删除'))
    const roleSave = await reach(byText('[data-phone-detail]', '保存'))
    await shotPages(`${tag}-team-role`)
    check(`${W} 职位页（长名字）：没有东西伸出屏幕、不横着滚、字不溢出；「删除」「保存」整个在屏幕里、点得到`, tappedRole === true && inRole === true && okAudit(aRole) && okReach(roleDel) && okReach(roleSave), { tappedRole, inRole, aRole, roleDel, roleSave })
    await tap('[data-phone-back-button]')
    await waitFor(async () => (await shellKind()) === 'main')

    // 记忆：列表和筛选
    const openedMem = await openMore('memory')
    const memListed = await waitFor(async () => (await text('[data-phone-list]')).includes('发布前检查'), 40)
    await sleep(300)
    const aMem = await audit()
    const tm = await tabsOf('[data-phone-list]')
    await shot(`${tag}-memory-list.png`)
    check(`${W} 记忆列表：没有东西伸出屏幕、不横着滚、字不溢出；筛选一行不折、字都是一行、按钮够手指点（≥ 30 高）`, openedMem === true && memListed === true && okAudit(aMem) && okTabs(tm, 30), { openedMem, memListed, aMem, tm })
    // 筛选切到「AI 私有」再切回来，都点得到
    const priv = await reach(byText('[data-phone-list]', 'AI 私有'))
    check(`${W} 筛选里的「AI 私有」整个在屏幕里、点得到`, okReach(priv), priv)

    // 记忆：一条带长标签的共享记忆、一条个人记忆的详情
    for (const [label, name] of [['共享', '发布前检查'], ['个人', '长名字身份的个人笔记']]) {
      if (label === '个人') { await tap('[data-phone-back-button]'); await waitFor(async () => (await shellKind()) === 'main') }
      const ok1 = await tapListRow(name)
      const ok2 = await waitFor(async () => (await shellKind()) === 'detail' && (await desk.ev(`[...document.querySelectorAll('[data-phone-detail] input')].some((i) => i.value === ${J(name)})`)) === true, 40)
      await sleep(300)
      const aM = await audit()
      const btns = label === '共享' ? [['归档', await reach(bySel('[data-phone-detail] [data-memory-archive]'))], ['删除', await reach(byText('[data-phone-detail]', '删除'))]] : []
      await shotPages(`${tag}-memory-${label === '共享' ? 'shared' : 'personal'}`)
      check(`${W} 记忆详情（${label}）：没有东西伸出屏幕、不横着滚、字不溢出${btns.length ? '；「归档」「删除」点得到' : ''}`, ok1 === true && ok2 === true && okAudit(aM) && btns.every(([, r]) => okReach(r)), { ok1, ok2, aM, btns })
    }
    await tap('[data-phone-back-button]')
    await waitFor(async () => (await shellKind()) === 'main')
  }
  for (const x of [A, B1, B2]) await x.close().catch(() => undefined)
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
