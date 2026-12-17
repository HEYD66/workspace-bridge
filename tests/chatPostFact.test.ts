import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Bridge } from '../src/core/bridge'
import { ChatStore } from '../src/core/chat'
import type { Agent } from '../src/core/types'

describe('Step D 收窄版存储接点：仅围绕开启值守身份 × 当时实际报到目标的 publicPostFact（#1019 / #1028）', () => {
  let base = ''
  let wsRoot = ''
  let dataDir = ''
  let wsId = ''
  let wsCh = ''
  let baseUrl = ''
  let bridge: Bridge
  const connected: { client: Client; transport: StreamableHTTPClientTransport }[] = []

  async function connectClient(agent: Agent, reader?: string): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
    const suffix = reader ? `?reader=${encodeURIComponent(reader)}` : ''
    const url = new URL(`${baseUrl}/${agent.token}${suffix}`)
    const transport = new StreamableHTTPClientTransport(url)
    const client = new Client({ name: `pf-${agent.name}${reader ? `#${reader}` : ''}`, version: '1.0.0' })
    await client.connect(transport)
    const entry = { client, transport }
    connected.push(entry)
    return entry
  }

  async function makeNormalAgent(name: string): Promise<{ agent: Agent; client: Client; transport: StreamableHTTPClientTransport }> {
    const agent = bridge.createAgent(name)
    const c = await connectClient(agent)
    return { agent, ...c }
  }

  /** 在合入 C（createAgent extra 参数）前，通过模拟新建时即开启值守并调 initDutyPostFact 走与合并后完全一致的创建路径 */
  function setDutyFields(agentId: string, duty: boolean, dutyChannel?: string): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cfgStore = (bridge as any).config
    const raw = cfgStore.get()
    const target = raw.agents.find((x: Agent) => x.id === agentId) as (Agent & { duty?: boolean; dutyChannel?: string }) | undefined
    if (!target) throw new Error('agent not found')
    if (duty) target.duty = true
    else delete target.duty
    if (dutyChannel !== undefined) target.dutyChannel = dutyChannel
    else delete target.dutyChannel
  }

  async function makeDutyAgent(
    name: string,
    targetChannel = 'general'
  ): Promise<{ agent: Agent; client: Client; transport: StreamableHTTPClientTransport }> {
    const agent = bridge.createAgent(name)
    setDutyFields(agent.id, true, targetChannel)
    bridge.chat.initDutyPostFact(agent.id, targetChannel)
    const c = await connectClient(agent)
    return { agent, ...c }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
    const res = await client.callTool({ name, arguments: args })
    const texts = (res.content as { type: string; text?: string }[])
      .filter((x) => x.type === 'text' && typeof x.text === 'string')
      .map((x) => x.text!)
    const data = JSON.parse(texts[0] ?? '{}')
    if (res.isError) throw new Error(data.message ?? texts[0] ?? 'tool error')
    return data
  }

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-post-fact-v2-'))
    wsRoot = path.join(base, 'ws-main')
    dataDir = path.join(base, 'data')
    fs.mkdirSync(wsRoot, { recursive: true })
    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl
    wsId = bridge.getState().workspaces.find((w) => w.kind !== 'machine')!.id
    wsCh = `ws:${wsId}`
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true })
  })

  it('负断言（#1019）：普通身份创建及在无关群聊天零建档、不生成 post_facts.json；initDutyPostFact 只碰目标群绝不打开其它频道文件', async () => {
    const pfPath = path.join(dataDir, 'chat', 'post_facts.json')

    // 1) 创建两个普通（未开值守）身份并在 general 与项目群聊天：连 post_facts.json 文件都不会产生
    const normalA = await makeNormalAgent('NormalA')
    const normalB = await makeNormalAgent('NormalB')
    await callTool(normalA.client, 'chat_send', { channel: 'general', text: '普通身份在大厅聊天' })
    await callTool(normalB.client, 'chat_send', { channel: wsCh, text: '普通身份在项目群聊天' })

    expect(fs.existsSync(pfPath)).toBe(false)
    expect(bridge.chat.publicPostFact(normalA.agent.id, 'general')).toBe('unknown')
    expect(bridge.chat.publicPostFact(normalB.agent.id, wsCh)).toBe('unknown')

    // 2) 现在创建一个只盯 general 的值守身份 DutyLobby；随后普通身份继续在无关项目群 wsCh 与新建子群聊天 -> post_facts.json 里绝不出现普通身份或无关频道！
    const dutyLobby = await makeDutyAgent('DutyLobby', 'general')
    expect(fs.existsSync(pfPath)).toBe(true)

    const otherThread = bridge.createChatThread(wsId, {
      title: '无关工作子群',
      participants: [normalA.agent.id, normalB.agent.id],
      firstMessage: '无关子群首帖'
    })
    await callTool(normalA.client, 'chat_send', { channel: wsCh, text: '普通身份在无关项目群继续聊 1' })
    await callTool(normalB.client, 'chat_send', { channel: otherThread.id, text: '普通身份在无关子群继续聊 2' })
    // 甚至普通身份在大厅发言，也只会推进大厅水位，绝不会把普通身份写进 members！
    await callTool(normalA.client, 'chat_send', { channel: 'general', text: '普通身份在大厅插一句' })

    const pfAfter = JSON.parse(fs.readFileSync(pfPath, 'utf8'))
    expect(Object.keys(pfAfter.members)).toEqual([dutyLobby.agent.id])
    expect(Object.keys(pfAfter.channels)).toEqual(['general'])
    expect(pfAfter.channels[wsCh]).toBeUndefined()
    expect(pfAfter.channels[otherThread.id]).toBeUndefined()

    // 3) 独立 ChatStore 核验：initDutyPostFact('d1', 'general') 绝不打开/读取磁盘上已有的其它频道 jsonl 文件
    const rawChatDir = path.join(base, 'raw-chat')
    fs.mkdirSync(rawChatDir, { recursive: true })
    fs.writeFileSync(
      path.join(rawChatDir, 'ws_w_cold.jsonl'),
      JSON.stringify({ id: 'm_1', seq: 1, channel: 'ws:w_cold', ts: 1, from: { kind: 'user', id: 'user', name: '你' }, text: '冷频道', mentions: [] }) + '\n',
      'utf8'
    )
    const origRead = fs.readFileSync.bind(fs)
    const openedJsonl: string[] = []
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      if (String(p).endsWith('.jsonl')) openedJsonl.push(path.basename(String(p)))
      // @ts-expect-error passthrough overload
      return origRead(p, ...rest)
    })
    const standalone = new ChatStore({
      dir: rawChatDir,
      members: () => [{ id: 'd1', name: 'Duty1' }],
      dutyTargetOf: (id) => (id === 'd1' ? 'general' : undefined)
    })
    openedJsonl.length = 0
    standalone.initDutyPostFact('d1', 'general')
    expect(openedJsonl).toEqual([]) // ws_w_cold.jsonl 未被打开！
    expect(standalone.publicPostFact('d1', 'general')).toBe('none')
    expect(standalone.publicPostFact('d1', 'ws:w_cold')).toBe('unknown')
    readSpy.mockRestore()
    standalone.dispose()
  })

  it('值守目标三态：创建覆盖目标答 none、副连接公开发言变 posted、私聊/回执/事件/空受众不算；建后开启先答 unknown、在大厅实发后答 posted；旧预设不记录其它群的发言（#1028）', async () => {
    const helper = await makeNormalAgent('Helper')
    await callTool(helper.client, 'chat_send', { channel: 'general', text: '入场前大厅旧消息' })
    await callTool(helper.client, 'chat_send', { channel: wsCh, text: '入场前项目群旧消息' })

    // 1) 新建即开值守（目标 general）：general 可证 none，未覆盖的 wsCh 一律答 unknown
    const dutyNew = await makeDutyAgent('DutyNew', 'general')
    expect(bridge.chat.publicPostFact(dutyNew.agent.id, 'general')).toBe('none')
    expect(bridge.chat.publicPostFact(dutyNew.agent.id, wsCh)).toBe('unknown')

    // 私聊、回执、任务事件、群外空受众都不算公开发言
    await callTool(dutyNew.client, 'chat_send', { channel: 'general', to: 'user', text: '私聊不计报到' })
    await callTool(dutyNew.client, 'chat_send', { channel: 'general', receipt: true, text: '@Helper 收到' })
    bridge.chat.postEvent('general', { kind: 'agent', id: dutyNew.agent.id, name: dutyNew.agent.name }, '自动事件不计报到')
    bridge.setChatParticipants('general', [helper.agent.id])
    await callTool(dutyNew.client, 'chat_send', { channel: 'general', text: '群外仅用户可见不计报到' })
    bridge.setChatParticipants('general', null)
    expect(bridge.chat.publicPostFact(dutyNew.agent.id, 'general')).toBe('none')

    // 副连接在大厅发公开消息 -> 变 posted，且因不再有待证 none 的人，general 水位自动回收
    const dutySub = await connectClient(dutyNew.agent, 'sub1')
    await callTool(dutySub.client, 'chat_send', { channel: 'general', text: '大家好，我是新值守 DutyNew' })
    expect(bridge.chat.publicPostFact(dutyNew.agent.id, 'general')).toBe('posted')

    // 2) 在历史配置里留一个非大厅预设；普通项目群发言不建立值守记录，大厅正证据不丢。
    setDutyFields(dutyNew.agent.id, true, wsCh)
    expect(bridge.chat.publicPostFact(dutyNew.agent.id, wsCh)).toBe('unknown')
    await callTool(dutyNew.client, 'chat_send', { channel: wsCh, text: '普通的项目群回复' })
    expect(bridge.chat.publicPostFact(dutyNew.agent.id, wsCh)).toBe('unknown')

    // 3) 先按普通身份创建、后来才打开值守开关：开启时答 unknown，实际公开发言后答 posted
    const lateDuty = await makeNormalAgent('LateDuty')
    setDutyFields(lateDuty.agent.id, true, 'general')
    expect(bridge.chat.publicPostFact(lateDuty.agent.id, 'general')).toBe('unknown')
    await callTool(lateDuty.client, 'chat_send', { channel: 'general', text: '后开值守身份的公开消息' })
    expect(bridge.chat.publicPostFact(lateDuty.agent.id, 'general')).toBe('posted')

    // 4) 重启后验证 O(1) 零读取 .jsonl
    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()

    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl

    const origRead = fs.readFileSync.bind(fs)
    let jsonlReads = 0
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      if (String(p).endsWith('.jsonl')) jsonlReads++
      // @ts-expect-error passthrough overload
      return origRead(p, ...rest)
    })
    expect(bridge.chat.publicPostFact(dutyNew.agent.id, 'general')).toBe('posted')
    expect(bridge.chat.publicPostFact(dutyNew.agent.id, wsCh)).toBe('unknown')
    expect(bridge.chat.publicPostFact(lateDuty.agent.id, 'general')).toBe('posted')
    expect(jsonlReads).toBe(0)
    spy.mockRestore()
  })

  it('故障与回退缺口保守：post_facts 写失败、旧版回退产生未记消息、jsonl 待刷盘或文件损坏时一律不误答 none', async () => {
    const dutyA = await makeDutyAgent('DutyFailA', 'general')
    const dutyB = await makeDutyAgent('DutyFailB', 'general')
    expect(bridge.chat.publicPostFact(dutyA.agent.id, 'general')).toBe('none')
    expect(bridge.chat.publicPostFact(dutyB.agent.id, 'general')).toBe('none')

    // 1) jsonl 写入成功但 post_facts.json 原子改名失败：本进程内发言者答 posted、同目标待证者答 unknown；重启（等价崩溃/回退缺口）后两者皆答 unknown，绝不答 none
    const origRename = fs.renameSync.bind(fs)
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(newP).endsWith('post_facts.json')) {
        throw new Error('EIO: simulated post_facts.json failure')
      }
      return origRename(oldP, newP)
    })
    await callTool(dutyA.client, 'chat_send', { channel: 'general', text: '落进 jsonl 但事实表未落盘' })
    renameSpy.mockRestore()

    expect(bridge.chat.publicPostFact(dutyA.agent.id, 'general')).toBe('posted')
    expect(bridge.chat.publicPostFact(dutyB.agent.id, 'general')).toBe('unknown')

    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()

    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    baseUrl = bridge.getState().mcpUrl
    setDutyFields(dutyA.agent.id, true, 'general')
    setDutyFields(dutyB.agent.id, true, 'general')

    expect(bridge.chat.publicPostFact(dutyA.agent.id, 'general')).toBe('unknown')
    expect(bridge.chat.publicPostFact(dutyB.agent.id, 'general')).toBe('unknown')

    // 2) jsonl 追加失败（pending 未落盘）：答 unknown；下次刷盘成功后转 posted
    const dutyPend = await makeDutyAgent('DutyPend', 'general')
    expect(bridge.chat.publicPostFact(dutyPend.agent.id, 'general')).toBe('none')
    const appendSpy = vi.spyOn(fs, 'appendFileSync').mockImplementationOnce(() => {
      throw new Error('ENOSPC: jsonl append failed')
    })
    await callTool(dutyPend.client, 'chat_send', { channel: 'general', text: '卡在内存待刷盘的值守报到' })
    expect(appendSpy).toHaveBeenCalledTimes(1)
    expect(bridge.chat.publicPostFact(dutyPend.agent.id, 'general')).toBe('unknown')

    bridge.sendChat({ channel: 'general', text: '触发刷盘' })
    expect(bridge.chat.publicPostFact(dutyPend.agent.id, 'general')).toBe('posted')

    // 3) 吊销身份清理记录；post_facts.json 损坏重载按 unknown 处理
    await bridge.removeAgent(dutyPend.agent.id)
    expect(bridge.chat.publicPostFact(dutyPend.agent.id, 'general')).toBe('unknown')

    while (connected.length) {
      const x = connected.pop()!
      await x.client.close().catch(() => {})
    }
    await bridge.stop()

    fs.writeFileSync(path.join(dataDir, 'chat', 'post_facts.json'), '{ broken !!!', 'utf8')
    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    expect(bridge.chat.publicPostFact(dutyA.agent.id, 'general')).toBe('unknown')
  })

  it('二审边界 ①（#1042）：关掉值守不记；旧预设不影响大厅实发；已证 posted 保留不逐条刷新，未连续覆盖不误答 none', async () => {
    const pfPath = path.join(dataDir, 'chat', 'post_facts.json')

    // A) 关掉值守开关后在原目标群说话：不记新 posted、清掉旧覆盖；再重新开回原目标群 -> 无正证据答 unknown
    const dutyTurnedOff = await makeDutyAgent('DutyTurnedOff', 'general')
    expect(bridge.chat.publicPostFact(dutyTurnedOff.agent.id, 'general')).toBe('none')

    setDutyFields(dutyTurnedOff.agent.id, false)
    await callTool(dutyTurnedOff.client, 'chat_send', { channel: 'general', text: '关值守期间在大厅说的普通话' })

    const pfAfterOff = JSON.parse(fs.readFileSync(pfPath, 'utf8'))
    expect(pfAfterOff.members[dutyTurnedOff.agent.id]).toBeUndefined()
    expect(pfAfterOff.channels['general']).toBeUndefined()

    setDutyFields(dutyTurnedOff.agent.id, true, 'general')
    expect(bridge.chat.publicPostFact(dutyTurnedOff.agent.id, 'general')).toBe('unknown')

    // B) 已有非大厅旧值也只记大厅公开发言，不建立项目群的值守索引。
    const legacy = await makeNormalAgent('LegacyPreset')
    setDutyFields(legacy.agent.id, true, wsCh)
    expect(bridge.chat.publicPostFact(legacy.agent.id, 'general')).toBe('unknown')
    await callTool(legacy.client, 'chat_send', { channel: wsCh, text: '日常项目消息' })
    expect(bridge.chat.publicPostFact(legacy.agent.id, wsCh)).toBe('unknown')
    await callTool(legacy.client, 'chat_send', { channel: 'general', text: '旧身份在大厅实际发言' })
    const ledger = JSON.parse(fs.readFileSync(pfPath, 'utf8')).members[legacy.agent.id]
    expect(Object.keys(ledger.posted)).toEqual(['general'])
    expect(ledger.covered).toBeUndefined()
    expect(bridge.chat.publicPostFact(legacy.agent.id, 'general')).toBe('posted')

    // C) 曾经已证的 posted：保留正证据，后续再发不逐条重复刷新最近发言序号；关值守再开仍保留 posted
    const dutyProven = await makeDutyAgent('DutyProven', 'general')
    await callTool(dutyProven.client, 'chat_send', { channel: 'general', text: '第一次正式报到' })
    const firstPostedSeq = JSON.parse(fs.readFileSync(pfPath, 'utf8')).members[dutyProven.agent.id].posted.general
    expect(firstPostedSeq).toBeGreaterThan(0)

    await callTool(dutyProven.client, 'chat_send', { channel: 'general', text: '后续日常交流不重复刷盘' })
    const secondPostedSeq = JSON.parse(fs.readFileSync(pfPath, 'utf8')).members[dutyProven.agent.id].posted.general
    expect(secondPostedSeq).toBe(firstPostedSeq)

    setDutyFields(dutyProven.agent.id, false)
    setDutyFields(dutyProven.agent.id, true, 'general')
    expect(bridge.chat.publicPostFact(dutyProven.agent.id, 'general')).toBe('posted')
  })

  it('二审边界 ③（#1042）：非 ENOENT 读取错误、jsonl 坏行不完整、以及成员缺必需 posted 字段等结构损坏一律保留已证 posted、其余答 unknown（绝不当空群答 none）', () => {
    // 1) 非 ENOENT 的读取失败（例如 EACCES 权限/占用错误）：即使内存里 messages 为空（lastSeq=0），也绝不能当空群答 none；已证 posted 仍保留
    const errDir = path.join(base, 'read-err-chat')
    fs.mkdirSync(errDir, { recursive: true })
    fs.writeFileSync(
      path.join(errDir, 'post_facts.json'),
      JSON.stringify({
        channels: { general: { from: 0, to: 0, bytes: 0 } },
        members: {
          proven_id: { posted: { general: 3 } },
          cov_id: { covered: { channel: 'general', since: 0 }, posted: {} }
        }
      }),
      'utf8'
    )

    const origRead = fs.readFileSync.bind(fs)
    const readErrSpy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      if (String(p).endsWith('general.jsonl')) {
        const err = Object.assign(new Error('EACCES: permission denied reading general.jsonl'), { code: 'EACCES' })
        throw err
      }
      // @ts-expect-error passthrough overload
      return origRead(p, ...rest)
    })

    const errStore = new ChatStore({
      dir: errDir,
      members: () => [
        { id: 'proven_id', name: 'Proven' },
        { id: 'cov_id', name: 'Cov' },
        { id: 'new_id', name: 'NewOnBroken' }
      ],
      dutyTargetOf: () => 'general'
    })
    errStore.initDutyPostFact('new_id', 'general')
    readErrSpy.mockRestore()

    expect(errStore.publicPostFact('proven_id', 'general')).toBe('posted')
    expect(errStore.publicPostFact('cov_id', 'general')).toBe('unknown')
    expect(errStore.publicPostFact('new_id', 'general')).toBe('unknown')
    errStore.dispose()

    // 2) jsonl 存在坏行（解析不完整且有效消息为 0 条）+ 成员记录缺必需的 posted 字段：双双答 unknown，绝不拿空表证明 none
    const badLineDir = path.join(base, 'bad-line-chat')
    fs.mkdirSync(badLineDir, { recursive: true })
    fs.writeFileSync(path.join(badLineDir, 'general.jsonl'), '{corrupted-jsonl-line\n', 'utf8')
    fs.writeFileSync(
      path.join(badLineDir, 'post_facts.json'),
      JSON.stringify({
        channels: { ws_ok: { from: 0, to: 0, bytes: 0 } },
        members: {
          missing_posted_member: { covered: { channel: 'ws:w_clean', since: 0 } },
          bad_line_member: { covered: { channel: 'general', since: 0 }, posted: {} },
          partial_proven: { covered: { channel: 'ws:w_clean', since: 0 }, posted: { general: 2, 'ws:w_clean': 'bad-seq' } }
        }
      }),
      'utf8'
    )

    const badLineStore = new ChatStore({
      dir: badLineDir,
      members: () => [
        { id: 'missing_posted_member', name: 'MissingPosted' },
        { id: 'bad_line_member', name: 'BadLine' },
        { id: 'partial_proven', name: 'PartialProven' }
      ],
      dutyTargetOf: (id) => (id === 'bad_line_member' ? 'general' : 'ws:w_clean')
    })

    // 缺必需 posted 字段：不能当成 posted={} 来证 none
    expect(badLineStore.publicPostFact('missing_posted_member', 'ws:w_clean')).toBe('unknown')
    // general.jsonl 有坏行：不能因解析出 0 条就答 none
    expect(badLineStore.publicPostFact('bad_line_member', 'general')).toBe('unknown')
    // posted 里混有坏字段：合法已证的 general=2 仍保留 posted，其余群不给 none 答 unknown
    expect(badLineStore.publicPostFact('partial_proven', 'general')).toBe('posted')
    expect(badLineStore.publicPostFact('partial_proven', 'ws:w_clean')).toBe('unknown')
    badLineStore.dispose()
  })
})
