// 身份的默认项目和进群值守（T-48）：团队页上改得动、改了真的生效、不用重连；选定的项目失权时界面标出来；
// 新建外部身份默认是大厅、值守默认不勾，内置 AI 的表单里没有这两项。
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-agent-defaults.mjs <out dir> [screenshot dir]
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
const wsA = path.join(base, 'proj-a'), wsB = path.join(base, 'proj-b'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [wsA, wsB, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(wsA, 'in-a.txt'), 'a\n')
fs.writeFileSync(path.join(wsB, 'in-b.txt'), 'b\n')
const TOKEN = 'wb_vdef_aaaaaaaaaaaaaaaaaaaaa', PEER_TOKEN = 'wb_vdef_bbbbbbbbbbbbbbbbbbbbb'
const A = 'w_defa0001', B = 'w_defb0001'
let appPid

async function main() {
  const PORT = await freePort(), CDP = await freePort()
  // 旧磁盘身份：没有 defaultWorkspace 字段，值守关着，但还保留能参与的 proj-b 预设。新程序不能再写入这种预设。
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ workspaces: [{ id: A, name: 'proj-a', root: wsA }, { id: B, name: 'proj-b', root: wsB }], activeWorkspaceId: A, host: '127.0.0.1', port: PORT, roles: [],
    agents: [{ id: 'a-old', name: 'Old', color: '#60a5fa', token: TOKEN, createdAt: Date.now(), dutyChannel: `ws:${B}` }, { id: 'a-peer', name: 'Peer', color: '#f97316', token: PEER_TOKEN, createdAt: Date.now() }] }))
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

  const c = new Client({ name: 'vdef', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }))
  /** 调工具：正文（JSON）和通知分开 */
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args })
    const texts = (r.content ?? []).filter((b) => b.type === 'text').map((b) => b.text)
    const body = texts.find((t) => !t.startsWith('【')) ?? ''
    let d = body
    try { d = JSON.parse(body) } catch { /* 纯文本 */ }
    return { isError: !!r.isError, data: d, notices: texts.filter((t) => t.startsWith('【')).join('\n') }
  }
  const names = (r) => (r.data?.entries ?? []).map((e) => e.name)
  const agentOf = (id) => desk.ev(`window.bridge.getState().then((s) => { const a = s.agents.find((x) => x.id === ${J(id)} || x.name === ${J(id)}); return a ? { id: a.id, defaultWorkspace: a.defaultWorkspace ?? null, duty: a.duty ?? null, dutyChannel: a.dutyChannel ?? null, lite: a.lite ?? null } : null })`)
  /** React 的受控 select：用原生 setter 改值再发 change */
  const choose = (sel, value) => desk.ev(`(() => { const s = document.querySelector(${J(sel)}); if (!s) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${J(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
  const selectState = (sel) => desk.ev(`(() => { const s = document.querySelector(${J(sel)}); return s ? { value: s.value, options: [...s.options].map((o) => o.value + '=' + o.textContent.trim()) } : null })()`)

  // 0 对照：老身份（没有这个字段）不传 workspace 用的是界面当前项目
  const d0 = await call('list_dir')
  check('0 老身份不传 workspace 照旧能用，列的是界面当前项目 proj-a', !d0.isError && names(d0).includes('in-a.txt'), d0)

  // 1 团队页：选中 Old，「默认项目」「进群值守」两栏都在
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'team'), location.reload(), 1)`)
  const listed = await waitFor(() => desk.ev(`(() => { const el = [...document.querySelectorAll('div.cursor-pointer')].find((d) => d.innerText.split('\\n').map((s) => s.trim()).includes('Old')); if (!el) return false; el.click(); return true })()`), 60, 250)
  const s1 = await waitFor(() => selectState('[data-agent-default-ws]'), 40)
  check('1a 详情页有「默认项目」：老身份选着的是「跟工作台当前打开的项目」，另有大厅和两个项目可选，没有整台电脑', listed === true && s1 && s1.value === '' && s1.options.join('|') === `none=大厅（不选项目）|${A}=proj-a|${B}=proj-b|=跟工作台当前打开的项目`, s1)
  const duty1 = await desk.ev(`(() => { const l = document.querySelector('[data-agent-duty]'); return l ? { checked: l.querySelector('input').checked, disabled: l.querySelector('input').disabled, text: l.innerText.trim(), channel: !!document.querySelector('[data-agent-duty-channel]') } : null })()`)
  check('1b 有「接入后进群值守」，老身份没勾，没有值守群下拉', duty1 && duty1.checked === false && duty1.disabled === false && duty1.text.includes('接入后进群值守') && duty1.channel === false, duty1)
  const tips = await desk.ev(`(async () => { const out = []; for (const title of ['默认项目', '进群值守']) { const t = [...document.querySelectorAll('main [data-info-tip], [data-info-tip]')].find((x) => (x.parentElement?.innerText ?? '').trim() === title); if (!t) { out.push(null); continue } t.click(); await new Promise((r) => setTimeout(r, 300)); out.push(document.querySelector('[data-info-tip-panel]')?.innerText ?? ''); t.click(); await new Promise((r) => setTimeout(r, 200)) } return out })()`)
  check('1c 两栏的解释收在标题旁的 ⓘ 里：讲清楚大厅是什么、值守不会叫醒已经停下的 AI', Array.isArray(tips) && String(tips[0]).includes('没写就拒绝') && /不会[^。]*叫醒/.test(String(tips[1])) && String(tips[1]).includes('不补报') && String(tips[1]).includes('能参与的群'), tips)
  await shot('agent-defaults.png')

  // 2 改成大厅：配置写上 none；同一条连接下一次调用就被拒绝，带候选和通知；显式传项目照常
  await choose('[data-agent-default-ws]', 'none')
  const a2 = await waitFor(async () => { const a = await agentOf('a-old'); return a?.defaultWorkspace === 'none' ? a : null }, 30)
  const d2 = await call('list_dir')
  check('2a 选「大厅（不选项目）」后配置里是 none', a2?.defaultWorkspace === 'none', a2)
  check('2b 不用重连：同一条连接不传 workspace 被拒绝（NO_WORKSPACE），列出两个候选，并收到一条通知', d2.isError && d2.data?.error === 'NO_WORKSPACE' && J(d2.data.workspaces) === J([{ id: A, name: 'proj-a' }, { id: B, name: 'proj-b' }]) && d2.notices.includes('大厅（不选项目）'), d2)
  const d2b = await call('list_dir', { workspace: 'proj-b' })
  const sent2 = await call('chat_send', { text: 'defaults-hall-001' })
  check('2c 显式传项目照常能用；群聊不传频道发到大厅', !d2b.isError && names(d2b).includes('in-b.txt') && sent2.data?.channel === 'general', [d2b.data, sent2.data])

  // 3 选定 proj-b：不传 workspace 用它（界面当前项目是 proj-a）
  await choose('[data-agent-default-ws]', B)
  const a3 = await waitFor(async () => { const a = await agentOf('a-old'); return a?.defaultWorkspace === B ? a : null }, 30)
  const d3 = await call('list_dir')
  check('3 选定 proj-b 后不传 workspace 用的是它，不是界面开着的 proj-a', a3?.defaultWorkspace === B && !d3.isError && names(d3).includes('in-b.txt') && !names(d3).includes('in-a.txt'), [a3, d3.data])

  // 4 选定的项目不再对它开放：界面标出来；调用报错并写明没有退到别的项目
  await desk.ev(`window.bridge.setWorkspaceMembers(${J(B)}, ['a-peer']).then(() => 1)`)
  const gone4 = await waitFor(() => desk.ev(`(() => { const w = document.querySelector('[data-agent-default-ws-gone]'); const s = document.querySelector('[data-agent-default-ws]'); return w ? { warn: w.innerText.trim(), selected: s.options[s.selectedIndex].textContent.trim() } : null })()`), 30)
  const d4 = await call('list_dir')
  check('4a 选定的项目失权：界面上那一栏出现提醒，选项标成「（现在用不了）proj-b」，没有悄悄换成别的', gone4 && gone4.warn.includes('现在用不了') && gone4.selected === '（现在用不了）proj-b', gone4)
  check('4b 这时不传 workspace 报 NO_WORKSPACE，写明没有退到别的项目，候选只剩有权的 proj-a', d4.isError && d4.data?.error === 'NO_WORKSPACE' && String(d4.data.message).includes('没有退到别的项目') && J(d4.data.workspaces) === J([{ id: A, name: 'proj-a' }]), d4.data)
  await desk.ev(`window.bridge.setWorkspaceMembers(${J(B)}, null).then(() => 1)`)
  const back4 = await waitFor(() => desk.ev(`!document.querySelector('[data-agent-default-ws-gone]')`), 30)
  check('4c 重新开放后提醒消失，同一条连接又能用', back4 === true && !(await call('list_dir')).isError, back4)

  // 5 改回「跟工作台当前打开的项目」：字段去掉
  await choose('[data-agent-default-ws]', '')
  const a5 = await waitFor(async () => { const a = await agentOf('a-old'); return a && a.defaultWorkspace === null ? a : null }, 30)
  const d5 = await call('list_dir')
  check('5 选回「跟工作台当前打开的项目」后字段去掉，回到握手时定的 proj-a', a5?.defaultWorkspace === null && names(d5).includes('in-a.txt'), [a5, d5.data])

  // 6 进群值守（T-51，只留大厅）：只有一个勾选，报到固定在大厅，界面上没有「值守群」可选
  const th = await desk.ev(`window.bridge.newGroupChatThread(${J(A)}, { title: '只有 Peer', participants: ['a-peer'] }).then((t) => t.id)`)
  await desk.ev(`document.querySelector('[data-agent-duty] input').click()`)
  const a6 = await waitFor(async () => { const a = await agentOf('a-old'); return a?.duty === true ? a : null }, 30)
  // 值守那一栏现在的样子：有没有下拉、有没有「用不了」的提醒、底下那句话
  const dutyUi = () => desk.ev(`(() => { const l = document.querySelector('[data-agent-duty]'); if (!l) return null; return { checked: l.querySelector('input').checked, select: !!document.querySelector('[data-agent-duty-channel]'), selects: l.parentElement.querySelectorAll('select').length, gone: !!document.querySelector('[data-agent-duty-gone]'), note: document.querySelector('[data-agent-duty-note]')?.innerText.trim() ?? null } })()`)
  const ui6 = await waitFor(async () => { const u = await dutyUi(); return u?.checked && u.note ? u : null }, 30)
  const noteOk = (s) => typeof s === 'string' && s.includes('确认') && s.includes('没在大厅发过言') && s.includes('才到大厅报到一次') && s.includes('所有能参与的群')
  check('6a 启用值守：只改勾选，无值守群下拉；提示是有条件的大厅报到，仍等所有能参与的群', a6?.duty === true && a6.dutyChannel === `ws:${B}` && ui6?.checked && ui6.select === false && ui6.selects === 0 && noteOk(ui6.note), [a6, ui6])
  const disk6 = () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8'))
    const a = cfg.agents.find((x) => x.id === 'a-old')
    return { preset: a?.dutyChannel, defaultWs: a?.defaultWorkspace ?? null, duty: a?.duty, members: cfg.workspaces.filter((w) => [A, B].includes(w.id)).map((w) => [w.id, w.members ?? null]) }
  }
  const before6 = disk6()
  check('6b 启动前写在临时磁盘的旧预设仍是可参与的 proj-b，但值守区不显示它或失效提醒', before6.preset === `ws:${B}` && before6.members.some(([id, list]) => id === B && list === null) && ui6?.gone === false && !String(ui6?.note).includes('proj-b'), [before6, ui6])
  const bad6 = []
  for (const ch of [`ws:${A}`, th]) bad6.push(await desk.ev(`window.bridge.updateAgent('a-old', { dutyChannel: ${J(ch)} }).then(() => 'saved', (e) => String(e?.message ?? e))`))
  check('6c 开放项目群、不能参与的子群都不准新存为报到地点；身份设置与项目成员名单没动', typeof th === 'string' && bad6.every((v) => typeof v === 'string' && v.includes('值守报到只在大厅')) && J(disk6()) === J(before6), bad6)
  // 之后那个群不能参与了：界面不再为这事提醒（报到本来就在大厅），存着的值也没被清掉
  await desk.ev(`window.bridge.setWorkspaceMembers(${J(B)}, ['a-peer']).then(() => 1)`)
  await sleep(1200)
  const gone6 = [await dutyUi(), await agentOf('a-old')]
  check('6d 旧预设的群后来用不了：界面不出现下拉和提醒，值守提示没有那个群的名字，存着的值没被清掉', gone6[0] && gone6[0].select === false && gone6[0].gone === false && String(gone6[0].note).includes('大厅报到') && !String(gone6[0].note).includes('proj-b') && gone6[1]?.dutyChannel === `ws:${B}`, gone6)
  await desk.ev(`window.bridge.setWorkspaceMembers(${J(B)}, null).then(() => 1)`)
  // 在界面上把值守关掉再打开：界面只改「开没开」，不去动以前存的那个值
  await desk.ev(`document.querySelector('[data-agent-duty] input').click()`)
  const off6 = await waitFor(async () => { const a = await agentOf('a-old'); return a && a.duty !== true ? a : null }, 30)
  await desk.ev(`document.querySelector('[data-agent-duty] input').click()`)
  const on6 = await waitFor(async () => { const a = await agentOf('a-old'); return a?.duty === true ? a : null }, 30)
  check('6e 在界面上关掉再打开值守：只改开关，以前存的值守群界面没去动', !!off6 && off6.dutyChannel === `ws:${B}` && on6?.dutyChannel === `ws:${B}`, [off6, on6])
  // 5b 选定的默认项目目录不在了：那一栏同样标出来（和失权一个口径），调用按大厅算
  await choose('[data-agent-default-ws]', B)
  await waitFor(async () => { const a = await agentOf('a-old'); return a?.defaultWorkspace === B ? a : null }, 30)
  fs.renameSync(wsB, wsB + '-moved')
  let dirGone, dMissing, sentMissing
  try {
    await desk.ev(`window.bridge.getState().then(() => 1)`)
    dMissing = await call('list_dir')
    sentMissing = await call('chat_send', { text: 'defaults-dir-missing-001' })
    const me = await call('whoami')
    dirGone = { err: dMissing.data?.error, msg: String(dMissing.data?.message ?? ''), channel: sentMissing.data?.channel, def: me.data?.defaultWorkspace }
  } finally {
    fs.renameSync(wsB + '-moved', wsB)
  }
  check('5b 选定的项目目录暂时不在：不传 workspace 被拒绝并写明是目录不在、没退到别的项目，whoami 没有默认项目，不传频道的发言去大厅', dirGone && dirGone.err === 'NO_WORKSPACE' && dirGone.msg.includes('它的目录不在了') && dirGone.msg.includes('没有退到别的项目') && dirGone.channel === 'general' && dirGone.def === null, dirGone)
  const dBack = await call('list_dir')
  check('5c 目录回来后同一条连接接着用原来选定的项目', !dBack.isError && names(dBack).includes('in-b.txt'), dBack.data)
  await choose('[data-agent-default-ws]', '')
  await waitFor(async () => { const a = await agentOf('a-old'); return a && a.defaultWorkspace === null ? a : null }, 30)
  await shot('agent-duty.png')

  // 7 「只给文件和终端」那一档没有群聊工具：值守置灰并写明
  await desk.ev(`window.bridge.updateAgent('a-old', { lite: true }).then(() => 1)`)
  const lite7 = await waitFor(() => desk.ev(`(() => { const l = document.querySelector('[data-agent-duty]'); const i = l?.querySelector('input'); return i?.disabled ? { disabled: true, note: l.parentElement.innerText.includes('没有群聊工具'), channel: !!document.querySelector('[data-agent-duty-channel]') } : null })()`), 30)
  check('7 换到「只给文件和终端」后值守勾选置灰、写明这一档没有群聊工具，值守群不显示', lite7 && lite7.disabled === true && lite7.note === true && lite7.channel === false, lite7)
  await desk.ev(`window.bridge.updateAgent('a-old', { lite: false, duty: false, dutyChannel: '' }).then(() => 1)`)

  // 8 新建：外部身份默认是大厅、值守没勾；勾上再建，配置里带着
  await desk.ev(`document.querySelector('button[title="新建接入身份"]').click()`)
  const s8 = await waitFor(() => selectState('[data-agent-default-ws]'), 30)
  const duty8 = await desk.ev(`document.querySelector('[data-new-agent-duty] input')?.checked`)
  const note8 = await desk.ev(`(() => { const n = document.querySelector('[data-new-agent-duty-note]'); return n ? { note: n.innerText.trim(), selects: n.parentElement.querySelectorAll('select').length } : null })()`)
  check('8a 新建外部身份的表单：默认项目选着「大厅（不选项目）」，没有「跟工作台当前打开的项目」这一项；值守没勾，写明有条件的大厅报到和全群收信，没有值守群可选', s8 && s8.value === 'none' && !s8.options.some((o) => o.startsWith('=')) && duty8 === false && note8 && noteOk(note8.note) && note8.selects === 0, [s8, duty8, note8])
  await desk.ev(`(() => { const i = [...document.querySelectorAll('main input')].find((x) => (x.placeholder ?? '').includes('如 Claude')); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'WebDuty'); i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('[data-new-agent-duty] input').click(); return 1 })()`)
  await sleep(200)
  await desk.ev(`[...document.querySelectorAll('main button')].find((b) => b.innerText.trim() === '创建').click()`)
  const a8 = await waitFor(async () => { const a = await agentOf('WebDuty'); return a ?? null }, 40)
  check('8b 勾上值守建出来的身份：默认项目是 none，duty 是 true', a8?.defaultWorkspace === 'none' && a8.duty === true && a8.dutyChannel === null, a8)
  await desk.ev(`document.querySelector('button[title="新建接入身份"]').click()`)
  await waitFor(() => selectState('[data-agent-default-ws]'), 30)
  await desk.ev(`[...document.querySelectorAll('main button')].find((b) => b.innerText.includes('内置 AI')).click()`)
  const b8 = await waitFor(() => desk.ev(`!document.querySelector('[data-agent-default-ws]') && !document.querySelector('[data-new-agent-duty]')`), 20)
  check('8c 类型换成内置 AI：表单里没有默认项目和值守这两项（内置 AI 照旧跟工作台当前项目）', b8 === true, b8)

  await c.close()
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
