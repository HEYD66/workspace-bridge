// T-47（Step A）：群聊入场起点与可见区间、动态等待扩圈、严格按读者确认 ack、副连接独立游标、建群首帖原子回滚
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bridge } from '../src/core/bridge'
import type { Agent } from '../src/core/types'

interface ConnectedClient {
  agent: Agent
  client: Client
  reader?: string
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

describe('T-47：群聊入场起点、无权期隔离、动态等新群首帖、严格确认与建群原子回滚', () => {
  let base: string
  let dataDir: string
  let wsRoot: string
  let bridge: Bridge
  let wsId: string
  let wsCh: string
  let baseUrl: string
  const connected: ConnectedClient[] = []

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-chat-entry-'))
    dataDir = path.join(base, 'data')
    wsRoot = path.join(base, 'ws-main')
    fs.mkdirSync(wsRoot, { recursive: true })
    bridge = new Bridge({
      dataDir,
      workspaceRoot: wsRoot,
      port: 0,
      userSkillsDir: path.join(base, 'skills')
    })
    await bridge.start()
    wsId = bridge.getState().activeWorkspaceId!
    wsCh = `ws:${wsId}`
    baseUrl = bridge.getState().mcpUrl
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })

  async function connectClient(agent: Agent, reader?: string): Promise<ConnectedClient> {
    const url = new URL(baseUrl)
    if (reader) url.searchParams.set('reader', reader)
    const client = new Client({ name: `test-${agent.name}${reader ? `-${reader}` : ''}`, version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${agent.token}` } }
      })
    )
    const item: ConnectedClient = { agent, client, reader }
    connected.push(item)
    return item
  }

  async function makeAgent(name: string, machineAccess?: boolean): Promise<ConnectedClient> {
    const agent = bridge.createAgent(name, undefined, machineAccess)
    return connectClient(agent)
  }

  it('新建身份不背入场前旧聊与旧 @所有人，旁人未读与用户红点不变；无 entries.json 老身份升级零扫库照旧', async () => {
    const veteran = await makeAgent('Veteran')
    const helper = await makeAgent('Helper')

    // 先在大厅和项目群堆旧消息、群体点名、他人私聊；Veteran 全程不读（cursor===0）
    await callTool(helper.client, 'chat_send', { channel: 'general', text: '大厅旧闲聊 1' })
    await callTool(helper.client, 'chat_send', { channel: 'general', text: '@所有人 大厅旧全体点名' })
    await callTool(helper.client, 'chat_send', { channel: 'general', to: veteran.agent.id, text: '给老成员的旧私聊' })
    bridge.sendChat({ channel: wsCh, text: '@所有人 项目群入场前公告' })

    const userGeneralBefore = bridge.getState().chat.channels.find((c) => c.id === 'general')!
    expect(userGeneralBefore.unread).toBeGreaterThanOrEqual(3)

    // 新身份此刻创建并接入
    const rookie = await makeAgent('Rookie')

    // 1) 新身份未读数、点名数、通知全部为 0，旧 @所有人 绝不唤醒 chat_wait
    const rookieChs = (await callTool(rookie.client, 'chat_channels')).data as { id: string; unread: number; mentions: number }[]
    expect(rookieChs.find((c) => c.id === 'general')).toMatchObject({ unread: 0, mentions: 0 })
    expect(rookieChs.find((c) => c.id === wsCh)).toMatchObject({ unread: 0, mentions: 0 })
    expect((await callTool(rookie.client, 'whoami')).rawNotices).toBe('')
    expect((await callTool(rookie.client, 'chat_read', { channel: 'general' })).data.messages).toEqual([])
    expect((await callTool(rookie.client, 'chat_read', { channel: wsCh })).data.messages).toEqual([])

    const waitOld = await callTool(rookie.client, 'chat_wait', { timeout_ms: 150 })
    expect(waitOld.data.timed_out).toBe(true)
    expect(waitOld.data.messages).toEqual([])

    // 新身份显式往前翻大厅公共历史仍可看，但他人私聊照常隔离
    const history = await callTool(rookie.client, 'chat_read', { channel: 'general', before: 10 })
    expect(history.data.messages.map((m: { text: string }) => m.text)).toEqual(['大厅旧闲聊 1', '@所有人 大厅旧全体点名'])

    // 2) 入场后立刻发新帖：新身份只收到这一条，老成员（cursor===0）的旧未读和用户界面未读原封不动
    bridge.sendChat({ channel: 'general', text: '入场后的第一句欢迎' })
    const rookieFresh = await callTool(rookie.client, 'chat_read', { channel: 'general' })
    expect(rookieFresh.data.messages.map((m: { text: string }) => m.text)).toEqual(['入场后的第一句欢迎'])

    const vetChs = (await callTool(veteran.client, 'chat_channels')).data as { id: string; unread: number; mentions: number }[]
    expect(vetChs.find((c) => c.id === 'general')).toMatchObject({ unread: 4, mentions: 2 })
    expect(vetChs.find((c) => c.id === wsCh)).toMatchObject({ unread: 1, mentions: 1 })
    const userGeneralAfter = bridge.getState().chat.channels.find((c) => c.id === 'general')!
    expect(userGeneralAfter.unread).toBe(userGeneralBefore.unread)

    // 3) 模拟从旧版本升级（删掉 entries.json 重启）：老身份无记录默认全开，不丢任何未读
    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()
    fs.rmSync(path.join(dataDir, 'chat', 'entries.json'), { force: true })

    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl
    const vetReconnected = await connectClient(veteran.agent)
    const vetAfterUpgrade = (await callTool(vetReconnected.client, 'chat_channels')).data as { id: string; unread: number }[]
    expect(vetAfterUpgrade.find((c) => c.id === 'general')?.unread).toBe(4)
  })

  it('不看 cursor===0 猜首次：群外定向消息把 cursor 推到 >0 后再入群，仍不放出入群前的无权群聊', async () => {
    const insider = await makeAgent('Insider')
    const outsider = await makeAgent('Outsider')

    bridge.setChatParticipants(wsCh, [insider.agent.id])
    await callTool(outsider.client, 'whoami') // 清掉干活方式提示

    // 群内先聊 G1，用户点名群外的 Outsider 发 D2（Outsider 读完后 cursor=2 > 0），群内再聊 G3（含 @所有人）
    await callTool(insider.client, 'chat_send', { channel: wsCh, text: 'G1 群内早期讨论' })
    bridge.sendChat({ channel: wsCh, text: `@Outsider D2 只找你核对一下参数` })
    const directRead = await callTool(outsider.client, 'chat_read', { channel: wsCh })
    expect(directRead.data.messages.map((m: { text: string }) => m.text)).toEqual(['@Outsider D2 只找你核对一下参数'])
    await callTool(insider.client, 'chat_send', { channel: wsCh, text: '@所有人 G3 还在群外时的群聊' })

    // 此时 Outsider 在 wsCh 的 cursor 已经是 2（非 0），现在把它正式加进群
    bridge.setChatParticipants(wsCh, [insider.agent.id, outsider.agent.id])
    await callTool(outsider.client, 'whoami')

    // 不能因为 cursor>0 把 G3 当普通续接推送出来（默认读与未读数都严挡 G1/G3）；但因 Outsider 原本就有项目频道访问权，入群后显式 after:0 可主动回查公开群史
    const chInfo = ((await callTool(outsider.client, 'chat_channels')).data as { id: string; unread: number; mentions: number }[]).find(
      (c) => c.id === wsCh
    )!
    expect(chInfo).toMatchObject({ unread: 0, mentions: 0 })
    expect((await callTool(outsider.client, 'chat_read', { channel: wsCh })).data.messages).toEqual([])
    expect((await callTool(outsider.client, 'chat_read', { channel: wsCh, after: 0, mark_read: false })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      'G1 群内早期讨论',
      '@Outsider D2 只找你核对一下参数',
      '@所有人 G3 还在群外时的群聊'
    ])

    // 加进来之后的 G4 正常收到
    await callTool(insider.client, 'chat_send', { channel: wsCh, text: 'G4 入群后的新发言' })
    expect((await callTool(outsider.client, 'chat_read', { channel: wsCh })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      'G4 入群后的新发言'
    ])
  })

  it('移出再加回保留离群前未读 A、严挡离群期无权消息 B、照收回归后 C；从未进群的新身份只收 C；已撤权严拒（#946）', async () => {
    const stay = await makeAgent('Stay')
    const returning = await makeAgent('Returning')
    const neverIn = await makeAgent('NeverIn')

    // 初始：Stay 与 Returning 在群，NeverIn 不在群
    bridge.setChatParticipants(wsCh, [stay.agent.id, returning.agent.id])
    await callTool(returning.client, 'whoami')
    await callTool(neverIn.client, 'whoami')

    // 1) Returning 在群时产生未读 A（不读）
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '消息A：离群前有权看的未读' })
    expect(
      ((await callTool(returning.client, 'chat_channels')).data as { id: string; unread: number }[]).find((c) => c.id === wsCh)?.unread
    ).toBe(1)

    // 2) 把 Returning 移出群（无权期），群内发 B（含 @所有人）
    bridge.setChatParticipants(wsCh, [stay.agent.id])
    await callTool(returning.client, 'whoami')
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '@所有人 消息B：移出期间的无权讨论' })

    // 移出期间 Returning 读不到任何群消息，也不会被 B 通知
    expect((await callTool(returning.client, 'whoami')).rawNotices).toBe('')
    expect((await callTool(returning.client, 'chat_read', { channel: wsCh })).data.messages).toEqual([])

    // 3) 新建全新身份 BornLate，并把 Returning、NeverIn、BornLate 一起放进群；随后群内发 C
    const bornLate = await makeAgent('BornLate')
    bridge.setChatParticipants(wsCh, [stay.agent.id, returning.agent.id, neverIn.agent.id, bornLate.agent.id])
    await callTool(returning.client, 'whoami')
    await callTool(neverIn.client, 'whoami')

    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '消息C：加回来之后的新讨论' })

    // Returning：默认收信/未读只推 A、C，绝不把 B 塞进推送；因 Returning 始终有该项目基础权限，回群后显式 after:0 可回看公开 B
    const retCh = ((await callTool(returning.client, 'chat_channels')).data as { id: string; unread: number; mentions: number }[]).find(
      (c) => c.id === wsCh
    )!
    expect(retCh).toMatchObject({ unread: 2, mentions: 0 })
    const retRead = await callTool(returning.client, 'chat_read', { channel: wsCh })
    expect(retRead.data.messages.map((m: { text: string }) => m.text)).toEqual([
      '消息A：离群前有权看的未读',
      '消息C：加回来之后的新讨论'
    ])
    const retAll = await callTool(returning.client, 'chat_read', { channel: wsCh, after: 0, mark_read: false })
    expect(retAll.data.messages.map((m: { text: string }) => m.text)).toEqual([
      '消息A：离群前有权看的未读',
      '@所有人 消息B：移出期间的无权讨论',
      '消息C：加回来之后的新讨论'
    ])

    // NeverIn 与 BornLate：从未在 A、B 期间进群，只收 C
    expect((await callTool(neverIn.client, 'chat_read', { channel: wsCh })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      '消息C：加回来之后的新讨论'
    ])
    expect((await callTool(bornLate.client, 'chat_read', { channel: wsCh })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      '消息C：加回来之后的新讨论'
    ])

    // 4) 权限实时撤回（machineAccess 开关不断连实时撤权 + setWorkspaceMembers 撤权）：等待中撤权不漏新帖，显式读写报 CHANNEL_FORBIDDEN
    const machineCh = bridge.getState().chat.channels.find((c) => c.name === '整台电脑')!.id
    await bridge.updateAgent(stay.agent.id, { machineAccess: true })
    await bridge.updateAgent(returning.agent.id, { machineAccess: true })
    await callTool(returning.client, 'whoami')
    const revokedWait = callTool(returning.client, 'chat_wait', { timeout_ms: 250 })
    await new Promise((r) => setTimeout(r, 60))
    await bridge.updateAgent(returning.agent.id, { machineAccess: false })
    await callTool(stay.client, 'chat_send', { channel: machineCh, text: '撤权后的机密消息' })
    const waitAfterRevoke = await revokedWait
    expect(waitAfterRevoke.data.messages.filter((m: { channel: string }) => m.channel === machineCh)).toEqual([])
    const forbidden = await callTool(returning.client, 'chat_read', { channel: machineCh })
    expect(forbidden.isError).toBe(true)
    expect(JSON.stringify(forbidden.data)).toContain('CHANNEL_FORBIDDEN')

    await bridge.setWorkspaceMembers(wsId, [stay.agent.id])
    const retReconn = await connectClient(returning.agent)
    const wsForbidden = await callTool(retReconn.client, 'chat_read', { channel: wsCh })
    expect(wsForbidden.isError).toBe(true)
    expect(JSON.stringify(wsForbidden.data)).toContain('CHANNEL_FORBIDDEN')
  })

  it('核心时序：挂起无 channel 的 chat_wait → 建新群带首帖直接送达（woken_by=message）→ ack 前来第二帖与新群 → ack 首帖绝不吞第二帖；指定 channel 不扩圈', async () => {
    const duty = await makeAgent('DutyAgent')
    const dutySub = await connectClient(duty.agent, 'sub1')
    const generalOnly = await connectClient(duty.agent, 'generalonly')
    const other = await makeAgent('OtherAgent')

    // 三个等待同时挂起：主连接（不带 channel）、副连接 sub1（不带 channel）、副连接 generalonly（显式只等 general）
    const mainWait = callTool(duty.client, 'chat_wait', { timeout_ms: 10_000, confirm: true })
    const subWait = callTool(dutySub.client, 'chat_wait', { timeout_ms: 10_000, confirm: true })
    const fixedWait = callTool(generalOnly.client, 'chat_wait', { channel: 'general', timeout_ms: 250, confirm: true })
    await new Promise((r) => setTimeout(r, 80))

    // 用户新建子群并投出首帖（只选 DutyAgent）
    const created = bridge.createChatThread(wsId, {
      title: '紧急排障',
      participants: [duty.agent.id],
      firstMessage: '首帖：请在这个新群回复'
    })

    // 1) 主连接和副连接都直接拿到首帖，woken_by === 'message'；显式指定 general 的等待不扩圈，照常超时
    const [wMain, wSub, wFixed] = await Promise.all([mainWait, subWait, fixedWait])
    expect(wMain.data.woken_by).toBe('message')
    expect(wMain.data.messages).toHaveLength(1)
    expect(wMain.data.messages[0]).toMatchObject({
      channel: created.id,
      seq: 1,
      text: '首帖：请在这个新群回复'
    })
    expect(wMain.data.next_ack).toMatchObject({ [created.id]: 1 })

    expect(wSub.data.woken_by).toBe('message')
    expect(wSub.data.messages).toHaveLength(1)
    expect(wSub.data.messages[0]).toMatchObject({
      channel: created.id,
      seq: 1,
      text: '首帖：请在这个新群回复'
    })
    expect(wSub.data.next_ack).toEqual({ [created.id]: 1 })

    expect(wFixed.data.timed_out).toBe(true)
    expect(wFixed.data.messages).toEqual([])

    // 未入选的 OtherAgent 零通知、零未读、不参与、读不到首帖
    const otherCh = ((await callTool(other.client, 'chat_channels')).data as { id: string; unread: number; mentions: number; you_participate?: boolean }[]).find((c) => c.id === created.id)
    expect(otherCh).toMatchObject({ unread: 0, mentions: 0, you_participate: false })
    expect((await callTool(other.client, 'whoami')).notices).toEqual([])
    expect((await callTool(other.client, 'chat_read', { channel: created.id })).data.messages).toEqual([])

    // 2) 在主连接 ack 首帖之前：新群又来了第二帖（seq=2），且又另开了一个新群 sideGroup（seq=1）
    bridge.sendChat({ channel: created.id, text: '第二帖：确认首帖前追发的重要补充' })
    const sideGroup = bridge.createChatThread(wsId, {
      title: '旁路新群',
      participants: [duty.agent.id],
      firstMessage: '旁路首帖：还没投递过'
    })

    // 副连接先传伪造越界 ack（seq=99、未交付 sideGroup、主连接专属 _notices）：未知回执号一律不推进，随后传真实 wSub.next_ack 才只确认 seq=1
    const subForged = await callTool(dutySub.client, 'chat_read', {
      channel: created.id,
      confirm: true,
      ack: { [created.id]: 99, [sideGroup.id]: 1, _notices: 999 }
    })
    expect(subForged.data.messages.map((m: { seq: number }) => m.seq)).toEqual([1, 2])
    await callTool(dutySub.client, 'chat_read', {
      channel: created.id,
      confirm: true,
      ack: wSub.data.next_ack
    })

    // 主连接原样传回首帖的 wMain.data.next_ack（同时故意夹带未交付的 sideGroup: 99，验证只认真实交付批次、绝不吞掉追发的第二帖或旁路新群）
    const afterAck = await callTool(duty.client, 'chat_wait', {
      timeout_ms: 1000,
      confirm: true,
      ack: { ...wMain.data.next_ack, [sideGroup.id]: 99 }
    })

    // 3) 断言：首帖已确认不再重复出现，但第二帖（seq=2）和旁路新群首帖（seq=1）一个都没被吞！
    expect(afterAck.data.woken_by).toBe('message')
    const remainingTexts = afterAck.data.messages.map((m: { channel: string; seq: number; text: string }) => `${m.channel}#${m.seq}:${m.text}`)
    expect(remainingTexts).toContain(`${created.id}#2:第二帖：确认首帖前追发的重要补充`)
    expect(remainingTexts).toContain(`${sideGroup.id}#1:旁路首帖：还没投递过`)
    expect(remainingTexts.some((s: string) => s.includes('首帖：请在这个新群回复'))).toBe(false)

    // 主连接此时确认第二帖和旁路首帖；副连接 sub1 此前只被允许确认到 seq=1，第二帖在 sub1 里仍然保留未读！
    await callTool(duty.client, 'chat_read', { channel: created.id, confirm: true, ack: afterAck.data.next_ack })
    expect((await callTool(duty.client, 'chat_read', { channel: created.id, confirm: true })).data.messages).toEqual([])

    const subRemaining = await callTool(dutySub.client, 'chat_read', { channel: created.id, confirm: true })
    expect(subRemaining.data.messages.map((m: { text: string }) => m.text)).toEqual(['第二帖：确认首帖前追发的重要补充'])
  })

  it('副连接（?reader=）首次不早于 max(入场起点, 主连接已确认位置)，初始化后与主连接彻底独立', async () => {
    const alice = await makeAgent('Alice')
    await callTool(alice.client, 'chat_send', { channel: 'general', text: '旧消息 1' })
    await callTool(alice.client, 'chat_send', { channel: 'general', text: '旧消息 2' })

    // Bob 在 seq=2 之后才创建（主连接 cursors.json 尚未写过记录，但入场起点为 2）
    const bob = await makeAgent('Bob')
    const subEarly = await connectClient(bob.agent, 'early')

    // subEarly 首次读取：起点为 max(入场起点 2, 主连接 0) = 2，绝不读到旧消息 1、2
    expect((await callTool(subEarly.client, 'chat_read', { channel: 'general' })).data.messages).toEqual([])

    // 发 3、4；主连接读并确认到 3，随后新开的 subLate 首次接入应从 3 起步（只读到 4）
    await callTool(alice.client, 'chat_send', { channel: 'general', text: '新消息 3' })
    await callTool(alice.client, 'chat_send', { channel: 'general', text: '新消息 4' })

    const mainStep1 = await callTool(bob.client, 'chat_read', { channel: 'general', limit: 1, confirm: true })
    expect(mainStep1.data.messages.map((m: { text: string }) => m.text)).toEqual(['新消息 3'])
    await callTool(bob.client, 'chat_read', { channel: 'general', limit: 1, confirm: true, ack: mainStep1.data.next_ack })

    const subLate = await connectClient(bob.agent, 'late')
    expect((await callTool(subLate.client, 'chat_read', { channel: 'general', confirm: true })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      '新消息 4'
    ])

    // 主连接把 4 也读完确认；已经初始化过的 subEarly 不会因为主连接推进而跳过 3、4
    const mainStep2 = await callTool(bob.client, 'chat_read', { channel: 'general', confirm: true })
    await callTool(bob.client, 'chat_read', { channel: 'general', confirm: true, ack: mainStep2.data.next_ack })
    expect((await callTool(bob.client, 'chat_read', { channel: 'general' })).data.messages).toEqual([])

    expect((await callTool(subEarly.client, 'chat_read', { channel: 'general' })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      '新消息 3',
      '新消息 4'
    ])
  })

  it('建群首帖注入写盘失败：新群、名单、入场记录、jsonl 文件、旧群归档与通知全部原子回滚零外露', async () => {
    const a = await makeAgent('AtomAgent')
    const oldSub = bridge.createChatThread(wsId, {
      title: '原工作群',
      participants: [a.agent.id],
      firstMessage: '原群首帖'
    })
    // 把原群建群通知和首帖先清干净
    await callTool(a.client, 'chat_read', { channel: oldSub.id })

    const channelsBefore = bridge.getState().chat.channels.map((c) => c.id)
    const entriesPath = path.join(dataDir, 'chat', 'entries.json')
    const teamsPath = path.join(dataDir, 'chat', 'teams.json')
    const threadsPath = path.join(dataDir, 'chat', 'threads.json')
    const entriesBefore = JSON.parse(fs.readFileSync(entriesPath, 'utf8'))
    const teamsBefore = JSON.parse(fs.readFileSync(teamsPath, 'utf8'))
    const threadsBefore = JSON.parse(fs.readFileSync(threadsPath, 'utf8'))
    const filesBefore = fs.readdirSync(path.join(dataDir, 'chat')).sort()

    // 挂起等待，确认失败建群不会误唤醒或残留脏通知
    const waiter = callTool(a.client, 'chat_wait', { timeout_ms: 220, confirm: true })
    await new Promise((r) => setTimeout(r, 60))

    // 注入首帖写盘失败（appendFileSync 抛错）
    const appendSpy = vi.spyOn(fs, 'appendFileSync').mockImplementationOnce(() => {
      throw new Error('ENOSPC: simulated disk full on firstMessage')
    })

    expect(() =>
      bridge.createChatThread(wsId, {
        title: '注定失败的新群',
        participants: [a.agent.id],
        firstMessage: '这条首帖写盘会炸',
        archiveChannel: oldSub.id
      })
    ).toThrow(/ENOSPC/)
    expect(appendSpy).toHaveBeenCalledTimes(1)

    // 1) 等待者未被唤醒，零通知外露
    const waitRes = await waiter
    expect(waitRes.data.timed_out).toBe(true)
    expect(waitRes.data.messages).toEqual([])
    expect(waitRes.rawNotices).toBe('')
    expect((await callTool(a.client, 'whoami')).rawNotices).toBe('')

    // 2) 状态、磁盘文件、threads.json、teams.json、entries.json、原群归档状态全部回滚如初
    expect(bridge.getState().chat.channels.map((c) => c.id)).toEqual(channelsBefore)
    expect(bridge.getState().chat.channels.find((c) => c.id === oldSub.id)?.archived).toBeFalsy()
    expect(JSON.parse(fs.readFileSync(entriesPath, 'utf8'))).toEqual(entriesBefore)
    expect(JSON.parse(fs.readFileSync(teamsPath, 'utf8'))).toEqual(teamsBefore)
    expect(JSON.parse(fs.readFileSync(threadsPath, 'utf8'))).toEqual(threadsBefore)
    expect(fs.readdirSync(path.join(dataDir, 'chat')).sort()).toEqual(filesBefore)
  })

  it('一审边界 ①：离群期间读取并确认合法用户单点消息 D，绝不吞掉离群前未读 A，重加后 A 保留、D 不重放、无权 B 不出现', async () => {
    const stay = await makeAgent('StaySolo')
    const member = await makeAgent('MemberSolo')

    bridge.setChatParticipants(wsCh, [stay.agent.id, member.agent.id])
    await callTool(member.client, 'whoami')

    // 1) 在群时产生普通未读帖 A（seq=1），MemberSolo 不读即被移出
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '消息A：离群前未读普通帖' })
    bridge.setChatParticipants(wsCh, [stay.agent.id])
    await callTool(member.client, 'whoami')

    // 2) 离群无权期：群内产生无权消息 B（seq=2），随后用户合法单点 @MemberSolo 发 D（seq=3）
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '@所有人 消息B：离群期无权讨论' })
    bridge.sendChat({ channel: wsCh, text: '@MemberSolo 消息D：离群期给你的合法单点交代' })

    // 3) 离群期间用 confirm+ack 读取并确认单点 D：只收到 D，确认后 D 不重放、离群期未读归 0
    const soloRead1 = await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true })
    expect(soloRead1.data.messages.map((m: { text: string }) => m.text)).toEqual(['@MemberSolo 消息D：离群期给你的合法单点交代'])
    expect(soloRead1.data.next_ack).toEqual({ [wsCh]: 3 })

    const soloAcked = await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true, ack: soloRead1.data.next_ack })
    expect(soloAcked.data.messages).toEqual([])
    expect(soloAcked.data.unread_left).toBe(0)

    // 此时新连上的副连接也继承“D 已确认、A 仍在旧区间待回群后读”的状态
    const subAfterSolo = await connectClient(member.agent, 'aftersolo')
    expect((await callTool(subAfterSolo.client, 'chat_read', { channel: wsCh, confirm: true })).data.messages).toEqual([])

    // 4) 把 MemberSolo 加回群，并再发 C（seq=4）：必须同时满足 A 保留、D 不重放、无权 B 不出现、C 正常收到
    bridge.setChatParticipants(wsCh, [stay.agent.id, member.agent.id])
    await callTool(member.client, 'whoami')
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '消息C：重加后的新群帖' })

    const chStat = ((await callTool(member.client, 'chat_channels')).data as { id: string; unread: number }[]).find((c) => c.id === wsCh)!
    expect(chStat.unread).toBe(2)

    const rejoinedRead = await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true })
    expect(rejoinedRead.data.messages.map((m: { text: string }) => m.text)).toEqual([
      '消息A：离群前未读普通帖',
      '消息C：重加后的新群帖'
    ])
    const subRejoined = await callTool(subAfterSolo.client, 'chat_read', { channel: wsCh, confirm: true })
    expect(subRejoined.data.messages.map((m: { text: string }) => m.text)).toEqual([
      '消息A：离群前未读普通帖',
      '消息C：重加后的新群帖'
    ])

    // 确认后默认未读全部清空（B 从未推送）；回群后因一直持有项目基础权限，显式 after:0 可回看公开群史 A、B、D、C
    await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true, ack: rejoinedRead.data.next_ack })
    expect((await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true })).data.messages).toEqual([])
    expect((await callTool(member.client, 'chat_read', { channel: wsCh, after: 0, mark_read: false })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      '消息A：离群前未读普通帖',
      '@所有人 消息B：离群期无权讨论',
      '@MemberSolo 消息D：离群期给你的合法单点交代',
      '消息C：重加后的新群帖'
    ])
  })

  it('一审边界 ②：entries/teams 元数据写盘失败严格回滚不发布且重开一致；entries.json 局部或整体损坏重载按闭锁处理绝不放开', async () => {
    const a = await makeAgent('MetaInsider')
    const b = await makeAgent('MetaOutsider')
    await callTool(a.client, 'whoami')
    await callTool(b.client, 'whoami')

    const channelsBefore = bridge.getState().chat.channels.map((c) => c.id)
    let stateEmits = 0
    const countEmit = (): void => {
      stateEmits++
    }
    bridge.on('state', countEmit)

    // 1) 注入 entries.json 原子改名失败：建群已在 threads.json / teams.json 落盘后写 entries.json 抛错 -> 必须整体回滚，零状态广播、零通知
    const origRename = fs.renameSync.bind(fs)
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(newP).endsWith('entries.json')) {
        throw new Error('EIO: simulated entries.json write failure')
      }
      return origRename(oldP, newP)
    })

    expect(() =>
      bridge.createChatThread(wsId, {
        title: '元数据半途失败群',
        participants: [a.agent.id],
        firstMessage: '不该留下的首帖'
      })
    ).toThrow(/entries\.json|EIO/)

    // 改参与名单遇到 entries.json 失败同样整体回滚，teams.json 内存和磁盘都不留半套状态
    expect(() => bridge.setChatParticipants(wsCh, [a.agent.id])).toThrow(/entries\.json|EIO/)

    // 注入 teams.json 写失败同样整体回滚
    renameSpy.mockImplementation((oldP, newP) => {
      if (String(newP).endsWith('teams.json')) {
        throw new Error('EIO: simulated teams.json write failure')
      }
      return origRename(oldP, newP)
    })
    expect(() => bridge.setChatParticipants(wsCh, [a.agent.id])).toThrow(/teams\.json|EIO/)

    renameSpy.mockRestore()
    bridge.off('state', countEmit)

    expect(stateEmits).toBe(0)
    expect(bridge.getState().chat.channels.map((c) => c.id)).toEqual(channelsBefore)
    expect(bridge.getState().chat.channels.find((c) => c.id === wsCh)?.partIds).toBeUndefined()
    expect((await callTool(a.client, 'whoami')).rawNotices).toBe('')
    expect((await callTool(b.client, 'whoami')).rawNotices).toBe('')

    // 重新打开存储验证磁盘上也毫无半成品残留
    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()

    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl
    expect(bridge.getState().chat.channels.map((c) => c.id)).toEqual(channelsBefore)
    expect(bridge.getState().chat.channels.find((c) => c.id === wsCh)?.partIds).toBeUndefined()

    // 2) 先正常把 MetaOutsider 挡在群外并发一条敏感群消息，随后人为损坏 entries.json（先验单条/单成员坏结构，再验整文件坏 JSON）
    const a2 = await connectClient(a.agent)
    bridge.setChatParticipants(wsCh, [a.agent.id])
    await callTool(a2.client, 'chat_send', { channel: wsCh, text: '绝不能因坏记录泄露的群内消息' })
    bridge.setChatParticipants(wsCh, null) // 切回全员参与，此时全靠 entries.json 挡住那条无权期消息

    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()

    // 2a) 局部字段损坏（spans 被改成非法值）：重载不能跳过当老身份放开
    const entriesPath = path.join(dataDir, 'chat', 'entries.json')
    const rawEntries = JSON.parse(fs.readFileSync(entriesPath, 'utf8'))
    rawEntries[b.agent.id][wsCh] = { since: 'bad', spans: 'corrupted' }
    fs.writeFileSync(entriesPath, JSON.stringify(rawEntries), 'utf8')

    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl
    const bPartial = await connectClient(b.agent)
    expect((await callTool(bPartial.client, 'chat_read', { channel: wsCh })).data.messages).toEqual([])
    expect((await callTool(bPartial.client, 'chat_read', { channel: wsCh, after: 0 })).data.messages).toEqual([])

    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()

    // 2b) 整文件语法损坏（JsonStore 备份为 entries.json.corrupt-*）：重载后全体非用户身份闭锁，绝不回退成未跟踪老身份全开
    fs.writeFileSync(entriesPath, '{ broken json !!!', 'utf8')
    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl
    const bWholeCorrupt = await connectClient(b.agent)
    expect(
      ((await callTool(bWholeCorrupt.client, 'chat_channels')).data as { id: string; unread: number }[]).find((c) => c.id === wsCh)?.unread
    ).toBe(0)
    expect((await callTool(bWholeCorrupt.client, 'chat_read', { channel: wsCh })).data.messages).toEqual([])
    expect((await callTool(bWholeCorrupt.client, 'chat_read', { channel: wsCh, after: 0 })).data.messages).toEqual([])
  })

  it('一审边界 ③：固定频道 chat_wait 与排队通知在交付瞬间共验当前权限与受众；撤权后不漏群内容或摘要，合法单点照送，显式等待绝不扩圈', async () => {
    const stay = await makeAgent('StayGate')
    const target = await makeAgent('TargetGate')

    bridge.setChatParticipants(wsCh, [stay.agent.id, target.agent.id])
    await callTool(target.client, 'whoami')

    // Part A：排队通知出队瞬间复核 —— 撤权前已排入队列的 @所有人 与用户群发言，在撤权后调 whoami 时不得放出；合法用户单点照常送达
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '@所有人 撤权前已进通知队列的群公告' })
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '撤权前已触发未读摘要的普通群消息' })
    bridge.sendChat({ channel: wsCh, text: '撤权前用户在群里的全员发言' })

    // 在 TargetGate 取走通知之前把它移出参与名单，再由用户合法单点 @TargetGate 发一句
    bridge.setChatParticipants(wsCh, [stay.agent.id])
    bridge.sendChat({ channel: wsCh, text: '@TargetGate 撤权后合法给你的单点指示' })

    const whoAfterRevoke = await callTool(target.client, 'whoami')
    expect(whoAfterRevoke.rawNotices).not.toContain('撤权前已进通知队列的群公告')
    expect(whoAfterRevoke.rawNotices).not.toContain('撤权前用户在群里的全员发言')
    expect(whoAfterRevoke.rawNotices).not.toContain('条未读')
    expect(whoAfterRevoke.rawNotices).toContain('撤权后合法给你的单点指示')
    // 把合法单点读掉确认
    await callTool(target.client, 'chat_read', { channel: wsCh })

    // Part B-1：显式指定单频道 chat_wait({ channel: machineCh }) 起等时有权、且频道里先有一条未读，等待中撤掉频道权限并被任务通知唤醒 -> 交付瞬间复核当前无权，绝不返回旧未读，也绝不扩圈到新群
    const machineCh = bridge.getState().chat.channels.find((c) => c.name === '整台电脑')!.id
    await bridge.updateAgent(stay.agent.id, { machineAccess: true })
    await bridge.updateAgent(target.agent.id, { machineAccess: true })
    await callTool(target.client, 'whoami')

    const fixedMachineWait = callTool(target.client, 'chat_wait', { channel: machineCh, timeout_ms: 5000, confirm: true })
    await new Promise((r) => setTimeout(r, 80))

    // 先撤掉整台电脑权限，再在整台电脑发消息 + 新建另一个 TargetGate 参与的子群发首帖 + 派任务唤醒主连接等待
    await bridge.updateAgent(target.agent.id, { machineAccess: false })
    await callTool(stay.client, 'chat_send', { channel: machineCh, text: '撤掉整台电脑后发的消息' })
    bridge.createChatThread(wsId, {
      title: '显式等待不该扩圈的新群',
      participants: [target.agent.id],
      firstMessage: '别的群首帖不能混进显式单频道等待'
    })
    const woken = await fixedMachineWait
    expect(woken.data.woken_by).toBe('notice')
    expect(woken.data.messages).toEqual([])

    // Part B-2：显式指定单频道 chat_wait({ channel: wsCh })：
    // - 副连接（不被系统通知打断）在名单内起等 → 中途移出名单 → 群内 @所有人 与大厅点名均不唤醒、不扩圈 → 用户在该频道合法单点 @TargetGate 正常唤醒投递；
    // - 主连接在被移出名单的 [干活方式] 通知叫醒瞬间，即便频道里躺着移出前未读群帖，交付瞬间复核已不在群内也绝不把群帖带出！
    bridge.setChatParticipants(wsCh, [stay.agent.id, target.agent.id])
    await callTool(target.client, 'chat_read') // 清干净通知与积压
    const targetSub = await connectClient(target.agent, 'subgate')

    const mainWsWait = callTool(target.client, 'chat_wait', { channel: wsCh, timeout_ms: 5000, confirm: true })
    const subWsWait = callTool(targetSub.client, 'chat_wait', { channel: wsCh, timeout_ms: 5000, confirm: true })
    await new Promise((r) => setTimeout(r, 80))

    bridge.setChatParticipants(wsCh, [stay.agent.id])
    const mainNoticeWoken = await mainWsWait
    expect(mainNoticeWoken.data.woken_by).toBe('notice')
    expect(mainNoticeWoken.data.messages).toEqual([])

    await callTool(stay.client, 'chat_send', { channel: wsCh, text: '@所有人 移出名单后的群内点名' })
    await callTool(stay.client, 'chat_send', { channel: 'general', text: '@TargetGate 大厅点名也不该唤醒只等 wsCh 的连接' })
    await new Promise((r) => setTimeout(r, 120))

    bridge.sendChat({ channel: wsCh, text: '@TargetGate 在所等频道里的合法用户单点消息' })
    const wsWoken = await subWsWait
    expect(wsWoken.data.woken_by).toBe('message')
    expect(wsWoken.data.messages.map((m: { channel: string; text: string }) => `${m.channel}:${m.text}`)).toEqual([
      `${wsCh}:@TargetGate 在所等频道里的合法用户单点消息`
    ])
  })

  it('二审边界 ①：离群期间交付单点 D（未立即 ack），先加回群再提交上次 D 的 ack：按当时实际交付范围确认，A 仍保留且 D 不重放', async () => {
    const stay = await makeAgent('StayLateAck')
    const member = await makeAgent('MemberLateAck')

    bridge.setChatParticipants(wsCh, [stay.agent.id, member.agent.id])
    await callTool(member.client, 'whoami')

    // 1) 在群时产生未读普通帖 A（seq=1），MemberLateAck 不读即被移出
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: 'A：离群前未读普通帖' })
    bridge.setChatParticipants(wsCh, [stay.agent.id])
    await callTool(member.client, 'whoami')

    // 2) 离群无权期：无权消息 B（seq=2）+ 用户合法单点 D（seq=3）
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: 'B：离群无权讨论' })
    bridge.sendChat({ channel: wsCh, text: '@MemberLateAck D：离群期单点消息' })

    // 3) 离群期间 confirm=true 读走 D，拿到 next_ack={ [wsCh]: 3 }，但【先不传回 ack】
    const deliveredOutside = await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true })
    expect(deliveredOutside.data.messages.map((m: { text: string }) => m.text)).toEqual(['@MemberLateAck D：离群期单点消息'])
    expect(deliveredOutside.data.next_ack).toEqual({ [wsCh]: 3 })

    // 4) 先把 MemberLateAck 加回群并产生 C（seq=4），【随后才把离群时那份 D 的 next_ack 带回来确认】！
    bridge.setChatParticipants(wsCh, [stay.agent.id, member.agent.id])
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: 'C：重加回群后的新消息' })

    const readWithLateAck = await callTool(member.client, 'chat_read', {
      channel: wsCh,
      confirm: true,
      ack: deliveredOutside.data.next_ack
    })
    // 关键断言：不能因确认时人已在群就把 [1..3] 当连续已读吞掉 A！必须返回 A 与 C，且已确认的 D 不重放、无权 B 不出现
    expect(readWithLateAck.data.messages.map((m: { text: string }) => m.text)).toEqual([
      'A：离群前未读普通帖',
      'C：重加回群后的新消息'
    ])
    expect(readWithLateAck.data.next_ack[wsCh]).toBe(4)

    // 再确认 A+C 这批后，未读彻底清零，D 与 A 都不再重放
    const afterFinalAck = await callTool(member.client, 'chat_read', {
      channel: wsCh,
      confirm: true,
      ack: readWithLateAck.data.next_ack
    })
    expect(afterFinalAck.data.messages).toEqual([])
    expect(afterFinalAck.data.unread_left).toBe(0)
  })

  it('二审边界 ②：成员级损坏记录在无关身份写入 entries.json 及重开存储后继续保持闭锁，同时不伤从未写入 entries.json 的正常老身份', async () => {
    const insider = await makeAgent('CorruptKeepInsider')
    const badMember = await makeAgent('CorruptKeepBad')
    const legacyMember = await makeAgent('CorruptKeepLegacy')
    await callTool(insider.client, 'whoami')

    // 先在 general 和 wsCh 留下消息；随后构造 entries.json：
    // - legacyMember 从未出现在 entries.json（模拟升级前的正常老身份）
    // - badMember 在 entries.json 里的值损坏成非对象（成员级损坏）
    await callTool(insider.client, 'chat_send', { channel: 'general', text: '大厅历史消息' })
    bridge.setChatParticipants(wsCh, [insider.agent.id])
    await callTool(insider.client, 'chat_send', { channel: wsCh, text: '项目群敏感消息' })
    bridge.setChatParticipants(wsCh, null)

    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()

    const entriesPath = path.join(dataDir, 'chat', 'entries.json')
    const editedEntries = JSON.parse(fs.readFileSync(entriesPath, 'utf8'))
    delete editedEntries[legacyMember.agent.id] // 从未跟踪的正常老身份
    editedEntries[badMember.agent.id] = 'corrupted-member-value' // 成员级损坏
    fs.writeFileSync(entriesPath, JSON.stringify(editedEntries), 'utf8')

    // 第一次重开存储：badMember 闭锁，legacyMember 作为无记录老身份照常可读；随后触发无关身份写入 entries.json！
    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl

    const badConn1 = await connectClient(badMember.agent)
    const legacyConn1 = await connectClient(legacyMember.agent)
    expect((await callTool(badConn1.client, 'chat_read', { channel: 'general' })).data.messages).toEqual([])
    expect((await callTool(badConn1.client, 'chat_read', { channel: wsCh })).data.messages).toEqual([])
    expect((await callTool(legacyConn1.client, 'chat_read', { channel: 'general', after: 0 })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      '大厅历史消息'
    ])

    // 关键动作：新建无关身份触发 saveEntries 写盘，不能把 badMember 从 entries.json 抹掉变回“无记录老身份”！
    await makeAgent('UnrelatedWriter')
    expect((await callTool(badConn1.client, 'chat_read', { channel: 'general' })).data.messages).toEqual([])
    expect((await callTool(badConn1.client, 'chat_read', { channel: wsCh, after: 0 })).data.messages).toEqual([])

    // 第二次重开存储：验证磁盘上闭锁哨兵仍在，badMember 依然闭锁、legacyMember 依然正常！
    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()

    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl

    const badConn2 = await connectClient(badMember.agent)
    const legacyConn2 = await connectClient(legacyMember.agent)
    expect((await callTool(badConn2.client, 'chat_read', { channel: 'general' })).data.messages).toEqual([])
    expect((await callTool(badConn2.client, 'chat_read', { channel: 'general', after: 0 })).data.messages).toEqual([])
    expect((await callTool(badConn2.client, 'chat_read', { channel: wsCh })).data.messages).toEqual([])
    expect((await callTool(badConn2.client, 'chat_read', { channel: wsCh, after: 0 })).data.messages).toEqual([])
    expect((await callTool(legacyConn2.client, 'chat_read', { channel: 'general', after: 0 })).data.messages.map((m: { text: string }) => m.text)).toEqual([
      '大厅历史消息'
    ])
  })

  it('三审边界：同一末尾序号的两次投递（[D] 与 [A, D] 末尾均为 D）叠加原回执，仅保守确认共同已交付的 D 并重投 A；未知回执号不借相邻批次证据', async () => {
    const stay = await makeAgent('StayAmbig')
    const member = await makeAgent('MemberAmbig')

    bridge.setChatParticipants(wsCh, [stay.agent.id, member.agent.id])
    await callTool(member.client, 'whoami')

    // 1) 在群产生未读 A（seq=1）→ 移出群 → 无权 B（seq=2）→ 用户单点 D（seq=3），此时频道最新就是 3
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: 'A：在群时未读' })
    bridge.setChatParticipants(wsCh, [stay.agent.id])
    await callTool(member.client, 'whoami')
    await callTool(stay.client, 'chat_send', { channel: wsCh, text: 'B：无权消息' })
    bridge.sendChat({ channel: wsCh, text: '@MemberAmbig D：群外单点' })

    // 2) 第一次投递（群外）：仅交付 [D]，next_ack[wsCh] === 3
    const batch1 = await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true })
    expect(batch1.data.messages.map((m: { text: string }) => m.text)).toEqual(['@MemberAmbig D：群外单点'])
    expect(batch1.data.next_ack).toEqual({ [wsCh]: 3 })

    // 3) 加回群（不发新消息 C，频道末尾仍是 3），同一 reader 在未确认 batch1 前又触发第二次投递：交付 [A, D]，末尾同样是 3！
    bridge.setChatParticipants(wsCh, [stay.agent.id, member.agent.id])
    const batch2 = await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true })
    expect(batch2.data.messages.map((m: { text: string }) => m.text)).toEqual([
      'A：在群时未读',
      '@MemberAmbig D：群外单点'
    ])
    expect(batch2.data.next_ack[wsCh]).toBe(3)

    // 4) 先验证未知/未签发过的回执号（如 1 或 99）绝不从 3 那批借证据推进已读
    const bogusAck = await callTool(member.client, 'chat_read', { channel: wsCh, confirm: true, ack: { [wsCh]: 1 } })
    expect(bogusAck.data.messages.map((m: { text: string }) => m.text)).toEqual([
      'A：在群时未读',
      '@MemberAmbig D：群外单点'
    ])

    // 5) 迟到的原回执 { [wsCh]: 3 } 到达：因 3 同时对应过 [D] 与 [A, D]，只能保守确认共同交集 [D]，A 绝不被勾掉而是继续重投，且 D 不再重放
    const afterAmbigAck = await callTool(member.client, 'chat_read', {
      channel: wsCh,
      confirm: true,
      ack: batch1.data.next_ack
    })
    expect(afterAmbigAck.data.messages.map((m: { text: string }) => m.text)).toEqual(['A：在群时未读'])
    expect(afterAmbigAck.data.next_ack[wsCh]).toBe(1)

    // 6) 随后无歧义确认 A（next_ack=1），全部未读清空
    const settled = await callTool(member.client, 'chat_read', {
      channel: wsCh,
      confirm: true,
      ack: afterAmbigAck.data.next_ack
    })
    expect(settled.data.messages).toEqual([])
    expect(settled.data.unread_left).toBe(0)
  })

  it('合流兼容边界（#1018）：同一例分开验证「原本有频道权限时公开 B 不推但可主动查」与「无权项目/整台电脑、私群未受邀期、限原受众帖、旧私聊即使主动查也绝不返回」', async () => {
    const alice = await makeAgent('BoundAlice')
    const bob = await makeAgent('BoundBob')
    let carol = await makeAgent('BoundCarol')
    await callTool(alice.client, 'whoami')
    await callTool(bob.client, 'whoami')
    await callTool(carol.client, 'whoami')

    // 1) 在大厅发一条 Alice->Bob 旧私聊（Carol 不在私聊双方）
    await callTool(alice.client, 'chat_send', { channel: 'general', to: 'BoundBob', text: '密1：Alice给Bob的旧私聊' })

    // 2) 在 wsCh 先试「原本有项目权限、只临时没参与灵感激荡」：
    //    - 产生公开帖 B_public（Carol 回到讨论后：不推，但主动查可见）
    //    - 产生群外人受限空受众帖 S_outsider（Bob 在群外发给用户看的 audience=[]，Carol 主动查也不可见）
    bridge.setChatParticipants(wsCh, [alice.agent.id])
    await callTool(carol.client, 'whoami')
    await callTool(alice.client, 'chat_send', { channel: wsCh, text: '公开B：原本有项目权仅未参与灵感激荡时的普通公开帖' })
    await callTool(bob.client, 'chat_send', { channel: wsCh, text: '密2：群外人只给用户看的空受众帖' })

    // 3) 切到代理模式（主脑 Alice，子代理仅 Bob）：产生限原受众帖 S_proxy（audience=[Alice, Bob]），随后切回灵感激荡
    bridge.setChatLead(wsCh, alice.agent.id)
    bridge.setChatSubs(wsCh, [bob.agent.id])
    await callTool(alice.client, 'chat_send', { channel: wsCh, text: '@BoundBob 密3：代理模式仅给主脑和Bob的受限帖' })
    bridge.setChatLead(wsCh, undefined)

    // 4) 把项目 wsId 的工作区访问权本身收窄给 [Alice, Bob]（此时 Carol 彻底无权访问该项目！），产生 S_noWs，随后再重新给 Carol 开放项目并全选回讨论
    await bridge.setWorkspaceMembers(wsId, [alice.agent.id, bob.agent.id])
    await callTool(alice.client, 'chat_send', { channel: wsCh, text: '密4：Carol无该项目访问权期间的项目消息' })
    await bridge.setWorkspaceMembers(wsId, null)
    bridge.setChatParticipants(wsCh, null) // Carol 回到 wsCh 讨论，收到的通知是新文案
    carol = { agent: carol.agent, ...(await connectClient(carol.agent)) }
    const carolRejoinNotice = (await callTool(carol.client, 'whoami')).rawNotices
    expect(carolRejoinNotice).toContain('加入前的消息不会算未读；需要背景时可主动查你有权看的历史')

    // 5) 整台电脑频道：Carol 没开整台电脑时产生 S_noMachine，随后再给 Carol 打开整台电脑
    const machineCh = bridge.getState().chat.channels.find((c) => c.name === '整台电脑')!.id
    await bridge.updateAgent(alice.agent.id, { machineAccess: true })
    await callTool(alice.client, 'chat_send', { channel: machineCh, text: '密5：Carol未开整台电脑期间的消息' })
    await bridge.updateAgent(carol.agent.id, { machineAccess: true })
    await callTool(carol.client, 'whoami')

    // 6) 私群（挑人子群）：先只邀 Alice 建私群并发 S_privGroup，随后再把 Carol 加进该私群
    const privThread = bridge.createChatThread(wsId, {
      title: '受限私群',
      participants: [alice.agent.id],
      firstMessage: '密6：Carol受邀进私群前的私群消息'
    })
    bridge.setChatParticipants(privThread.id, [alice.agent.id, carol.agent.id])
    await callTool(carol.client, 'whoami')

    // === 断言 A：「B 不推」—— Carol 在 wsCh 的未读为 0，默认 chat_read 不推 B_public ===
    const carolWsInfo = ((await callTool(carol.client, 'chat_channels')).data as { id: string; unread: number }[]).find((c) => c.id === wsCh)!
    expect(carolWsInfo.unread).toBe(0)
    expect((await callTool(carol.client, 'chat_read', { channel: wsCh })).data.messages).toEqual([])

    // === 断言 B：「允许回看的公开 B 可主动查」—— after:0 / before / query 均能查到『公开B』，但绝不返回密2（空受众）、密3（限原受众）、密4（无项目权期）！ ===
    const wsAfter0 = (await callTool(carol.client, 'chat_read', { channel: wsCh, after: 0, mark_read: false })).data.messages.map(
      (m: { text: string }) => m.text
    )
    expect(wsAfter0).toEqual(['公开B：原本有项目权仅未参与灵感激荡时的普通公开帖'])

    const wsBefore = (await callTool(carol.client, 'chat_read', { channel: wsCh, before: 999 })).data.messages.map((m: { text: string }) => m.text)
    expect(wsBefore).toEqual(['公开B：原本有项目权仅未参与灵感激荡时的普通公开帖'])

    const wsSearchAllowed = (await callTool(carol.client, 'chat_read', { channel: wsCh, query: '公开B' })).data.messages.map((m: { text: string }) => m.text)
    expect(wsSearchAllowed).toEqual(['公开B：原本有项目权仅未参与灵感激荡时的普通公开帖'])
    expect((await callTool(carol.client, 'chat_read', { channel: wsCh, query: '密' })).data.messages).toEqual([])

    // === 断言 C：旧私聊（密1）、未开整台电脑期（密5）、私群受邀前（密6）即使现在在群主动 after:0 / query 也一概不返回！ ===
    expect((await callTool(carol.client, 'chat_read', { channel: 'general', after: 0, mark_read: false })).data.messages).toEqual([])
    expect((await callTool(carol.client, 'chat_read', { channel: machineCh, after: 0, mark_read: false })).data.messages).toEqual([])
    expect((await callTool(carol.client, 'chat_read', { channel: privThread.id, after: 0, mark_read: false })).data.messages).toEqual([])
  })
})
