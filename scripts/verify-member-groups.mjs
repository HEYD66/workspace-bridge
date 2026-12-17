// T-50 交互验收：团队侧栏「AI 成员」的手动分组——建组、起名校验、用菜单移动、折叠、重新加载后还在、改名、解散、身份增减。
// 骨架取自 verify-agent-defaults.mjs（隔离实例、临时数据目录、随机端口、不开隧道；只结束自己起的 Electron）。分组只是本机界面偏好，脚本顺带确认配置文件没被它改动。
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-member-groups.mjs <out dir> [screenshot dir]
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
    agents: [{ id: 'a-old', name: 'Old', color: '#60a5fa', token: TOKEN, createdAt: Date.now() }, { id: 'a-peer', name: 'Peer', color: '#f97316', token: PEER_TOKEN, createdAt: Date.now() }, { id: 'a-third', name: 'Third', color: '#34d399', token: 'wb_vdef_ccccccccccccccccccccc', createdAt: Date.now() }] }))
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

  // ===== T-50 交互验收（新 006）：团队侧栏「AI 成员」的手动分组 =====
  const KEY = 'wb.team.member-groups.v1'
  // 让页面始终当自己是有焦点的窗口：隔离窗口不一定在最前，焦点和失焦的行为不该跟着变
  await desk.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  const snap = () => desk.ev(`(() => {
    const vis = (e) => !!e && e.getClientRects().length > 0
    const blocks = [...document.querySelectorAll('[data-member-group]')].map((b) => {
      const h = b.querySelector('[data-member-group-header]')
      return { id: b.getAttribute('data-member-group'), expanded: h ? h.getAttribute('aria-expanded') : null,
        name: b.querySelector('[data-member-group-name]')?.textContent.trim() ?? null,
        count: b.querySelector('[data-member-group-count]')?.textContent.trim() ?? null,
        menu: !!b.querySelector('[data-member-group-menu]'),
        rows: [...b.querySelectorAll('[data-member-row]')].filter(vis).map((r) => r.getAttribute('data-member-row')) }
    })
    const all = [...document.querySelectorAll('[data-member-row]')].filter(vis)
    const i = document.querySelector('[data-member-group-input]')
    let stored = null
    try { stored = JSON.parse(localStorage.getItem(${J(KEY)})) } catch { stored = 'BAD' }
    return { blocks, rows: all.map((r) => r.getAttribute('data-member-row')), loose: all.filter((r) => !r.closest('[data-member-group]')).map((r) => r.getAttribute('data-member-row')),
      moveButtons: [...document.querySelectorAll('[data-member-move]')].filter(vis).length,
      newGroup: vis(document.querySelector('[data-member-group-new]')), newAgent: vis(document.querySelector('button[title="新建接入身份"]')),
      input: i ? { value: i.value, focused: document.activeElement === i, selStart: i.selectionStart, selEnd: i.selectionEnd, inBlock: i.closest('[data-member-group]')?.getAttribute('data-member-group') ?? null } : null,
      errors: [...document.querySelectorAll('[data-member-group-error]')].filter(vis).map((e) => e.innerText.trim()),
      menu: [...document.querySelectorAll('[role="menuitem"]')].filter(vis).map((m) => ({ id: m.getAttribute('data-menu-id'), text: m.innerText.trim(), off: m.getAttribute('aria-disabled') === 'true' })),
      stored }
  })()`)
  const detail = () => desk.ev(`(() => { const m = document.querySelector('main'); return { selected: [...document.querySelectorAll('[data-member-row]')].filter((r) => r.className.includes('bg-accent/15')).map((r) => r.getAttribute('data-member-row')), head: (m?.innerText ?? '').slice(0, 200), inputs: [...(m?.querySelectorAll('input') ?? [])].map((x) => x.value).slice(0, 6) } })()`)
  /** 真鼠标事件点一下（调试口发按下、抬起）；点之前确认那个坐标上最上层就是它 */
  const clickReal = async (sel, button = 'left') => {
    const pos = () => desk.ev(`(() => { const b = document.querySelector(${J(sel)}); if (!b) return null; b.scrollIntoView({ block: 'nearest' }); const q = b.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2, w: q.width, h: q.height } })()`)
    const r = await waitFor(async () => { const p = await pos(); return p && p.w && p.h ? p : null }, 15, 100)
    if (!r || !r.w) return 'NO_ELEMENT ' + sel
    await sleep(80)
    const p = await pos()
    const hit = await desk.ev(`(() => { const e = document.elementFromPoint(${p.x}, ${p.y}); return !!e && !!e.closest(${J(sel)}) })()`)
    if (hit !== true) return 'COVERED ' + sel
    await desk.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y })
    await desk.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, clickCount: 1 })
    await desk.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button, clickCount: 1 })
    await sleep(150)
    return true
  }
  /** 真按键：发给当前有焦点的元素 */
  const key = async (k) => { const vk = { Enter: 13, Escape: 27 }[k]; for (const type of ['rawKeyDown', 'keyUp']) await desk.send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }); await sleep(150) }
  /** 真输入：字打进当前有焦点的元素；没焦点就打不进去，选中的内容会被替换 */
  const type = async (text) => { await desk.send('Input.insertText', { text }); await sleep(120) }
  const row = (id) => `[data-member-row="${id}"]`
  const block = (id) => `[data-member-group="${id}"]`
  const item = (id) => `[role="menuitem"][data-menu-id="${id}"]`
  const blockOf = (s, id) => s?.blocks?.find((b) => b.id === id)
  const shape = (s) => (s?.blocks ?? []).map((b) => `${b.name}(${b.count})${b.expanded === 'false' ? '折' : ''}:${b.rows.join(',')}`).join(' | ')
  const until = (pred, tries = 25) => waitFor(async () => { const s = await snap(); return s && !s.__error && pred(s) ? s : null }, tries, 120)
  /** 配置里和分组无关就不该变的东西：身份（不含最近活动时间）和项目名单 */
  const diskView = () => { const c = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')); return J({ agents: c.agents.map((a) => [a.id, a.name, a.token, a.roleId ?? null, a.defaultWorkspace ?? null]), ws: c.workspaces.map((w) => [w.id, w.name, w.members ?? null]) }) }
  /** 打开某个成员的「移到分组」菜单，点其中一项 */
  const moveTo = async (agentId, groupId) => { const a = await clickReal(`${row(agentId)} [data-member-move]`); if (a !== true) return a; return clickReal(item(`member-move-to:${groupId}`)) }
  const OLD = 'a-old', PEER = 'a-peer', THIRD = 'a-third'

  // 0 没建组：和原来一样平铺
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'team'), location.reload(), 1)`)
  const s0 = await until((s) => s.rows.length === 3, 50)
  const disk0 = diskView()
  check('0a 没建组：三个成员平铺，没有任何组头，成员行上没有移动按钮；「新建分组」和原来的「新建接入身份」都在', s0 && s0.blocks.length === 0 && J(s0.loose) === J([OLD, PEER, THIRD]) && s0.moveButtons === 0 && s0.newGroup && s0.newAgent && s0.stored === null, s0)
  const picked0 = await desk.ev(`(() => { const el = [...document.querySelectorAll('div.cursor-pointer')].find((d) => d.innerText.split('\\n').map((x) => x.trim()).includes('Peer')); if (!el) return false; el.click(); return true })()`)
  const d0 = await waitFor(async () => { const d = await detail(); return d?.selected?.[0] === PEER ? d : null }, 20)
  check('0b 现有验收脚本找人的办法还管用：按名字找到 Peer 那一行，点了右边是它的详情', picked0 === true && J(d0?.selected) === J([PEER]) && (d0.head + J(d0.inputs)).includes('Peer'), [picked0, d0])

  // 1 建组
  const c1 = await clickReal('[data-member-group-new]')
  const i1 = await until((s) => !!s.input)
  check('1a 点「新建分组」：出现输入框，光标就在里面', c1 === true && i1?.input?.focused === true && i1.input.value === '', [c1, i1?.input])
  await type('常用')
  await key('Enter')
  const s1 = await until((s) => s.blocks.length === 2 && !s.input)
  const G1 = s1?.blocks?.[0]?.id
  check('1b 打「常用」回车：多出空组「常用」（0 人，有「…」），原来三个人都在「未分组」（3 人，没有「…」）；成员行上有了移动按钮', s1 && G1 && s1.blocks[0].name === '常用' && s1.blocks[0].count === '0' && s1.blocks[0].rows.length === 0 && s1.blocks[0].menu === true && s1.blocks[1].id === '' && s1.blocks[1].name === '未分组' && s1.blocks[1].count === '3' && J(s1.blocks[1].rows) === J([OLD, PEER, THIRD]) && s1.blocks[1].menu === false && s1.moveButtons === 3 && s1.loose.length === 0, s1)
  await shot('t50-one-group.png')

  // 2 不合法的名字
  await clickReal('[data-member-group-new]')
  await until((s) => !!s.input)
  await key('Enter')
  const e2a = await until((s) => s.errors.length > 0)
  check('2a 空名字回车：有中文提示，输入框留着，没多出组', e2a?.errors.length === 1 && CJK.test(e2a.errors[0]) && !!e2a.input && e2a.blocks.length === 2, e2a)
  await type('常用')
  await key('Enter')
  const e2b = await until((s) => s.errors.some((x) => x.includes('同名')))
  check('2b 重名「常用」：提示已有同名分组，没多出组', e2b && !!e2b.input && e2b.blocks.length === 2, await snap())
  await key('Escape')
  const e2c = await until((s) => !s.input)
  check('2c 按 Esc：输入框和提示都收起来，组没变', e2c && e2c.errors.length === 0 && e2c.blocks.length === 2, await snap())
  await clickReal('[data-member-group-new]')
  await until((s) => !!s.input)
  await type('未分组')
  await key('Enter')
  const e2d = await until((s) => s.errors.length > 0)
  check('2d 起名「未分组」：被拒并有提示', e2d && e2d.errors[0].includes('未分组') && e2d.blocks.length === 2, await snap())
  await key('Escape')
  await clickReal('[data-member-group-new]')
  await until((s) => !!s.input)
  await desk.ev(`(document.activeElement.blur(), 1)`)
  const e2e = await until((s) => !s.input)
  check('2e 什么都没填就离开输入框：直接取消，没有提示，没多出组', e2e && e2e.errors.length === 0 && e2e.blocks.length === 2, await snap())
  await clickReal('[data-member-group-new]')
  await until((s) => !!s.input)
  await type('备用')
  await desk.ev(`(document.activeElement.blur(), 1)`)
  const s2 = await until((s) => s.blocks.length === 3 && !s.input)
  const G2 = s2?.blocks?.[1]?.id
  check('2f 填了「备用」再离开输入框：当作确定，第二个组建出来，排在「常用」后面、「未分组」前面', s2 && G2 && G2 !== G1 && shape(s2) === `常用(0): | 备用(0): | 未分组(3):${[OLD, PEER, THIRD].join(',')}`, shape(s2))

  // 3 移动
  const dBefore = await detail()
  const open3 = await clickReal(`${row(OLD)} [data-member-move]`)
  const m3 = await until((s) => s.menu.length > 0)
  const dOpen = await detail()
  check('3a 点 Old 行上的移动按钮：菜单里是两个组加「移回未分组」，现在所在的「未分组」那一项点不了；没有顺带选中 Old', open3 === true && J(m3?.menu.map((x) => [x.id, x.off])) === J([[`member-move-to:${G1}`, false], [`member-move-to:${G2}`, false], ['member-move-to:', true]]) && J(dOpen.selected) === J([PEER]), [m3?.menu, dOpen])
  const c3 = await clickReal(item(`member-move-to:${G1}`))
  const s3 = await until((s) => blockOf(s, G1)?.rows.includes(OLD) && s.menu.length === 0)
  const dAfter = await detail()
  check('3b 点「常用」：Old 到了「常用」里，两边人数是 1 和 2', c3 === true && shape(s3) === `常用(1):${OLD} | 备用(0): | 未分组(2):${PEER},${THIRD}`, shape(await snap()))
  check('3c 移动别人不动选中：选中的还是 Peer，右边详情没变', J(dAfter.selected) === J([PEER]) && dAfter.head === dBefore.head && J(dAfter.inputs) === J(dBefore.inputs), [dBefore, dAfter])
  await clickReal(`${row(OLD)} [data-member-move]`)
  const m3d = await until((s) => s.menu.length > 0)
  const c3d = await clickReal(item(`member-move-to:${G1}`))
  await sleep(250)
  const s3d = await snap()
  check('3d 再开菜单：「常用」那一项已经点不了，点了也不变', m3d?.menu.find((x) => x.id === `member-move-to:${G1}`)?.off === true && shape(s3d) === shape(s3), [m3d?.menu, c3d, shape(s3d)])
  if (s3d.menu.length) await key('Escape')
  const noMenu = await until((s) => s.menu.length === 0)
  check('3e 按 Esc 菜单关掉', !!noMenu, await snap())
  const c3f = await moveTo(OLD, G2)
  const s3f = await until((s) => blockOf(s, G2)?.rows.includes(OLD))
  check('3f 从一个组直接移到另一个组：Old 从「常用」到了「备用」', c3f === true && shape(s3f) === `常用(0): | 备用(1):${OLD} | 未分组(2):${PEER},${THIRD}`, shape(await snap()))
  await moveTo(PEER, G1)
  await until((s) => blockOf(s, G1)?.rows.includes(PEER))
  await moveTo(THIRD, G1)
  const s3g = await until((s) => blockOf(s, G1)?.rows.length === 2)
  check('3g 所有人都进了组：「未分组」那一块不显示', s3g && shape(s3g) === `常用(2):${PEER},${THIRD} | 备用(1):${OLD}`, shape(await snap()))
  const r3h = await clickReal(row(THIRD), 'right')
  const m3h = await until((s) => s.menu.length > 0)
  check('3h 右键成员行：出来的是同一个菜单', r3h === true && J(m3h?.menu.map((x) => [x.id, x.off])) === J([[`member-move-to:${G1}`, true], [`member-move-to:${G2}`, false], ['member-move-to:', false]]), m3h?.menu)
  const c3i = await clickReal(item('member-move-to:'))
  const s3i = await until((s) => blockOf(s, '')?.rows.includes(THIRD))
  check('3i 点「移回未分组」：Third 回到「未分组」，那一块又出现', c3i === true && shape(s3i) === `常用(1):${PEER} | 备用(1):${OLD} | 未分组(1):${THIRD}`, shape(await snap()))
  await shot('t50-moved.png')

  // 4 折叠，整页重新加载
  const c4 = await clickReal(`${block(G2)} [data-member-group-header]`)
  const s4 = await until((s) => blockOf(s, G2)?.expanded === 'false')
  check('4a 点「备用」的组头：折起来，看不到 Old，人数还写 1；别的组不受影响', c4 === true && shape(s4) === `常用(1):${PEER} | 备用(1)折: | 未分组(1):${THIRD}`, shape(await snap()))
  await clickReal(`${block('')} [data-member-group-header]`)
  const s4b = await until((s) => blockOf(s, '')?.expanded === 'false')
  check('4b 「未分组」也能折', s4b && shape(s4b) === `常用(1):${PEER} | 备用(1)折: | 未分组(1)折:`, shape(await snap()))
  await desk.ev(`(location.reload(), 1)`)
  await sleep(600)
  const s4c = await until((s) => s.blocks.length === 3, 50)
  check('4c 整页重新加载：组、顺序、谁在哪组、哪些折着，都还在', s4c && shape(s4c) === `常用(1):${PEER} | 备用(1)折: | 未分组(1)折:` && s4c.blocks[0].id === G1 && s4c.blocks[1].id === G2, shape(await snap()))
  await clickReal(`${block(G2)} [data-member-group-header]`)
  await clickReal(`${block('')} [data-member-group-header]`)
  const s4d = await until((s) => s.blocks.every((b) => b.expanded === 'true'))
  check('4d 再点组头：都展开，成员回来了', s4d && shape(s4d) === `常用(1):${PEER} | 备用(1):${OLD} | 未分组(1):${THIRD}`, shape(await snap()))

  // 5 改名（007 点名要看的一处：从「…」点「改名」后输入框要留着、有焦点、组名全选）
  const c5 = await clickReal(`${block(G2)} [data-member-group-menu]`)
  const m5 = await until((s) => s.menu.length > 0)
  check('5a 点「备用」右边的「…」：菜单里是改名和解散', c5 === true && J(m5?.menu.map((x) => x.id)) === J(['member-group-rename', 'member-group-remove']), m5?.menu)
  const c5b = await clickReal(item('member-group-rename'))
  await sleep(500)
  const i5 = await snap()
  check('5b 点「改名」：过半秒输入框还在，就在那个组头的位置，有焦点，里面是「备用」而且全选着', c5b === true && i5.input && i5.input.inBlock === G2 && i5.input.focused === true && i5.input.value === '备用' && i5.input.selStart === 0 && i5.input.selEnd === 2 && i5.menu.length === 0, [i5.input, i5.menu])
  await type('旧实例')
  const i5c = await snap()
  await key('Enter')
  const s5 = await until((s) => blockOf(s, G2)?.name === '旧实例' && !s.input)
  check('5c 直接打「旧实例」回车：打的字替换了原名（不是接在后面）；组名变了，还是同一个组，Old 还在里面', i5c.input?.value === '旧实例' && s5 && shape(s5) === `常用(1):${PEER} | 旧实例(1):${OLD} | 未分组(1):${THIRD}`, [i5c.input, shape(await snap())])
  await clickReal(`${block(G2)} [data-member-group-menu]`)
  await clickReal(item('member-group-rename'))
  await until((s) => !!s.input)
  await type('常用')
  await key('Enter')
  const e5 = await until((s) => s.errors.some((x) => x.includes('同名')))
  await key('Escape')
  const s5d = await until((s) => !s.input)
  check('5d 改成已有的名字「常用」：提示重名；按 Esc 后名字还是「旧实例」', !!e5 && s5d && shape(s5d) === shape(s5) && s5d.errors.length === 0, [e5?.errors, shape(await snap())])
  const stored5 = (await snap()).stored
  check('5e 存下来的只有组和归属：没有名字以外的身份信息，没有 token', stored5 && J(Object.keys(stored5).sort()) === J(['groups', 'membership', 'ungroupedCollapsed']) && !J(stored5).includes('wb_vdef_') && J(stored5.membership.map((p) => p[0]).sort()) === J([OLD, PEER].sort()), stored5)
  check('5f 到这里为止，配置文件里的身份和项目名单一个字没变', diskView() === disk0, [disk0, diskView()])

  // 6 解散：要点两次，成员回未分组
  await clickReal(`${block(G2)} [data-member-group-menu]`)
  await until((s) => s.menu.length > 0)
  const c6 = await clickReal(item('member-group-remove'))
  const m6 = await until((s) => s.menu.some((x) => x.id === 'member-group-remove' && x.text.includes('再点一次')))
  check('6a 第一次点「解散分组」：组还在，那一项换成「1 个成员回到未分组，再点一次解散」', c6 === true && m6 && m6.menu.find((x) => x.id === 'member-group-remove').text === '1 个成员回到未分组，再点一次解散' && !!blockOf(m6, G2), [m6?.menu, shape(await snap())])
  await shot('t50-remove-confirm.png')
  const c6b = await clickReal(item('member-group-remove'))
  const s6 = await until((s) => !blockOf(s, G2) && s.menu.length === 0)
  const st6 = await desk.ev(`window.bridge.getState().then((s) => s.agents.map((a) => a.id))`)
  check('6b 再点一次：组没了，Old 回到「未分组」；三个身份一个不少，配置没变', c6b === true && s6 && shape(s6) === `常用(1):${PEER} | 未分组(2):${OLD},${THIRD}` && J(st6) === J([OLD, PEER, THIRD]) && diskView() === disk0, [shape(await snap()), st6])

  // 7 新建身份、吊销身份
  const made = await desk.ev(`window.bridge.createAgent('Newbie').then((a) => a.id, (e) => 'ERR ' + (e?.message ?? e))`)
  const s7 = await until((s) => s.rows.includes(made))
  check('7a 新建一个身份：落在「未分组」', typeof made === 'string' && !made.startsWith('ERR') && s7 && shape(s7) === `常用(1):${PEER} | 未分组(3):${OLD},${THIRD},${made}`, [made, shape(await snap())])
  await moveTo(THIRD, G1)
  await until((s) => blockOf(s, G1)?.rows.includes(THIRD))
  const gone = await desk.ev(`window.bridge.removeAgent(${J(THIRD)}).then(() => 'ok', (e) => 'ERR ' + (e?.message ?? e))`)
  const s7b = await until((s) => !s.rows.includes(THIRD))
  check('7b 组里的 Third 被吊销：那一行没了，「常用」的人数从 2 变 1，不留空壳', gone === 'ok' && s7b && shape(s7b) === `常用(1):${PEER} | 未分组(2):${OLD},${made}`, [gone, shape(await snap())])
  console.log('      [7b 之后存着的归属] ' + J(s7b?.stored?.membership))

  // 8 解散最后一个组：回到平铺
  await clickReal(`${block(G1)} [data-member-group-menu]`)
  await until((s) => s.menu.length > 0)
  await clickReal(item('member-group-remove'))
  await until((s) => s.menu.some((x) => x.text.includes('再点一次')))
  await clickReal(item('member-group-remove'))
  const s8 = await until((s) => s.blocks.length === 0)
  check('8 解散最后一个组：回到没建组时的样子，没有组头、没有移动按钮，成员都在', s8 && J(s8.loose) === J([OLD, PEER, made]) && s8.moveButtons === 0 && J(s8.stored?.groups) === '[]', await snap())
  await shot('t50-flat-again.png')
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
