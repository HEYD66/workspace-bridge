// AI 自己开群（chat_create）、给自己开的群加人移人（chat_members）：真实 Bridge + MCP Client，不起 Electron
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import type { Agent } from '../src/core/types'

interface ToolOut {
  isError: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any
  text: string
  notices: string
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOut> {
  const r = await c.callTool({ name, arguments: args })
  const parts = ((r.content as { type: string; text?: string }[]) ?? []).filter((p) => p.type === 'text').map((p) => p.text ?? '')
  const body = parts.find((t) => !t.startsWith('【通知】')) ?? '{}'
  let data: unknown = body
  try {
    data = JSON.parse(body)
  } catch {
    // 报错是纯文字
  }
  return { isError: Boolean(r.isError), data, text: body, notices: parts.filter((t) => t.startsWith('【通知】')).join('\n') }
}

describe('AI 开群、拉人（chat_create / chat_members）', () => {
  let base: string
  let bridge: Bridge
  let wsId: string
  let baseUrl: string
  const clients: Client[] = []

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-chat-create-'))
    const wsRoot = path.join(base, 'ws-main')
    fs.mkdirSync(wsRoot, { recursive: true })
    bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    wsId = bridge.getState().activeWorkspaceId!
    baseUrl = bridge.getState().mcpUrl
  })

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {})
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })

  async function connect(agent: Agent): Promise<Client> {
    const client = new Client({ name: `test-${agent.name}`, version: '1.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(baseUrl), { requestInit: { headers: { Authorization: `Bearer ${agent.token}` } } }))
    clients.push(client)
    // 先把接入时的通知取走
    await call(client, 'whoami')
    return client
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const thread = (ch: string) => (bridge as any).chat.thread(ch) as { createdBy?: string; title: string } | undefined

  it('开群：自己在群里、记成创建者；只有被拉的人收到通知，首帖能读到；没拉的人没有通知', async () => {
    const alice = bridge.createAgent('Alice')
    const bob = bridge.createAgent('Bob')
    const carol = bridge.createAgent('Carol')
    const A = await connect(alice)
    const B = await connect(bob)
    const C = await connect(carol)

    const r = await call(A, 'chat_create', { title: '接口对齐', members: ['Bob'], first_message: '@Bob 来对一下接口' })
    expect(r.isError).toBe(false)
    const ch = r.data.channel as string
    expect(ch).toMatch(/^ws:.+\.c_/)
    expect(r.data.participants.sort()).toEqual(['Alice', 'Bob'])
    expect(thread(ch)?.createdBy).toBe(alice.id)

    const b = await call(B, 'chat_read', { channel: ch })
    expect(b.notices).toMatch(/Alice 在.*开了群聊「接口对齐」，把你拉了进来/)
    expect(JSON.stringify(b.data)).toContain('来对一下接口')
    const c = await call(C, 'whoami')
    expect(c.notices).not.toContain('接口对齐')

    // 改名后创建者还在
    bridge.renameChatThread(ch, '接口对齐 v2')
    expect(thread(ch)?.createdBy).toBe(alice.id)
  })

  it('加人、移人：只有开群的人能改；不能移自己；被拉、被移的人收到通知', async () => {
    const alice = bridge.createAgent('Alice')
    const bob = bridge.createAgent('Bob')
    const carol = bridge.createAgent('Carol')
    const A = await connect(alice)
    const B = await connect(bob)
    const C = await connect(carol)
    const ch = (await call(A, 'chat_create', { title: '小组', members: ['Bob'] })).data.channel as string
    await call(B, 'whoami')

    const m = await call(A, 'chat_members', { channel: ch, add: ['Carol'], remove: ['Bob'] })
    expect(m.isError).toBe(false)
    expect(m.data.members.sort()).toEqual(['Alice', 'Carol'])
    expect((await call(C, 'whoami')).notices).toMatch(/Alice 把你拉进了群聊/)
    expect((await call(B, 'whoami')).notices).toMatch(/Alice 把你移出了群聊/)

    const notMine = await call(C, 'chat_members', { channel: ch, add: ['Bob'] })
    expect(notMine.isError).toBe(true)
    expect(notMine.text).toMatch(/不是你开的/)
    const self = await call(A, 'chat_members', { channel: ch, remove: ['Alice'] })
    expect(self.isError).toBe(true)
    expect(self.text).toMatch(/不能把自己移出/)

    // 用户开的群、项目主群聊：AI 改不了
    const userGroup = bridge.createChatThread(wsId, { title: '用户的群', participants: [alice.id] })
    expect((await call(A, 'chat_members', { channel: userGroup.id, add: ['Bob'] })).text).toMatch(/不是你开的/)
    expect((await call(A, 'chat_members', { channel: `ws:${wsId}`, add: ['Bob'] })).text).toMatch(/只能改你用 chat_create 开的群/)
  })

  it('进不了项目的人拉不进来；不认识的名字报错；都不留半成品群', async () => {
    const alice = bridge.createAgent('Alice')
    const outsider = bridge.createAgent('Outsider')
    await bridge.setWorkspaceMembers(wsId, [alice.id])
    const before = bridge.getState().chat.channels.length
    expect(() => bridge.createChatThreadAsAgent(alice.id, wsId, { title: 'x', members: [outsider.id] })).toThrow(/进不了项目/)
    expect(() => bridge.createChatThreadAsAgent(outsider.id, wsId, { title: 'x' })).toThrow(/不能访问工作区/)
    expect(bridge.getState().chat.channels.length).toBe(before)
    const A = await connect(alice)
    const r = await call(A, 'chat_create', { title: 'y', members: ['没有这个人'] })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/成员「没有这个人」不存在/)
    expect(bridge.getState().chat.channels.length).toBe(before)
  })
})
