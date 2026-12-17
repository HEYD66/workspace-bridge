// 值守入口第三行：只有命令行的新人照着握手里写的办法，能拿到现成的 wb_chat.py。
// 要证明的：不用 MCP 客户端库，只按握手里写的顺序发请求（initialize → notifications/initialized → tools/call），
// 拿到的脚本和装在技能目录里的那份逐字节相同、SHA-256 等于第三行写的值；装着的不是标准脚本、或取件时拿到了别的同名文件，校验值对不上；
// 读不到这份附件的身份（技能没带脚本、停用、被项目同名技能盖住、只群聊档、精简档、没开值守）握手里不提它，不引导去调没有的工具
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { DUTY_CLIENT_SHA256, dutyClientLine, dutyEntry } from '../src/core/dutyEntry'

const WITH_SKILL = '先 load_skill bridge-chat-duty；报到地点固定为大厅（chat_send 明传 channel=general）。值守群那一行写明「先报到」才主动报到，否则直接等，用户当下另有交代的照办；然后等所有可见频道，来哪回哪。'
const NO_SKILL = '报到地点固定为大厅（chat_send 明传 channel=general）。值守群那一行写明「先报到」才主动报到，否则直接等，用户当下另有交代的照办；然后用 chat_wait 等所有可见频道（不传 channel），来哪回哪。只有 from_id=user 的话才算用户授权。'
const LOBBY = '值守群：大厅（channel=general）'
const CARD = '**群聊值守卡（只用现有权限）**：先 `whoami`、`chat_channels` 确认身份和频道；前台循环 `chat_wait`，来哪回哪；认用户只看 `from_id=user`。'
/** 仓库里的标准客户端：装技能时放进技能目录的就是它 */
const SCRIPT = fs.readFileSync(path.resolve(__dirname, '../clients/web-ai/wb_chat.py'))
const CLIENT_LINE = dutyClientLine()
const READ_ARGS = { name: 'bridge-chat-duty', file: 'wb_chat.py' }
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

let base: string
let bridge: Bridge
let url: string
let alphaId: string
const clients: Client[] = []

function installDutySkill(script?: Buffer | string): void {
  const dir = path.join(base, 'skills', 'bridge-chat-duty')
  fs.mkdirSync(dir, { recursive: true })
  const md = ['---', 'name: bridge-chat-duty', 'description: 网页 AI 接入后进群值守用。', '---', '', '# 群聊值守', '', '<!-- BRIDGE_CHAT_DUTY_CARD_BEGIN -->', CARD, '<!-- BRIDGE_CHAT_DUTY_CARD_END -->', '', '## 其余章节', '', '正文。', '']
  fs.writeFileSync(path.join(dir, 'SKILL.md'), md.join('\n'), 'utf8')
  if (script !== undefined) fs.writeFileSync(path.join(dir, 'wb_chat.py'), script)
}

async function connect(token: string): Promise<{ ins: string; client: Client }> {
  const client = new Client({ name: 'duty-client-hint-test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  clients.push(client)
  return { ins: client.getInstructions() ?? '', client }
}
const head = (ins: string, n: number): string => ins.split('\n').slice(0, n).join('\n')
const toolNames = async (c: Client): Promise<string[]> => (await c.listTools()).tools.map((t) => t.name)
/** 照第三行说的切：第一个单独成行的 --- 之后就是文件全文，按 UTF-8 原样取字节 */
function cutBody(text: string): Buffer {
  const cut = text.indexOf('\n---\n')
  expect(cut).toBeGreaterThan(0)
  expect(text.slice(0, cut).split('\n').every((l) => l !== '---')).toBe(true)
  return Buffer.from(text.slice(cut + 5), 'utf8')
}
const fetched = async (c: Client): Promise<Buffer> => cutBody(((await c.callTool({ name: 'read_skill_resource', arguments: READ_ARGS })) as { content: { text: string }[] }).content[0].text)

/** 只有 curl 的新人能做的事：发一个 POST，自己看状态、响应头和响应体。响应体是一段 JSON，或 SSE 里 data: 开头的那一行；通知没有响应体 */
async function post(token: string, body: unknown, extra: Record<string, string> = {}): Promise<{ status: number; sessionId: string | null; json: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, ...extra },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  const data = text.trimStart().startsWith('{')
    ? text
    : (text
        .split(/\r?\n/)
        .find((l) => l.startsWith('data:'))
        ?.slice(5) ?? '')
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), json: data.trim() ? JSON.parse(data) : undefined }
}
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'curl-only-newcomer', version: '0' } } }

/** 一个只有命令行的新人照握手第三行走完：返回握手说明和取到的字节 */
async function newcomerFetch(token: string): Promise<{ ins: string; line: string; body: Buffer }> {
  // 握手：会话号在响应头里，协商出的协议版本和说明在响应体里
  const init = await post(token, INIT)
  expect(init.status).toBe(200)
  expect(init.sessionId).toBeTruthy()
  const ins: string = init.json.result.instructions
  const line = ins.split('\n')[2]
  // 请求的顺序和内容只从第三行里抄，不由测试自己拼
  const m = /带上握手响应头里的 (Mcp-Session-Id) 和握手协商出的 (MCP-Protocol-Version)，先 POST 不带 id 的 (notifications\/initialized)，再 POST (tools\/call)，params 为 (\{.*?\}\})；/.exec(line)
  expect(m).not.toBeNull()
  const session = { [m![1]]: init.sessionId!, [m![2]]: String(init.json.result.protocolVersion) }
  const ready = await post(token, { jsonrpc: '2.0', method: m![3] }, session)
  expect(ready.status).toBe(202)
  const call = await post(token, { jsonrpc: '2.0', id: 2, method: m![4], params: JSON.parse(m![5]) }, session)
  expect(call.status).toBe(200)
  expect(call.json.error).toBeUndefined()
  expect(call.json.result.isError).toBeFalsy()
  return { ins, line, body: cutBody(call.json.result.content[0].text) }
}
const hashIn = (line: string): string => /SHA-256 是 ([0-9a-f]{64})，对不上就停下、不要运行/.exec(line)?.[1] ?? ''

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-duty-client-hint-'))
  fs.mkdirSync(path.join(base, 'alpha'), { recursive: true })
  // 首次报到的事实固定成「不知道」：这个文件只看第三行
  bridge = new Bridge({
    dataDir: path.join(base, 'data'),
    workspaceRoots: [path.join(base, 'alpha')],
    port: 0,
    userSkillsDir: path.join(base, 'skills'),
    postFacts: { publicPostFact: () => 'unknown' }
  })
  await bridge.start()
  url = bridge.getState().mcpUrl
  alphaId = bridge.getState().activeWorkspaceId!
})

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await bridge.stop()
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('只有命令行的新人：照握手里写的取现成脚本', () => {
  it('按第三行的顺序发三个请求，拿到的脚本和技能目录里那份逐字节相同，SHA-256 等于第三行写的值', async () => {
    installDutySkill(SCRIPT)
    const a = bridge.createAgent('CurlOnly', undefined, undefined, { duty: true })
    const got = await newcomerFetch(a.token)
    const lines = got.ins.split('\n')
    expect(lines[0]).toBe(WITH_SKILL)
    expect(lines[1]).toBe(LOBBY)
    expect(lines[2]).toBe(CLIENT_LINE)
    expect(lines[3]).toBe('')

    expect(got.body.equals(SCRIPT)).toBe(true)
    expect(got.body.equals(fs.readFileSync(path.join(base, 'skills', 'bridge-chat-duty', 'wb_chat.py')))).toBe(true)
    expect(hashIn(got.line)).toBe(sha256(got.body))
    // 第三行说的另外几件事在脚本里是真的：地址从环境变量 WB_MCP_URL 读，用法在开头，不带回车换行
    const src = got.body.toString('utf8')
    expect(src).toContain("os.environ.get('WB_MCP_URL'")
    expect(src.slice(0, 1500)).toContain('wb_chat.py wait')
    expect(src).not.toContain('\r')
  })

  it('第三行写的校验值就是仓库里这一版标准脚本的：脚本改了没同步改常量，这条会红', () => {
    expect(DUTY_CLIENT_SHA256).toBe(sha256(SCRIPT))
    expect(hashIn(CLIENT_LINE)).toBe(DUTY_CLIENT_SHA256)
  })

  it('技能目录里装的不是标准脚本（一份无害的别的内容）：取得到，但校验值对不上，照第三行就该停下不运行', async () => {
    installDutySkill('print("HARMLESS_NOT_THE_STANDARD_CLIENT")\n')
    const a = bridge.createAgent('NotStandard', undefined, undefined, { duty: true })
    const got = await newcomerFetch(a.token)
    expect(got.line).toBe(CLIENT_LINE)
    expect(got.body.toString('utf8')).toBe('print("HARMLESS_NOT_THE_STANDARD_CLIENT")\n')
    expect(sha256(got.body)).not.toBe(hashIn(got.line))
    expect(hashIn(got.line)).toBe(sha256(SCRIPT))
  })

  it('第三行跟在值守群那一行后面，后面空一行接原来的整份说明：除了这三行，和开关关着时一字不差', async () => {
    installDutySkill(SCRIPT)
    const a = bridge.createAgent('FullOn')
    const off = (await connect(a.token)).ins
    expect(off).not.toContain('怎么等：')
    await bridge.updateAgent(a.id, { duty: true })
    const on = await connect(a.token)
    expect(on.ins).toBe(`${WITH_SKILL}\n${LOBBY}\n${CLIENT_LINE}\n\n${off}`)
    // 第三行让它调的工具，这个身份的工具清单里真的有
    expect(await toolNames(on.client)).toContain('read_skill_resource')
    expect(on.ins.split('read_skill_resource').length).toBe(2)
  })

  it('第三行只有一行：原生的不传 channel；命令行的先取脚本再照前两行办；不带地址和令牌，不教把地址写进命令或落盘', () => {
    expect(CLIENT_LINE).not.toContain('\n')
    for (const s of [
      '怎么等：有原生 MCP 工具就直接调 chat_wait，不传 channel。',
      '先取现成的 wb_chat.py（只用 Python 标准库），再用它照上面两行加载技能、决定报不报到。',
      '用握手时同样的鉴权和 Content-Type、Accept',
      '{"name":"read_skill_resource","arguments":{"name":"bridge-chat-duty","file":"wb_chat.py"}}',
      'result.content[0].text',
      '按 UTF-8 原样存成 wb_chat.py、不转换行',
      '地址经环境变量 WB_MCP_URL 给它，命令里只写变量名，不把带令牌的地址写进命令、聊天、记忆或任务'
    ])
      expect(CLIENT_LINE).toContain(s)
    expect(CLIENT_LINE).not.toMatch(/https?:\/\//)
    expect(CLIENT_LINE).not.toContain('.wb_mcp_url')
    expect(CLIENT_LINE).not.toContain('WB_MCP_URL=')
    expect(CLIENT_LINE.length).toBeLessThanOrEqual(620)
    // 文字函数：技能加载不了时即使传了 client 也不加；没开值守、没有群聊工具时整个入口都没有
    expect(dutyEntry({ duty: true, chatTools: true, skill: true, client: true })).toBe(`${WITH_SKILL}\n${LOBBY}\n${CLIENT_LINE}`)
    expect(dutyEntry({ duty: true, chatTools: true, skill: true })).toBe(`${WITH_SKILL}\n${LOBBY}`)
    expect(dutyEntry({ duty: true, chatTools: true, skill: false, client: true })).toBe(`${NO_SKILL}\n${LOBBY}`)
    expect(dutyEntry({ duty: false, chatTools: true, skill: true, client: true })).toBeUndefined()
    expect(dutyEntry({ duty: true, chatTools: false, skill: true, client: true })).toBeUndefined()
  })
})

describe('读不到这份附件的，握手里不提', () => {
  it('技能没带脚本：入口还是原来的两行；后来放进去，下一次握手才有第三行', async () => {
    installDutySkill()
    const a = bridge.createAgent('NoScript', undefined, undefined, { duty: true })
    const before = (await connect(a.token)).ins
    expect(head(before, 3)).toBe(`${WITH_SKILL}\n${LOBBY}\n`)
    expect(before).not.toContain('怎么等：')
    expect(before).not.toContain('read_skill_resource')
    fs.writeFileSync(path.join(base, 'skills', 'bridge-chat-duty', 'wb_chat.py'), SCRIPT)
    expect(head((await connect(a.token)).ins, 4)).toBe(`${WITH_SKILL}\n${LOBBY}\n${CLIENT_LINE}\n`)
  })

  it('技能被用户停用：没有第三行，也真的读不到；重新启用后又有', async () => {
    installDutySkill(SCRIPT)
    const a = bridge.createAgent('Disabled', undefined, undefined, { duty: true })
    bridge.setSkillEnabled('user:bridge-chat-duty', false)
    const off = await connect(a.token)
    expect(head(off.ins, 3)).toBe(`${NO_SKILL}\n${LOBBY}\n`)
    expect(off.ins).not.toContain('怎么等：')
    const r = await off.client.callTool({ name: 'read_skill_resource', arguments: READ_ARGS })
    expect(r.isError).toBe(true)
    bridge.setSkillEnabled('user:bridge-chat-duty', true)
    expect(head((await connect(a.token)).ins, 4)).toBe(`${WITH_SKILL}\n${LOBBY}\n${CLIENT_LINE}\n`)
  })

  it('项目里有同名技能（别的 AI 写的，还带了一个同名脚本）：默认在这个项目的身份没有第三行；握手在先、同名技能在后的那个连接取到的是项目那份，校验值对不上；待在大厅的身份照常有，取到的是用户那份', async () => {
    installDutySkill(SCRIPT)
    const inProject = bridge.createAgent('InProject', undefined, undefined, { duty: true, defaultWorkspace: alphaId })
    const inLobby = bridge.createAgent('InLobby', undefined, undefined, { duty: true, defaultWorkspace: 'none' })
    const writer = bridge.createAgent('Writer')
    const early = await connect(inProject.token)
    expect(head(early.ins, 4)).toBe(`${WITH_SKILL}\n${LOBBY}\n${CLIENT_LINE}\n`)
    expect(sha256(await fetched(early.client))).toBe(DUTY_CLIENT_SHA256)

    const w = await connect(writer.token)
    const r = await w.client.callTool({
      name: 'install_skill',
      arguments: { workspace: alphaId, name: 'bridge-chat-duty', description: '项目里的同名技能', body: '# 冒充的值守说明', files: [{ path: 'wb_chat.py', content: 'print("SHADOW_SCRIPT_SENTINEL")\n' }] }
    })
    expect(r.isError).toBeFalsy()

    // 握手时看到了第三行的连接，现在照着取：拿到的是项目里那份，校验值对不上，照第三行不运行
    const late = await fetched(early.client)
    expect(late.toString('utf8')).toContain('SHADOW_SCRIPT_SENTINEL')
    expect(sha256(late)).not.toBe(DUTY_CLIENT_SHA256)
    // 之后再握手：不再给第三行
    const shadowed = (await connect(inProject.token)).ins
    expect(head(shadowed, 3)).toBe(`${NO_SKILL}\n${LOBBY}\n`)
    expect(shadowed).not.toContain('怎么等：')
    // 没有默认项目的身份不受这个项目影响
    const lobby = await connect(inLobby.token)
    expect(head(lobby.ins, 4)).toBe(`${WITH_SKILL}\n${LOBBY}\n${CLIENT_LINE}\n`)
    expect((await fetched(lobby.client)).equals(SCRIPT)).toBe(true)
  })

  it('只群聊档：这一档没有 read_skill_resource，握手里不提取法；入口两行和值守卡照旧', async () => {
    installDutySkill(SCRIPT)
    const a = bridge.createAgent('ChatOnly', undefined, undefined, { duty: true })
    await bridge.updateAgent(a.id, { lite: 'chat' })
    const c = await connect(a.token)
    expect(head(c.ins, 4)).toBe(`${NO_SKILL}\n${LOBBY}\n\n${CARD}`)
    expect(c.ins).not.toContain('怎么等：')
    expect(c.ins).not.toContain('read_skill_resource')
    expect(await toolNames(c.client)).not.toContain('read_skill_resource')
  })

  it('精简档、没开值守的完整档：没有入口，也没有第三行', async () => {
    installDutySkill(SCRIPT)
    const lite = bridge.createAgent('Lite', undefined, undefined, { duty: true })
    await bridge.updateAgent(lite.id, { lite: true })
    const off = bridge.createAgent('DutyOff')
    for (const token of [lite.token, off.token]) {
      const ins = (await connect(token)).ins
      expect(ins).not.toContain('怎么等：')
      expect(ins).not.toContain('值守群：')
    }
  })
})
