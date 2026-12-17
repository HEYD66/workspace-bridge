// T-26：多群聊后台自动回归测试（真实 Bridge + MCP Client，不起 Electron）
// 覆盖 005 #621 五条验收与 T-26 全部边界：
// 1) 13 个候选成员，新群只选 A：首次对外可见即带正确名单，仅 A 收加入提示与首帖，其余 12 人零通知、未读不涨、读不到新群内容
// 2) A 在建群前已阻塞在 chat_wait：建群后立即被唤醒，无需断开重连，下一轮收信即拿到新群首帖
// 3) 空白新建不夹带旧历史；另起带首帖只含用户指定文字，旧群消息原样保留；同序号消息互不串
// 4) 从主群另起不能归档主群；从子群另起成功才归档，未进新群的旧成员只知旧群已归档（不漏新群名/ID/首帖），新成员不读已归档积压，恢复后原记录完好
// 5) 非法名单（空数组、不存在成员、无工作区权限）、主群/任务线归档、超长标题或首帖：前置校验抛错，不留半成品群、旧群不归档、全员零通知
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import type { Agent, BridgeState } from '../src/core/types'

interface ConnectedAgent {
  agent: Agent
  client: Client
}

interface ToolOut {
  isError: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any
  notices: string[]
  rawNotices: string
}

async function callTool(c: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOut> {
  const r = await c.callTool({ name, arguments: args })
  const parts = ((r.content as { type: string; text?: string }[]) ?? [])
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
  const body = parts.find((t) => !t.startsWith('【通知】')) ?? '{}'
  const rawNotices = parts.filter((t) => t.startsWith('【通知】')).join('\n')
  const noticeLines = rawNotices
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- '))
    .map((l) => l.slice(2))
  let data: unknown = body
  try {
    data = JSON.parse(body)
  } catch {
    // plain text error
  }
  return { isError: Boolean(r.isError), data, notices: noticeLines, rawNotices }
}

describe('多群聊后台：原子建群带名单、首帖、另起归档与精准唤醒（T-26）', () => {
  let base: string
  let bridge: Bridge
  let wsId: string
  let mainCh: string
  let baseUrl: string
  const connected: ConnectedAgent[] = []

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-multi-chat-'))
    const wsRoot = path.join(base, 'ws-main')
    fs.mkdirSync(wsRoot, { recursive: true })
    bridge = new Bridge({
      dataDir: path.join(base, 'data'),
      workspaceRoot: wsRoot,
      port: 0,
      userSkillsDir: path.join(base, 'skills')
    })
    await bridge.start()
    wsId = bridge.getState().activeWorkspaceId!
    mainCh = `ws:${wsId}`
    baseUrl = bridge.getState().mcpUrl
  })

  afterEach(async () => {
    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })

  async function makeAgent(name: string): Promise<ConnectedAgent> {
    const agent = bridge.createAgent(name)
    const client = new Client({ name: `test-${name}`, version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(baseUrl), {
        requestInit: { headers: { Authorization: `Bearer ${agent.token}` } }
      })
    )
    const item = { agent, client }
    connected.push(item)
    return item
  }

  async function totalUnread(c: Client): Promise<number> {
    const r = await callTool(c, 'chat_channels')
    return (r.data as { unread: number }[]).reduce((s, x) => s + x.unread, 0)
  }

  it('13 个成员只选 A 建群：首次状态可见即带名单，仅 A 收一次加入通知，其余 12 人零通知且未读为 0、读不到新群消息', async () => {
    const peers: ConnectedAgent[] = []
    for (let i = 0; i < 13; i++) {
      peers.push(await makeAgent(`Agent-${i + 1}`))
    }
    const pickedA = peers[0]
    const others = peers.slice(1)

    // 主群先挑 3 人并留几条历史，确保新建群不会搬运旧记录
    bridge.setChatParticipants(mainCh, [peers[0].agent.id, peers[1].agent.id, peers[2].agent.id])
    bridge.sendChat({ channel: mainCh, text: '主群里的既有讨论' })
    for (const p of peers) {
      await callTool(p.client, 'chat_read')
    }

    // 观察所有发给前端的 state 快照：新群第一次出现就必须带着 partIds=[A]，绝不能先出现无 partIds 的全员状态
    const snapshots: BridgeState[] = []
    const onState = (st: BridgeState): void => {
      snapshots.push(JSON.parse(JSON.stringify(st)) as BridgeState)
    }
    bridge.on('state', onState)
    const created = bridge.createChatThread(wsId, {
      title: '后端协议专群',
      participants: [pickedA.agent.id]
    })
    bridge.off('state', onState)

    expect(created.partIds).toEqual([pickedA.agent.id])
    expect(snapshots.length).toBe(1)
    const firstSeen = snapshots[0].chat.channels.find((c) => c.id === created.id)
    expect(firstSeen?.partIds).toEqual([pickedA.agent.id])

    // 新群默认空白，不夹带主群历史
    expect(bridge.listChat({ channel: created.id })).toEqual([])

    // 用户在新群发一条讨论消息
    bridge.sendChat({ channel: created.id, text: '只给 Agent-1 看的协议细节' })

    // 其余 12 人：零通知、未读不涨、chat_read 拿不到新群消息
    for (const o of others) {
      const w = await callTool(o.client, 'whoami')
      expect(w.notices).toEqual([])
      expect(await totalUnread(o.client)).toBe(0)
      const rd = await callTool(o.client, 'chat_read')
      expect(rd.data.messages).toEqual([])
    }

    // 被选中的 A：收到加入通知，且读到新群消息
    const rA = await callTool(pickedA.client, 'chat_read')
    expect(rA.notices.some((n) => n.includes('后端协议专群') && n.includes(created.id))).toBe(true)
    expect(rA.data.messages.map((m: { text: string }) => m.text)).toEqual(['只给 Agent-1 看的协议细节'])
  })

  it('A 在建群前已阻塞在 chat_wait：建群带首帖后立即被唤醒，无需断开重连，下一轮收信即拿到首帖；两群同序号互不串', async () => {
    const a = await makeAgent('Alice')
    const b = await makeAgent('Bob')

    // 旧群先发 #1，后面核对新群 #1 同序号互不干扰
    const oldSub = bridge.createChatThread(wsId, { title: '旧话题', participants: [a.agent.id, b.agent.id], firstMessage: '旧群第一条' })
    await callTool(a.client, 'chat_read')
    await callTool(b.client, 'chat_read')

    // A 先进入长轮询阻塞等待（此时新群尚未创建）
    const waitPromise = callTool(a.client, 'chat_wait', { timeout_ms: 15_000, confirm: true })
    await new Promise((r) => setTimeout(r, 100))

    // 建新群（只勾 A，带首帖），不归档旧群
    const t0 = Date.now()
    const newSub = bridge.createChatThread(wsId, {
      title: '新话题',
      participants: [a.agent.id],
      firstMessage: '这是用户确认的新群首帖'
    })

    // 1) 正在阻塞的 chat_wait（不带 channel）动态纳入新群并直接拿到新群首帖（seq=1），woken_by='message'
    const w1 = await waitPromise
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(w1.isError).toBe(false)
    expect(w1.data.timed_out).toBeUndefined()
    expect(w1.data.woken_by).toBe('message')
    expect(w1.data.messages.length).toBe(1)
    expect(w1.data.messages[0]).toMatchObject({
      channel: newSub.id,
      seq: 1,
      from_id: 'user',
      text: '这是用户确认的新群首帖'
    })
    expect(w1.notices.some((n) => n.includes('新话题') && n.includes(newSub.id))).toBe(true)

    // 2) 同一个连接带 ack 确认首帖后，新群首帖已确认完毕，不会重复投递
    const w2 = await callTool(a.client, 'chat_read', { channel: newSub.id, confirm: true, ack: w1.data.next_ack })
    expect(w2.isError).toBe(false)
    expect(w2.data.messages).toEqual([])
    expect(w2.data.unread_left).toBe(0)

    // 3) 旧群记录仍在且可继续正常收发，同为 seq=1 互不串；未入选新群的 Bob 收不到新群首帖
    expect(bridge.listChat({ channel: oldSub.id }).map((m) => m.text)).toEqual(['旧群第一条'])
    expect(bridge.listChat({ channel: newSub.id }).map((m) => m.text)).toEqual(['这是用户确认的新群首帖'])
    expect(await totalUnread(b.client)).toBe(0)
    const bWho = await callTool(b.client, 'whoami')
    expect(bWho.rawNotices).not.toContain('新话题')
    expect(bWho.rawNotices).not.toContain('这是用户确认的新群首帖')
  })

  it('从子群「另起一个群」并归档原群：原群落入归档、未进新群的原成员仅知原群归档、新接入成员不读归档积压、恢复后完好', async () => {
    const a = await makeAgent('Alice')
    const b = await makeAgent('Bob')
    const outsider = await makeAgent('Outsider')

    // 原子群有 Alice 与 Bob，积累了多条历史
    const oldGroup = bridge.createChatThread(wsId, {
      title: '第一阶段讨论',
      participants: [a.agent.id, b.agent.id]
    })
    await callTool(a.client, 'chat_read')
    await callTool(b.client, 'chat_read')

    for (let i = 1; i <= 5; i++) {
      bridge.sendChat({ channel: oldGroup.id, text: `第一阶段积压-${i}` })
    }
    // Alice 先读了 2 条，剩 3 条未读；Bob 5 条全未读
    await callTool(a.client, 'chat_read', { channel: oldGroup.id, limit: 2 })

    // 从 oldGroup 另起新群，只选 Alice（不带 Bob），同时归档 oldGroup
    const nextGroup = bridge.createChatThread(wsId, {
      title: '第二阶段冲刺',
      participants: [a.agent.id],
      firstMessage: '阶段一结论：接口已定，阶段二由 Alice 落地',
      archiveChannel: oldGroup.id
    })

    // 原群已归档，新群正常在列
    expect(bridge.getState().chat.channels.find((c) => c.id === oldGroup.id)?.thread?.archived).toBe(true)
    expect(bridge.getState().chat.channels.find((c) => c.id === nextGroup.id)?.partIds).toEqual([a.agent.id])

    // Bob（在原群、不在新群）：只收到原群归档提示，绝不包含新群名字、ID 或首帖
    const bRead = await callTool(b.client, 'chat_read')
    expect(bRead.data.messages).toEqual([])
    expect(bRead.notices.length).toBe(1)
    expect(bRead.notices[0]).toContain('第一阶段讨论')
    expect(bRead.notices[0]).toContain('归档')
    expect(bRead.rawNotices).not.toContain('第二阶段冲刺')
    expect(bRead.rawNotices).not.toContain(nextGroup.id)
    expect(bRead.rawNotices).not.toContain('阶段一结论')

    // Outsider（既不在原群也不在新群）：零通知、零消息
    const outRead = await callTool(outsider.client, 'chat_read')
    expect(outRead.notices).toEqual([])
    expect(outRead.data.messages).toEqual([])

    // Alice（既在原群又在新群）：收到合并后的单条状态提示，并只读到新群首帖（不读已归档旧群剩余的 3 条）
    const aRead = await callTool(a.client, 'chat_read')
    expect(aRead.notices.filter((n) => n.startsWith('[群聊] 用户在')).length).toBe(1)
    expect(aRead.notices[0]).toContain('第二阶段冲刺')
    expect(aRead.notices[0]).toContain('第一阶段讨论')
    expect(aRead.data.messages.map((m: { text: string }) => m.text)).toEqual(['阶段一结论：接口已定，阶段二由 Alice 落地'])

    // 此后新接入的成员 Newcomer：默认读不到已归档群的那 5 条历史积压
    const newcomer = await makeAgent('Newcomer')
    const newRead = await callTool(newcomer.client, 'chat_read')
    expect(newRead.data.messages).toEqual([])

    // 用户恢复原群后，原群 5 条记录完好无损
    bridge.archiveChatThread(oldGroup.id, false)
    expect(bridge.listChat({ channel: oldGroup.id }).length).toBe(5)
  })

  it('前置校验原子性：空名单、未知成员、无权限成员、归档主群或任务线、超长参数均抛错，不留半成品群、不归档旧群、零通知', async () => {
    const a = await makeAgent('Alice')
    const restricted = await makeAgent('Restricted')
    await bridge.setWorkspaceMembers(wsId, [a.agent.id]) // 仅 Alice 有该项目访问权
    // setWorkspaceMembers 会断开受影响连接，给 Alice 重新连一个新会话用于断言零通知
    const aFresh = new Client({ name: 'alice-fresh', version: '1.0.0' })
    await aFresh.connect(new StreamableHTTPClientTransport(new URL(baseUrl), { requestInit: { headers: { Authorization: `Bearer ${a.agent.token}` } } }))
    connected.push({ agent: a.agent, client: aFresh })

    const otherRoot = path.join(base, 'ws-other')
    fs.mkdirSync(otherRoot, { recursive: true })
    const wOther = await bridge.addWorkspace(otherRoot)
    const otherThread = bridge.createChatThread(wOther.id, '别的项目的群')

    const keepGroup = bridge.createChatThread(wsId, { title: '必须保留的旧群', participants: [a.agent.id] })
    await callTool(aFresh, 'chat_read') // 清空前置通知

    const task = bridge.createTask({ title: '测试任务线', assigneeId: a.agent.id }, wsId)
    const taskThreadId = bridge.taskChatThread(task.id, wsId).id
    expect(taskThreadId).toBeTruthy()
    await callTool(aFresh, 'whoami') // 清空建任务产生的派活通知

    const countBefore = bridge.getState().chat.channels.length
    let stateEmits = 0
    const onState = (): void => {
      stateEmits++
    }
    bridge.on('state', onState)

    // 1) 空参与名单
    expect(() => bridge.createChatThread(wsId, { title: '坏群1', participants: [], archiveChannel: keepGroup.id })).toThrow(/至少选一个/)
    // 2) 不存在的成员
    expect(() => bridge.createChatThread(wsId, { title: '坏群2', participants: ['no-such-agent'], archiveChannel: keepGroup.id })).toThrow(/不存在/)
    // 3) 没有该项目访问权的成员
    expect(() => bridge.createChatThread(wsId, { title: '坏群3', participants: [restricted.agent.id], archiveChannel: keepGroup.id })).toThrow(/访问权/)
    // 4) 试图归档项目默认主群
    expect(() => bridge.createChatThread(wsId, { title: '坏群4', participants: [a.agent.id], archiveChannel: mainCh })).toThrow(/主群聊/)
    // 5) 试图归档大厅
    expect(() => bridge.createChatThread(wsId, { title: '坏群5', participants: [a.agent.id], archiveChannel: 'general' })).toThrow(/大厅/)
    // 6) 试图归档任务的线
    expect(() => bridge.createChatThread(wsId, { title: '坏群6', participants: [a.agent.id], archiveChannel: taskThreadId })).toThrow(/任务/)
    // 6b) 试图跨项目归档别的项目的群
    expect(() => bridge.createChatThread(wsId, { title: '坏群6b', participants: [a.agent.id], archiveChannel: otherThread.id })).toThrow(/同一个项目/)
    // 7) 超长标题与超长首帖
    expect(() => bridge.createChatThread(wsId, { title: '长'.repeat(61), participants: [a.agent.id], archiveChannel: keepGroup.id })).toThrow(/标题/)
    expect(() => bridge.createChatThread(wsId, { title: '坏群8', participants: [a.agent.id], firstMessage: '字'.repeat(8001), archiveChannel: keepGroup.id })).toThrow(/超过/)

    bridge.off('state', onState)

    // 没有任何半成品群产生，没有触发任何多余 state 推送，旧群未归档，成员零通知
    expect(stateEmits).toBe(0)
    expect(bridge.getState().chat.channels.length).toBe(countBefore)
    expect(bridge.getState().chat.channels.find((c) => c.id === keepGroup.id)?.thread?.archived).toBeUndefined()
    const w = await callTool(aFresh, 'whoami')
    expect(w.notices).toEqual([])
  })
})
