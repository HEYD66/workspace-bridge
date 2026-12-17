// T-39 端到端隔离点验：桌面点击本机文件链接（.html 打开、.bat 只定位、缺失文件提示、相对路径批量查存在性、大厅不认相对路径、sandbox: 打不开提示）
// 以及手机/远端查看（390x844 无头浏览器点链接只提示「这个文件在电脑上」，直接 POST /rv-api/invoke 调 files:openLocal 被拦截）。
// 全程使用 WB_NO_SHOW=1 + WB_LOCAL_OPEN_LOG 桩记录 + --headless=new，绝不在用户电脑上弹出真实窗口、浏览器或资源管理器。
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const OUT = path.resolve(process.argv[2] ?? 'out')
const electronPath = createRequire(import.meta.url)('electron')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '\n      ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900)}`)
}

async function connectWs(wsUrl) {
  const sock = new WebSocket(wsUrl)
  await new Promise((r, rej) => {
    sock.addEventListener('open', r, { once: true })
    sock.addEventListener('error', rej, { once: true })
  })
  let id = 0
  const pending = new Map()
  sock.addEventListener('message', (e) => {
    const m = JSON.parse(String(e.data))
    if (m.id && pending.has(m.id)) {
      const fn = pending.get(m.id)
      pending.delete(m.id)
      fn(m)
    }
  })
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const i = ++id
      pending.set(i, (m) => resolve(m.result ?? m.error))
      sock.send(JSON.stringify({ id: i, method, params }))
    })
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    return r?.exceptionDetails
      ? { __error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text }
      : r?.result?.value
  }
  return { sock, send, ev }
}

async function cdpFirstPage(port, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      const page = list.find((t) => t.type === 'page')
      if (page?.webSocketDebuggerUrl) return connectWs(page.webSocketDebuggerUrl)
    } catch {
      /* wait */
    }
    await sleep(250)
  }
  return null
}

async function waitUntil(fn, ms = 8000) {
  const deadline = Date.now() + ms
  let last
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await sleep(120)
  }
  return last
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vlocal-'))
const ws = path.join(base, 'proj')
const deskDir = path.join(base, 'desktop')
const home = path.join(base, 'home')
const data = path.join(base, 'data')
const ud = path.join(base, 'ud')
const openLog = path.join(base, 'open-log.jsonl')
for (const d of [ws, deskDir, home, data, ud]) fs.mkdirSync(d, { recursive: true })

const htmlFile = path.join(deskDir, '鹈鹕夜骑-005.html')
const batFile = path.join(deskDir, 'danger.bat')
const desktopOnlyHtml = path.join(deskDir, 'pelican-bicycle-006.html')
const missingFile = path.join(deskDir, 'already-deleted.html')
fs.writeFileSync(htmlFile, '<!doctype html><title>Pelican</title>')
fs.writeFileSync(batFile, '@echo off\r\necho should-not-run\r\n')
fs.writeFileSync(desktopOnlyHtml, '<!doctype html><title>Desktop Only</title>')
fs.mkdirSync(path.join(ws, 'src', 'core'), { recursive: true })
fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
fs.writeFileSync(path.join(ws, 'src', 'core', 'chat.ts'), 'export const chat = 1\n')
fs.writeFileSync(path.join(ws, 'docs', 'v1.html'), '<h1>doc v1</h1>\n')
fs.writeFileSync(openLog, '')

const readStubLog = () =>
  fs
    .readFileSync(openLog, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l))

const killPids = []

async function main() {
  const PORT = await freePort()
  const CDP = await freePort()
  const BCDP = await freePort()
  fs.writeFileSync(
    path.join(data, 'config.json'),
    JSON.stringify({
      workspaces: [{ id: 'w_a1b2c3d4', name: 'local-demo-proj', root: ws }],
      activeWorkspaceId: 'w_a1b2c3d4',
      host: '127.0.0.1',
      port: PORT,
      roles: [],
      agents: [{ id: '550e8400-e29b-41d4-a716-446655440000', name: 'probeA', color: '#60a5fa', token: 'wb_vloc_aaaaaaaaaaaaaaaaaaaaaaaa', createdAt: Date.now() }]
    })
  )
  fs.writeFileSync(
    path.join(data, 'llm.json'),
    JSON.stringify({
      providers: [{ id: 'p-1', name: 'LocalMock', kind: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: ['mock-1'] }],
      agents: { '550e8400-e29b-41d4-a716-446655440000': { providerId: 'p-1', model: 'mock-1' } }
    })
  )
  fs.mkdirSync(path.join(data, 'chats'), { recursive: true })
  fs.writeFileSync(
    path.join(data, 'chats', '550e8400-e29b-41d4-a716-446655440000.json'),
    JSON.stringify({
      messages: [
        {
          id: 'm-ai-1',
          role: 'assistant',
          content: `成品已保存：[内置对话作品](${htmlFile})，项目源码见 \`src/core/chat.ts\`。`,
          ts: Date.now()
        }
      ]
    })
  )

  const { ELECTRON_RUN_AS_NODE: _d, ...env } = process.env
  const app = spawn(
    electronPath,
    [path.join(OUT, 'main', 'index.js'), `--remote-debugging-port=${CDP}`, `--user-data-dir=${ud}`],
    {
      cwd: process.cwd(),
      env: {
        ...env,
        WB_NO_SHOW: '1',
        WB_LOCAL_OPEN_LOG: openLog,
        WB_DATA_DIR: data,
        WB_USER_SKILLS_DIR: path.join(base, 'skills'),
        WB_MACHINE_ROOT: home,
        ELECTRON_RENDERER_URL: '',
        WB_REMOTE_LAN_HOST: '127.0.0.1',
        WB_REMOTE_LAN_ADDRS: '127.0.0.1'
      },
      stdio: 'ignore'
    }
  )
  killPids.push(app.pid)

  let up = false
  for (let i = 0; i < 120 && !up; i++) {
    try {
      up = (await fetch(`http://127.0.0.1:${PORT}/health`)).ok
    } catch {
      await sleep(200)
    }
  }
  if (!up) throw new Error('isolated Electron instance did not come up')

  const desk = await cdpFirstPage(CDP)
  if (!desk) throw new Error('no CDP page in desktop window')
  await sleep(1200)

  const WS_ID = await desk.ev(`window.bridge.getState().then(s => s.activeWorkspaceId)`)
  const WS_CH = `ws:${WS_ID}`

  // 1. 切到群聊页（当前项目群 WS_CH），发送包含各种文件链接写法的测试消息
  const msgText = [
    `带标题作品：[鹈鹕夜骑](${htmlFile})`,
    `脚本文件：\`${batFile}\``,
    `已删文件：${missingFile}。`,
    `项目文件：\`docs/v1.html\` 与 \`src/core/chat.ts\``,
    `只写文件名不在项目里：\`pelican-bicycle-006.html\``,
    `旧沙箱链接：[旧鹈鹕](sandbox:/home/user/.drawing-task/pelican-bicycle.html)`
  ].join('\n\n')

  await desk.ev(`(localStorage.setItem('wb.nav.section', 'group'), location.reload(), 1)`)
  await waitUntil(() => desk.ev(`document.body && document.body.innerText.includes('灵感激荡') ? true : null`), 10000)
  await desk.ev(`window.bridge.sendGroupChat({ channel: ${JSON.stringify(WS_CH)}, text: ${JSON.stringify(msgText)} })`)

  await waitUntil(() =>
    desk.ev(`document.querySelectorAll('a[data-local-path]').length >= 3 && document.querySelectorAll('[data-local-rel]').length >= 2 ? true : null`)
  )
  const domSummary = await desk.ev(`(() => {
    const localAnchors = [...document.querySelectorAll('a[data-local-path]')].map(a => ({ text: a.textContent, path: a.getAttribute('data-local-path'), title: a.getAttribute('title'), target: a.getAttribute('target') }))
    const upgradedRels = [...document.querySelectorAll('[data-local-rel]')].map(el => ({ rel: el.getAttribute('data-local-rel'), title: el.getAttribute('title') }))
    const bareNameEl = document.querySelector('[data-rel-path="pelican-bicycle-006.html"]')
    const unopenHint = document.querySelector('.wb-unopenable-hint')?.textContent ?? ''
    return {
      localAnchors,
      upgradedRels,
      bareNameClickable: bareNameEl ? bareNameEl.classList.contains('wb-local-link') || bareNameEl.hasAttribute('data-local-rel') : null,
      unopenHint,
      bodySnippet: document.body.innerText.slice(0, 400)
    }
  })()`)

  check(
    '识别：带标题 Markdown 链接、反引号与裸盘符路径均渲染为带完整路径 title、无 target=_blank 的本机链接',
    domSummary?.localAnchors?.length === 3 &&
      domSummary.localAnchors[0]?.text === '鹈鹕夜骑' &&
      domSummary.localAnchors[0]?.title?.toLowerCase() === path.win32.normalize(htmlFile).toLowerCase() &&
      domSummary.localAnchors.every((a) => !a.target && Boolean(a.title)),
    domSummary
  )
  check(
    '识别：项目内真实存在的相对路径升级为可点链接并带完整路径 title；不在项目根下的纯文件名保持不可点',
    domSummary?.upgradedRels?.some((r) => r.rel === 'docs/v1.html' && r.title?.toLowerCase() === path.win32.normalize(path.join(ws, 'docs', 'v1.html')).toLowerCase()) &&
      domSummary?.upgradedRels?.some((r) => r.rel === 'src/core/chat.ts' && r.title?.toLowerCase() === path.win32.normalize(path.join(ws, 'src', 'core', 'chat.ts')).toLowerCase()) &&
      domSummary?.bareNameClickable === false,
    domSummary
  )
  check(
    '识别：sandbox: 链接不做成可点链接，旁边标「这个链接在这里打不开」',
    domSummary?.unopenHint?.includes('这个链接在这里打不开'),
    domSummary
  )

  // 2. 桌面点击验证（全部走 WB_LOCAL_OPEN_LOG 桩）
  // 2a. 点带标题的 .html 链接 -> 触发 openPath
  await desk.ev(`(() => {
    const el = [...document.querySelectorAll('a[data-local-path]')].find(a => a.textContent === '鹈鹕夜骑')
    el?.click()
    return Boolean(el)
  })()`)
  await waitUntil(() => readStubLog().length >= 1)
  const logAfterHtml = readStubLog()
  check(
    '桌面点击 [鹈鹕夜骑](...html) 触发 openPath（桩记录，不弹真浏览器）',
    logAfterHtml.length === 1 &&
      logAfterHtml[0].action === 'openPath' &&
      logAfterHtml[0].path.toLowerCase() === path.win32.normalize(htmlFile).toLowerCase(),
    logAfterHtml
  )

  // 2b. 点 .bat 链接 -> 只触发 showItemInFolder，绝不触发 openPath，且界面提示已在文件夹中定位
  await desk.ev(`(() => {
    const el = [...document.querySelectorAll('a[data-local-path]')].find(a => (a.getAttribute('data-local-path') || '').endsWith('danger.bat'))
    el?.click()
    return Boolean(el)
  })()`)
  const batNotice = await waitUntil(() =>
    desk.ev(`document.querySelector('[data-local-file-notice="revealed"]')?.textContent || null`)
  )
  const logAfterBat = readStubLog()
  check(
    '桌面点击 .bat 只触发 showItemInFolder 定位，不执行脚本，并显示定位提示',
    logAfterBat.length === 2 &&
      logAfterBat[1].action === 'showItemInFolder' &&
      logAfterBat[1].path.toLowerCase() === path.win32.normalize(batFile).toLowerCase() &&
      Boolean(batNotice?.includes('danger.bat')),
    { logAfterBat, batNotice }
  )

  // 2c. 点不存在的文件 -> 不调用任何打开动作，界面弹出文件不存在提示
  await desk.ev(`(() => {
    const el = [...document.querySelectorAll('a[data-local-path]')].find(a => (a.getAttribute('data-local-path') || '').endsWith('already-deleted.html'))
    el?.click()
    return Boolean(el)
  })()`)
  const missingNotice = await waitUntil(() =>
    desk.ev(`document.querySelector('[data-local-file-notice="missing"]')?.textContent || null`)
  )
  const logAfterMissing = readStubLog()
  check(
    '桌面点击不存在的文件不调打开动作，弹出找不到文件提示',
    logAfterMissing.length === 2 && Boolean(missingNotice?.includes('找不到这个文件')),
    { logAfterMissing, missingNotice }
  )

  // 2d. 点项目内相对路径 `docs/v1.html` -> 触发 openPath 打开项目下对应文件
  await desk.ev(`(() => {
    const el = document.querySelector('[data-local-rel="docs/v1.html"]')
    el?.click()
    return Boolean(el)
  })()`)
  await waitUntil(() => readStubLog().length >= 3)
  const logAfterRel = readStubLog()
  check(
    '桌面点击项目内相对路径 `docs/v1.html` 触发 openPath',
    logAfterRel.length === 3 &&
      logAfterRel[2].action === 'openPath' &&
      logAfterRel[2].path.toLowerCase() === path.win32.normalize(path.join(ws, 'docs', 'v1.html')).toLowerCase(),
    logAfterRel
  )

  // 2e. 大厅频道没有项目根目录，发相对路径 `docs/v1.html` 不做成可点链接
  await desk.ev(`(async () => {
    await window.bridge.sendGroupChat({ channel: 'general', text: '大厅测试相对路径：\`docs/v1.html\`' })
    const btn = [...document.querySelectorAll('button, [role="button"], div')].find(el => el.textContent?.trim() === '大厅')
    btn?.click()
    return Boolean(btn)
  })()`)
  await sleep(600)
  const lobbyRel = await desk.ev(`(() => {
    const el = document.querySelector('[data-rel-path="docs/v1.html"]')
    return el ? { hasRelAttr: el.hasAttribute('data-local-rel'), hasClass: el.classList.contains('wb-local-link') } : null
  })()`)
  check(
    '大厅没有项目根目录，相对路径 `docs/v1.html` 保持不可点',
    lobbyRel !== null && lobbyRel.hasRelAttr === false && lobbyRel.hasClass === false,
    lobbyRel
  )

  // 2e-home. 首页布局（section=overview）打开项目群：反引号里的相对路径同样升级可点且点了走桩
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'overview'), localStorage.setItem('wb.projects.expanded', JSON.stringify([${JSON.stringify(WS_ID)}])), location.reload(), 1)`)
  await waitUntil(() =>
    desk.ev(`(() => {
      const items = [...document.querySelectorAll('button, div.cursor-pointer')].filter(el => el.offsetParent !== null)
      const chBtn = items.find(el => el.innerText?.trim().startsWith('群聊'))
      if (!chBtn) return null
      chBtn.click()
      return true
    })()`)
  )
  const homeRelInfo = await waitUntil(() =>
    desk.ev(`(() => {
      const el = document.querySelector('[data-local-rel="docs/v1.html"]')
      return el ? { rel: el.getAttribute('data-local-rel'), title: el.getAttribute('title') } : null
    })()`)
  )
  check(
    '首页布局（section=overview）打开项目群：反引号里的相对路径升级为可点链接并带完整路径 title',
    homeRelInfo?.rel === 'docs/v1.html' &&
      homeRelInfo?.title?.toLowerCase() === path.win32.normalize(path.join(ws, 'docs', 'v1.html')).toLowerCase(),
    homeRelInfo
  )
  await desk.ev(`document.querySelector('[data-local-rel="docs/v1.html"]')?.click()`)
  await waitUntil(() => readStubLog().length >= 4)
  check(
    '首页布局（section=overview）点击项目内相对路径 `docs/v1.html` 触发 openPath 桩',
    readStubLog().length === 4 &&
      readStubLog()[3].action === 'openPath' &&
      readStubLog()[3].path.toLowerCase() === path.win32.normalize(path.join(ws, 'docs', 'v1.html')).toLowerCase(),
    readStubLog()
  )

  // 2e-home-lobby. 首页布局切到大厅（此时 activeWorkspaceId 仍是项目工作区）：验证绝不退回 activeWorkspaceId
  await desk.ev(`(() => {
    const items = [...document.querySelectorAll('button, div.cursor-pointer')].filter(el => el.offsetParent !== null)
    const lobbyBtn = items.find(el => el.innerText?.includes('大厅'))
    if (lobbyBtn) lobbyBtn.click()
  })()`)
  await waitUntil(() => desk.ev(`document.body.innerText.includes('大厅里的 docs/v1.html 不升级') ? true : null`))
  await sleep(300)
  const homeLobbyHasRel = await desk.ev(`Boolean(document.querySelector('[data-local-rel]'))`)
  check('首页布局（section=overview）选中大厅时，不退回 activeWorkspaceId，相对路径保持不可点', homeLobbyHasRel === false, { homeLobbyHasRel })

  // 2f. 内置 AI 对话页（ChatView）识别与点击同样生效
  await desk.ev(`(localStorage.setItem('wb.nav.section', 'chat'), location.reload(), 1)`)
  const aiChatOk = await waitUntil(() =>
    desk.ev(`(() => {
      const a = [...document.querySelectorAll('a[data-local-path]')].find(el => el.textContent === '内置对话作品')
      if (!a) {
        const item = [...document.querySelectorAll('button, div.cursor-pointer')].find(el => el.innerText?.includes('probeA'))
        item?.click()
        return null
      }
      const rel = document.querySelector('[data-local-rel="src/core/chat.ts"]')
      return rel ? { hrefPath: a.getAttribute('data-local-path'), hasRel: true } : null
    })()`)
  )
  check('内置 AI 对话页（ChatView）：本机路径与项目相对路径同样渲染为可点文件链接', Boolean(aiChatOk?.hasRel), aiChatOk)
  await desk.ev(`[...document.querySelectorAll('a[data-local-path]')].find(el => el.textContent === '内置对话作品')?.click()`)
  await waitUntil(() => readStubLog().length >= 5)
  check(
    '内置 AI 对话页点击本机 HTML 链接触发 openPath',
    readStubLog().length === 5 && readStubLog()[4].action === 'openPath',
    readStubLog()
  )

  // 3. 手机 / 远端查看验证（本机回环地址 + --headless=new 390x844 无头浏览器，不开公网隧道、不开弹窗）
  const rvInfo = await desk.ev(`window.bridge.remoteViewStart({ lan: false, tunnel: false })`)
  check('本机回环启动远端查看（不开公网隧道）', rvInfo?.state === 'on' && Boolean(rvInfo?.localUrl), rvInfo)

  const browser = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe')
  ].find((p) => fs.existsSync(p))
  if (!browser) throw new Error('no Edge / Chrome found for headless remote-view verification')

  const b = spawn(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${BCDP}`,
      `--user-data-dir=${path.join(base, 'browser')}`,
      '--window-size=390,844',
      'about:blank'
    ],
    { stdio: 'ignore' }
  )
  killPids.push(b.pid)

  const phone = await cdpFirstPage(BCDP)
  if (!phone) throw new Error('headless browser did not expose a CDP page')
  await phone.send('Page.enable')
  await phone.send('Runtime.enable')
  await phone.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await phone.send('Page.navigate', { url: rvInfo.localUrl })

  await waitUntil(() =>
    phone.ev(`window.bridge && window.bridge.isRemote && document.body && document.body.innerText.length > 20 ? true : null`)
  )

  // 手机外壳：展开项目并点进项目的「群聊」行
  await phone.ev(`(localStorage.setItem('wb.projects.expanded', JSON.stringify([${JSON.stringify(WS_ID)}])), location.reload(), 1)`)
  await waitUntil(() =>
    phone.ev(`(() => {
      const rows = [...document.querySelectorAll('[data-phone-list] div.cursor-pointer')].filter(x => x.offsetParent !== null)
      const groupRow = rows.find(x => x.innerText.trim().startsWith('群聊'))
      if (!groupRow) return null
      groupRow.click()
      return true
    })()`)
  )
  await waitUntil(() =>
    phone.ev(`[...document.querySelectorAll('a[data-local-path]')].some(el => el.textContent === '鹈鹕夜骑') ? true : null`)
  )

  const phoneState = await phone.ev(`(() => {
    const a = [...document.querySelectorAll('a[data-local-path]')].find(el => el.textContent === '鹈鹕夜骑')
    return {
      isRemote: window.bridge?.isRemote,
      foundLink: Boolean(a),
      bodyText: document.body?.innerText?.slice(0, 300)
    }
  })()`)
  check('手机远端页面（390x844）：isRemote=true 且同样渲染出蓝色文件链接', phoneState?.isRemote === true && phoneState?.foundLink === true, phoneState)

  await phone.ev(`(() => {
    const a = [...document.querySelectorAll('a[data-local-path]')].find(el => el.textContent === '鹈鹕夜骑')
    a?.click()
    return Boolean(a)
  })()`)
  const phoneNotice = await waitUntil(() =>
    phone.ev(`document.querySelector('[data-local-file-notice="remote"]')?.textContent || null`)
  )
  check(
    '手机远端页面点击文件链接只提示「这个文件在电脑上」，不触发主机打开动作',
    phoneNotice === '这个文件在电脑上' && readStubLog().length === 5,
    { phoneNotice, stubCount: readStubLog().length }
  )

  // 绕过前端直接调 /rv-api/invoke 尝试触发 files:openLocal -> 必须被后端拦截
  const directInvoke = await phone.ev(`(async () => {
    const r = await fetch('/rv-api/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wb-remote': '1' },
      body: JSON.stringify({ channel: 'files:openLocal', args: [${JSON.stringify(htmlFile)}] })
    })
    return r.json()
  })()`)
  check(
    '远端会话直接 POST /rv-api/invoke 调 files:openLocal 被后端 LOCAL_ONLY 拒绝，桩计数不变',
    directInvoke?.ok === false && String(directInvoke?.error ?? '').includes('REMOTE_UNAVAILABLE') && readStubLog().length === 5,
    { directInvoke, stubCount: readStubLog().length }
  )

  phone.sock.close()
  desk.sock.close()
}

main()
  .catch((e) => {
    fail++
    console.error('FATAL', e)
  })
  .finally(async () => {
    for (const pid of killPids) {
      try {
        if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
        else process.kill(pid, 'SIGKILL')
      } catch {
        /* already dead */
      }
    }
    await sleep(400)
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    } catch {
      /* ignore */
    }
    console.log(`\nSummary: ${pass} passed, ${fail} failed`)
    process.exit(fail > 0 ? 1 : 0)
  })
