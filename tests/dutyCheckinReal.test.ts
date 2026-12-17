// T-46 + T-47：首次报到接上真实的发言记录以后（真 Bridge、真聊天存储、真 MCP 客户端，事实来源不再是假的）。
// 签收三例：全新身份被提示并报到；同一个身份换了对话不再被催；发出去了但没收到回执不重报。
// 另外：老身份（建的时候没在记）不催；私聊、别人的发言、用户的发言不算报到；重启工作台以后结论不变
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { CHECKIN_FIRST, CHECKIN_POSTED } from '../src/core/dutyEntry'
import { CHECKIN_IDLE_MS, CheckinClaims } from '../src/core/dutyCheckin'

const LOBBY = '值守群：大厅（channel=general）'
const FIRST = `${LOBBY}。${CHECKIN_FIRST}`
const POSTED = `${LOBBY}。${CHECKIN_POSTED}`

let base: string
let bridge: Bridge
let url: string
let alphaId: string
const clients: Client[] = []

function newBridge(): Bridge {
  return new Bridge({ dataDir: path.join(base, 'data'), workspaceRoots: [path.join(base, 'alpha')], port: 0, userSkillsDir: path.join(base, 'skills') })
}
async function open(token: string, reader?: string): Promise<{ ins: string; client: Client; sessionId: string }> {
  const c = new Client({ name: 'duty-checkin-real', version: '1.0.0' })
  const t = new StreamableHTTPClientTransport(new URL(reader ? `${url}?reader=${reader}` : url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
  await c.connect(t)
  clients.push(c)
  return { ins: c.getInstructions() ?? '', client: c, sessionId: t.sessionId ?? '' }
}
const connect = async (token: string, reader?: string): Promise<string> => (await open(token, reader)).ins
const line2 = (ins: string): string => ins.split('\n')[1]
async function say(client: Client, args: Record<string, unknown>): Promise<void> {
  const r = await client.callTool({ name: 'chat_send', arguments: args })
  expect(r.isError, JSON.stringify(r.content)).not.toBe(true)
}
/** 用户在团队页勾了值守再点创建：建身份时就带着值守开关。只有这样建的身份，服务器才从头记它在值守群发没发过言 */
async function dutyAgent(name: string, patch: Record<string, unknown> = {}): Promise<{ id: string; token: string }> {
  const a = bridge.createAgent(name, undefined, undefined, { duty: true })
  if (Object.keys(patch).length) await bridge.updateAgent(a.id, patch)
  return a
}
async function closeAll(): Promise<void> {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
}

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-duty-checkin-real-'))
  fs.mkdirSync(path.join(base, 'alpha'), { recursive: true })
  bridge = newBridge()
  await bridge.start()
  url = bridge.getState().mcpUrl
  alphaId = bridge.getState().activeWorkspaceId!
})

afterEach(async () => {
  await closeAll()
  await bridge.stop()
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('签收三例（真实发言记录）', () => {
  it('一 · 全新的身份：大厅里已经有别人的旧消息，它的握手仍写「先报到一次」；它发了一条公开消息以后，这句话就没了', async () => {
    bridge.chat.send({ kind: 'user', id: 'user', name: '你' }, { text: '旧消息一' }, 'general')
    const other = bridge.createAgent('Other')
    const oc = await open(other.token)
    await say(oc.client, { channel: 'general', text: '别的 AI 说的话' })

    const a = await dutyAgent('Fresh')
    const first = await open(a.token)
    expect(line2(first.ins)).toBe(FIRST)
    await say(first.client, { channel: 'general', text: 'Fresh 到了，在大厅等。' })
    expect(line2(await connect(a.token))).toBe(POSTED)
  })

  it('二 · 同一个身份换了对话：报过到以后，新对话、旧对话关掉以后的新对话、副连接，都不再被催', async () => {
    const a = await dutyAgent('SameIdentity')
    const first = await open(a.token)
    expect(line2(first.ins)).toBe(FIRST)
    await say(first.client, { channel: 'general', text: '报到' })
    expect(line2(await connect(a.token))).toBe(POSTED)
    await bridge.disconnectAgent(a.id)
    expect(line2(await connect(a.token))).toBe(POSTED)
    expect(line2(await connect(a.token, 'proxy'))).toBe(POSTED)
  })

  it('三 · 发出去了但没收到回执：消息已经在群里，不管它等没等到回执，重连都说已经发过言', async () => {
    const a = await dutyAgent('LostReceipt')
    const first = await open(a.token)
    expect(line2(first.ins)).toBe(FIRST)
    // 绕开客户端直接发请求：消息一落下就掐断，回执一个字节都不读
    const ac = new AbortController()
    const req = fetch(url, {
      method: 'POST',
      signal: ac.signal,
      headers: { Authorization: `Bearer ${a.token}`, 'mcp-session-id': first.sessionId, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'chat_send', arguments: { channel: 'general', text: '报到（回执没收到）' } } })
    }).catch(() => undefined)
    const landed = (): boolean => bridge.chat.list({ channel: 'general', viewer: 'user' }).some((m) => m.from.id === a.id)
    for (let i = 0; i < 100 && !landed(); i++) await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    await req
    expect(landed()).toBe(true)
    // 它不知道发没发成功，换了个对话重连：握手说已经发过言，不会再报一次
    await bridge.disconnectAgent(a.id)
    const again = await connect(a.token)
    expect(line2(again)).toBe(POSTED)
    expect(again).not.toContain('先报到一次')
  })

  it('没发成功的报到以后还能补：领了提示的对话还开着时别的对话不被催；它关了、群里仍没有它的发言，下一个对话重新被提示', async () => {
    const a = await dutyAgent('Retry')
    expect(line2(await connect(a.token))).toBe(FIRST)
    expect(line2(await connect(a.token))).toBe(LOBBY)
    await bridge.disconnectAgent(a.id)
    expect(line2(await connect(a.token))).toBe(FIRST)
  })

  it('新 AI 先试连：只握手不调工具、也不关会话的空连接领了提示，过了 3 秒新的主连接能领过去；新连接调过工具以后就一直归它', async () => {
    // 假的钟：只给首次提示的占位用，其余照常
    let t = 1_000_000
    ;(bridge as unknown as { checkinClaims: CheckinClaims }).checkinClaims = new CheckinClaims(() => t)
    const a = await dutyAgent('Prober')
    // A：脚本试连，只 initialize / tools/list，不调工具，也不发 DELETE
    const probe = await open(a.token)
    expect(line2(probe.ins)).toBe(FIRST)
    await probe.client.listTools()
    // 3 秒内又来一条：不给（两条同时握手只给一条）
    t += 1_000
    expect(line2(await connect(a.token))).toBe(LOBBY)
    // 超过 3 秒：A 当是被扔下的，B 领到
    t += CHECKIN_IDLE_MS
    const b = await open(a.token)
    expect(line2(b.ins)).toBe(FIRST)
    // A 还挂在会话列表里，没关
    expect(bridge.listAgentSessions(a.id).map((s) => s.id)).toContain(probe.sessionId)
    const who = await b.client.callTool({ name: 'whoami', arguments: {} })
    expect(who.isError).not.toBe(true)
    // B 调过工具：再过多久，C 都不给
    t += 10 * 60_000
    const c = await connect(a.token)
    expect(line2(c)).toBe(LOBBY)
    expect(c).not.toContain('先报到一次')
  })
})

describe('什么算报到，什么不算', () => {
  it('私聊、别人的发言、用户的发言都不算；自己在别的群说话不算在这个群报过到', async () => {
    const a = await dutyAgent('Quiet')
    const other = bridge.createAgent('Other')
    const first = await open(a.token)
    expect(line2(first.ins)).toBe(FIRST)
    await say(first.client, { to: 'user', text: '私下跟用户说一句' })
    await say(first.client, { channel: `ws:${alphaId}`, text: '在项目群里说一句' })
    const oc = await open(other.token)
    await say(oc.client, { channel: 'general', text: `@${'Quiet'} 你好` })
    bridge.chat.send({ kind: 'user', id: 'user', name: '你' }, { text: '用户说的话' }, 'general')
    await bridge.disconnectAgent(a.id)
    expect(line2(await connect(a.token))).toBe(FIRST)
  })

  it('从副连接发的公开消息也算这个身份发过言', async () => {
    const a = await dutyAgent('ViaReader')
    const proxy = await open(a.token, 'proxy')
    expect(line2(proxy.ins)).toBe(LOBBY)
    await say(proxy.client, { channel: 'general', text: '代理替它发的' })
    expect(line2(await connect(a.token))).toBe(POSTED)
  })

  it('不能切去别的群报到；普通群里发言仍可用，且不能冒充大厅报到或消耗大厅的证据', async () => {
    const a = await dutyAgent('LaterGroup')
    const group = bridge.createChatThread(alphaId, '后来建的')
    await expect(bridge.updateAgent(a.id, { dutyChannel: group.id })).rejects.toThrow('大厅')
    const first = await open(a.token)
    expect(line2(first.ins)).toBe(FIRST)
    await say(first.client, { channel: group.id, text: '回复这个群' })
    await bridge.disconnectAgent(a.id)
    const back = await open(a.token)
    expect(line2(back.ins)).toBe(FIRST)
    await say(back.client, { channel: 'general', text: '到大厅了' })
    expect(line2(await connect(a.token))).toBe(POSTED)
  })

  it('关掉值守以后在原来的群发言：不新增记录；再打开值守也不催、也不说发过言；开着值守时在那里发言以后才是「发过言」', async () => {
    const a = await dutyAgent('SwitchedOff')
    expect(line2(await connect(a.token))).toBe(FIRST)
    await bridge.disconnectAgent(a.id)
    await bridge.updateAgent(a.id, { duty: false })
    const off = await open(a.token)
    expect(off.ins).not.toContain('值守群：')
    await say(off.client, { channel: 'general', text: '关着值守时说的话' })
    const file = path.join(base, 'data', 'chat', 'post_facts.json')
    const posted = (): unknown => (JSON.parse(fs.readFileSync(file, 'utf8')) as { members?: Record<string, { posted?: unknown }> }).members?.[a.id]?.posted
    expect(posted() ?? {}).toEqual({})
    await bridge.disconnectAgent(a.id)
    await bridge.updateAgent(a.id, { duty: true })
    const on = await open(a.token)
    expect(line2(on.ins)).toBe(LOBBY)
    await say(on.client, { channel: 'general', text: '开着值守时说的话' })
    expect(line2(await connect(a.token))).toBe(POSTED)
    expect(Object.keys((posted() ?? {}) as object)).toEqual(['general'])
  })

  it('旧客户端创建时显式填大厅：照样从创建时记；在那里公开发言后不再催', async () => {
    const a = bridge.createAgent('ExplicitLobby', undefined, undefined, { defaultWorkspace: alphaId, duty: true, dutyChannel: 'general' })
    const first = await open(a.token)
    expect(first.ins.split('\n')[0]).toContain('chat_send 明传 channel=general') // 不能把不传 channel 当大厅：它有默认项目
    expect(line2(first.ins)).toBe(FIRST)
    await say(first.client, { channel: 'general', text: '到了' })
    expect(line2(await connect(a.token))).toBe(POSTED)
  })

  it('只群聊档：同样', async () => {
    const a = await dutyAgent('ChatOnly', { lite: 'chat' })
    const first = await open(a.token)
    expect(line2(first.ins)).toBe(FIRST)
    await say(first.client, { channel: 'general', text: '报到' })
    expect(line2(await connect(a.token))).toBe(POSTED)
  })
})

describe('不知道的时候不催', () => {
  it('老身份（建的时候没在记）：握手和以前一样，不写先报到，也不写不用再报到；它发过言以后才有记录', async () => {
    // 不经 createAgent，直接写进配置：相当于升级前就有的身份
    const legacy = bridge.config.addAgent('Legacy')
    await bridge.updateAgent(legacy.id, { duty: true })
    const first = await open(legacy.token)
    expect(line2(first.ins)).toBe(LOBBY)
    expect(first.ins).not.toContain('先报到一次')
    expect(first.ins).not.toContain('不用再报到')
  })

  it('建好以后才打开值守开关的身份：没有从头记，不催；它在大厅公开发言以后才是「发过言」', async () => {
    const a = bridge.createAgent('SwitchedOnLater')
    await bridge.updateAgent(a.id, { duty: true })
    const first = await open(a.token)
    expect(line2(first.ins)).toBe(LOBBY)
    await say(first.client, { channel: 'general', text: '我在' })
    expect(line2(await connect(a.token))).toBe(POSTED)
  })

  it('没开值守的普通身份在群里聊天：不为它建发言记录', async () => {
    const a = bridge.createAgent('Plain')
    const c = await open(a.token)
    await say(c.client, { channel: 'general', text: '普通发言' })
    await say(c.client, { channel: `ws:${alphaId}`, text: '项目群里的普通发言' })
    // 对照：同一个文件里，值守身份发过言是有记录的；这样上面「没有」才不是因为找错了文件
    const d = await dutyAgent('PlainControl')
    await say((await open(d.token)).client, { channel: 'general', text: '到了' })
    const file = path.join(base, 'data', 'chat', 'post_facts.json')
    expect(fs.existsSync(file)).toBe(true)
    const text = fs.readFileSync(file, 'utf8')
    expect(text).toContain(d.id)
    expect(text).not.toContain(a.id)
    expect(text).not.toContain('普通发言')
    expect(text).not.toContain('到了')
  })

  it('重启工作台以后：报过到的还是「发过言」；没报过的重新被提示（内存里的占位没了，记录里仍然没有它的发言）', async () => {
    const done = await dutyAgent('Done')
    const todo = await dutyAgent('Todo')
    const dc = await open(done.token)
    await say(dc.client, { channel: 'general', text: '报到' })
    expect(line2(await connect(todo.token))).toBe(FIRST)

    await closeAll()
    await bridge.stop()
    bridge = newBridge()
    await bridge.start()
    url = bridge.getState().mcpUrl

    expect(line2(await connect(done.token))).toBe(POSTED)
    expect(line2(await connect(todo.token))).toBe(FIRST)
  })
})

describe('新人整条路：只拿到连接信息', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any }> {
    const r = await c.callTool({ name, arguments: args })
    const parts = ((r.content as { type: string; text?: string }[]) ?? []).filter((p) => p.type === 'text' && typeof p.text === 'string').map((p) => p.text as string)
    const body = parts.find((t) => !t.startsWith('【通知】')) ?? '{}'
    let data: unknown = body
    try {
      data = JSON.parse(body)
    } catch {
      // 纯文字
    }
    return { isError: Boolean(r.isError), data }
  }

  it('到大厅报到一次 → 不背旧聊 → 等全部频道 → 被拉进新群，在新群回第一帖 → 换个对话回来不再报到', async () => {
    // 它来之前大厅里已经有话，还有一条点全员的
    const user = { kind: 'user' as const, id: 'user', name: '你' }
    bridge.chat.send(user, { text: '很早以前的一句' }, 'general')
    bridge.chat.send(user, { text: '@所有人 很早以前点过全员' }, 'general')

    // 用户在团队页新建一个网页 AI：待在大厅、勾了值守
    const a = bridge.createAgent('Newcomer', undefined, undefined, { defaultWorkspace: 'none', duty: true })
    const first = await open(a.token)
    const lines = first.ins.split('\n')
    expect(lines[0]).toContain('报到地点固定为大厅')
    expect(lines[1]).toBe(FIRST)
    expect(first.ins).toContain('没有默认项目（你在大厅）')

    // 不背旧聊：没有未读，旧的点全员叫不醒它
    const read = await call(first.client, 'chat_read', {})
    expect(read.isError).toBe(false)
    expect(read.data.messages ?? []).toHaveLength(0)
    expect(read.data.unread_left ?? 0).toBe(0)

    // 报到：不传频道，发到大厅
    const sent = await call(first.client, 'chat_send', { text: 'Newcomer 到了，在大厅等安排。' })
    expect(sent.isError).toBe(false)
    expect(sent.data.channel).toBe('general')

    // 等全部可见频道；这时用户另起一个群、把它选进去、发了第一帖
    const waiting = call(first.client, 'chat_wait', { timeout_ms: 10_000 })
    await new Promise((r) => setTimeout(r, 80))
    const group = bridge.createChatThread(alphaId, { title: '新活', participants: [a.id], firstMessage: '第一帖：在这个群回我' })
    const woke = await waiting
    expect(woke.data.woken_by).toBe('message')
    expect(woke.data.messages).toHaveLength(1)
    expect(woke.data.messages[0]).toMatchObject({ channel: group.id, text: '第一帖：在这个群回我' })

    // 在新群回
    const reply = await call(first.client, 'chat_send', { channel: group.id, reply_to: woke.data.messages[0].id, text: '收到，在这个群。' })
    expect(reply.isError).toBe(false)
    expect(reply.data.channel).toBe(group.id)
    const inGroup = bridge.chat.list({ channel: group.id, viewer: 'user' })
    expect(inGroup.map((m) => m.text)).toEqual(['第一帖：在这个群回我', '收到，在这个群。'])
    // 没有回到大厅去
    expect(bridge.chat.list({ channel: 'general', viewer: 'user' }).filter((m) => m.from.id === a.id)).toHaveLength(1)

    // 同一个身份换了个对话接进来：不再被催报到
    expect(line2(await connect(a.token))).toBe(POSTED)
  })
})
