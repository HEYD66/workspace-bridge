// 精简模式（Agent.lite）：团队页「工具范围」选这一档真的改了配置，连着的 AI 被断开后拿到 16 个英文工具，关掉后变回完整清单。
// Usage (repo root, ELECTRON_RUN_AS_NODE unset): node scripts/verify-lite.mjs <out dir> [screenshot dir]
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

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vlite-'))
const ws = path.join(base, 'proj'), home = path.join(base, 'home'), data = path.join(base, 'data'), ud = path.join(base, 'ud')
for (const d of [ws, home, data, ud]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(ws, 'keep.txt'), 'line one\n')
const TOKEN = 'wb_vlite_aaaaaaaaaaaaaaaaaaaa'
let appPid

async function main() {
  const PORT = await freePort(), CDP = await freePort()
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ workspaces: [{ id: 'w_lite0001', name: 'proj', root: ws }], activeWorkspaceId: 'w_lite0001', host: '127.0.0.1', port: PORT, roles: [],
    agents: [{ id: 'a-gem', name: 'Gem', color: '#60a5fa', token: TOKEN, createdAt: Date.now() }] }))
  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(electronPath, [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`], { cwd: process.cwd(), env: { ...env, WB_DATA_DIR: data, WB_USER_SKILLS_DIR: path.join(base, 'skills'), WB_MACHINE_ROOT: home, WB_EXIT_PROBE_URL: 'off', ELECTRON_RENDERER_URL: '' }, stdio: 'ignore' })
  appPid = app.pid
  let up = false
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok } catch { await sleep(250) } }
  if (!up) throw new Error('isolated instance did not come up')
  console.log(`candidate ${OUT}\n`)
  const desk = await cdp(CDP)
  if (!desk) throw new Error('no CDP page in the desktop window')
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const s = await desk.send('Page.captureScreenshot', { format: 'png' }); if (s?.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, 'base64')) }
  const waitFor = async (fn, tries = 40, gap = 200) => { let v; for (let i = 0; i < tries; i++) { v = await fn(); if (v && !v.__error) return v; await sleep(gap) } return v }

  const c = new Client({ name: 'vlite', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }))
  const names = async () => (await c.listTools()).tools.map((t) => t.name)
  const before = await names()
  check('0 一开始是完整清单（50 个以上）', before.length > 50, before.length)

  // 1 团队页：选中 Gem，「工具范围」里有精简这一档
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'team'), location.reload(), 1)`)
  // 团队列表的一行：头像字母、名字、状态各一行（"G\nGem\n离线"）
  const listed = await waitFor(() => desk.ev(`(() => { const el = [...document.querySelectorAll('div.cursor-pointer')].find((d) => d.innerText.split('\\n').map((s) => s.trim()).includes('Gem')); if (!el) return false; el.click(); return true })()`), 60, 250)
  check('1a 团队页列出 Gem 并能选中', listed === true, listed)
  const sw = await waitFor(() => desk.ev(`(() => { const l = document.querySelector('[data-agent-tools="lite"]'); return l ? { text: l.innerText, checked: l.querySelector('input').checked } : null })()`), 40)
  check('1b 详情页有「只给文件和终端工具」这一档，默认没选', sw && sw.checked === false && /16 个工具/.test(sw.text), sw)

  // 2 选它：配置写上 lite，连着的会话被断开，带旧会话 id 回来拿到 16 个英文工具
  await desk.ev(`document.querySelector('[data-agent-tools="lite"] input').click()`)
  const on = await waitFor(() => desk.ev(`window.bridge.getState().then((s) => s.agents.find((a) => a.id === 'a-gem')?.lite === true)`), 40)
  check('2a 选了以后配置里 lite=true', on === true, on)
  const badge = await waitFor(() => desk.ev(`document.querySelector('[data-agent-tools="lite"]')?.innerText.includes('当前')`), 20)
  check('2b 这一档标着「当前」', badge === true, badge)
  await desk.ev(`document.querySelector('[data-agent-tools="lite"]').scrollIntoView({ block: 'center' })`)
  await sleep(300)
  await shot('lite-switch.png')
  const sessions = await desk.ev(`window.bridge.listAgentSessions('a-gem').then((s) => s.length)`)
  check('2c 这个身份原来的会话被断开', sessions === 0, sessions)
  const liteTools = (await c.listTools()).tools
  check('2d 原来的客户端接着用，拿到 16 个工具', liteTools.length === 16, liteTools.map((t) => t.name))
  check('2e 工具说明里没有中文', !CJK.test(JSON.stringify(liteTools)), JSON.stringify(liteTools).match(new RegExp(`.{0,60}${CJK.source}.{0,20}`))?.[0])
  const run = await c.callTool({ name: 'run_command', arguments: { command: 'echo lite-ok' } })
  check('2f 精简模式下能跑命令', !run.isError && JSON.stringify(run.content).includes('lite-ok'), run.content)
  const w = await c.callTool({ name: 'write_file', arguments: { path: 'made-by-lite.txt', content: 'x\n' } })
  check('2g 精简模式下能写文件', !w.isError && fs.readFileSync(path.join(ws, 'made-by-lite.txt'), 'utf8') === 'x\n', w.content)

  // 3 新连接的开场说明是英文
  const c2 = new Client({ name: 'vlite2', version: '1' })
  await c2.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }))
  const ins = c2.getInstructions() ?? ''
  check('3 新连接的开场说明是简短英文', ins.startsWith('Workspace Bridge') && ins.length < 1500 && !CJK.test(ins.replace(/^- .*$/gm, '')), ins.slice(0, 300))
  await c2.close()

  // 4 选回「全部工具」：变回完整清单
  await desk.ev(`document.querySelector('[data-agent-tools="full"] input').click()`)
  const off = await waitFor(() => desk.ev(`window.bridge.getState().then((s) => !s.agents.find((a) => a.id === 'a-gem')?.lite)`), 40)
  check('4a 选回「全部工具」，配置里没有 lite', off === true, off)
  const after = await names()
  check('4b 原来的客户端拿回完整清单', after.length === before.length, after.length)

  // 5 会话多了（Gemini 每次同步、每个对话都新开一个）：「当前连接」列表限高、在框里滚，不把页面撑长
  const extra = []
  for (let i = 0; i < 20; i++) {
    const x = new Client({ name: `many-${i}`, version: '1' })
    await x.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }))
    extra.push(x)
  }
  const box = await waitFor(() => desk.ev(`(() => { const b = document.querySelector('[data-agent-sessions]'); if (!b || b.children.length < 21) return null; return { rows: b.children.length, client: b.clientHeight, scroll: b.scrollHeight, overflow: getComputedStyle(b).overflowY } })()`), 50)
  check('5a 21 个会话都列出来了', box && box.rows >= 21, box)
  check('5b 列表限高（不超过 256 像素），多出来的在框里滚', box && box.client <= 256 && box.scroll > box.client && box.overflow === 'auto', box)
  await desk.ev(`document.querySelector('[data-agent-sessions]').scrollIntoView({ block: 'center' })`)
  await sleep(300)
  await shot('sessions-scroll.png')
  for (const x of extra) await x.close().catch(() => {})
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
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
