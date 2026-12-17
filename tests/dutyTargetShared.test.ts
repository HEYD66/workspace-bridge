// T-51：握手与真实存储都只认大厅，保留 T-46 关开/故障/原子性覆盖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bridge } from '../src/core/bridge'

type Fact = 'posted' | 'none' | 'unknown'

describe('合流：握手和发言记录认的是同一个值守群', () => {
  let base: string
  let bridge: Bridge
  let url: string
  let alphaCh: string
  let machineCh: string
  const clients: Client[] = []

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-duty-target-'))
    for (const d of ['alpha', 'beta']) fs.mkdirSync(path.join(base, d), { recursive: true })
    bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoots: [path.join(base, 'alpha'), path.join(base, 'beta')], port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    url = bridge.getState().mcpUrl
    alphaCh = `ws:${bridge.getState().activeWorkspaceId!}`
    const machine = bridge.getState().workspaces.find((w) => w.kind === 'machine')
    expect(machine).toBeDefined()
    machineCh = `ws:${machine!.id}`
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const c of clients.splice(0)) await c.close().catch(() => {})
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  })

  /** 关掉再开工作台（同一个数据目录）：内存里的东西都没了，只剩磁盘上的 */
  const reopen = async (): Promise<void> => {
    for (const c of clients.splice(0)) await c.close().catch(() => {})
    await bridge.stop()
    bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoots: [path.join(base, 'alpha'), path.join(base, 'beta')], port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    url = bridge.getState().mcpUrl
  }
  /** post_facts.json 落盘那一下失败 */
  const failFacts = (): { mockRestore(): void } => {
    const orig = fs.renameSync.bind(fs)
    return vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(newP).endsWith('post_facts.json')) throw new Error('EIO: simulated post_facts.json write failure')
      return orig(oldP, newP)
    })
  }
  /** 磁盘上这个身份的首次报到依据 */
  const coveredOnDisk = (id: string): unknown =>
    (JSON.parse(fs.readFileSync(path.join(base, 'data', 'chat', 'post_facts.json'), 'utf8')) as { members?: Record<string, { covered?: unknown }> }).members?.[id]?.covered
  const dutyOf = (id: string): boolean | undefined => bridge.getState().agents.find((x) => x.id === id)?.duty

  const open = async (token: string): Promise<Client> => {
    const c = new Client({ name: 'duty-target-test', version: '1.0.0' })
    await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    clients.push(c)
    return c
  }
  /** 握手里「值守群：…」那一行 */
  const dutyLine = (c: Client): string => (c.getInstructions() ?? '').split('\n').find((l) => l.startsWith('值守群：')) ?? ''
  const fact = (id: string, channel: string): Fact => (bridge as unknown as { chat: { publicPostFact(m: string, c: string): Fact } }).chat.publicPostFact(id, channel)

  it('固定大厅：即使有项目与整机权限，创建和保存非大厅预设都拒绝，不改身份、成员或报到依据', async () => {
    for (const machine of [false, true]) {
      const list = [{ id: 'general', name: '大厅' }]
      expect(bridge.dutyChannels()).toEqual(list)
      const a = bridge.createAgent(`Lobby-${machine}`, undefined, machine, { duty: true })
      expect(bridge.dutyChannels(a.id)).toEqual(list)
      for (const ch of [alphaCh, machineCh]) {
        expect(() => bridge.createAgent('NotCreated', undefined, machine, { duty: true, dutyChannel: ch })).toThrow('大厅')
        await expect(bridge.updateAgent(a.id, { name: 'NotRenamed', dutyChannel: ch })).rejects.toThrow('大厅')
        expect(fact(a.id, ch)).toBe('unknown')
      }
      expect(bridge.config.getAgent(a.id)?.name).toBe(`Lobby-${machine}`)
      expect(bridge.getState().agents.some((x) => x.name === 'NotCreated')).toBe(false)
      expect(fact(a.id, 'general')).toBe('none')
      expect(dutyLine(await open(a.token))).toMatch(/大厅（channel=general）。.*先报到一次/)
    }
  })

  it('旧磁盘身份：原预设群仍可参加，重开后只指大厅；旧群的缺席依据不是大厅首次，原有收信权限与正证据保留', async () => {
    const a = bridge.createAgent('Legacy')
    const g = bridge.createChatThread(alphaCh.slice(3), { title: '旧的独立讨论', participants: [a.id] })
    // 旧发行版的配置与创建时事实：直接准备隔离磁盘数据，不用新版公开设置接口伪造一次历史操作。
    bridge.config.updateAgent(a.id, { duty: true, dutyChannel: g.id })
    bridge.chat.initDutyPostFact(a.id, g.id)
    expect(coveredOnDisk(a.id)).toMatchObject({ channel: g.id })
    await reopen()
    const c = await open(a.token)
    expect(dutyLine(c)).toBe('值守群：大厅（channel=general）')
    expect(fact(a.id, 'general')).toBe('unknown')
    expect(bridge.config.getAgent(a.id)?.dutyChannel).toBe(g.id)
    expect((await c.callTool({ name: 'chat_send', arguments: { channel: g.id, text: '普通群聊仍然可用' } })).isError).not.toBe(true)
    expect((await c.callTool({ name: 'chat_send', arguments: { channel: 'general', text: '我在大厅发过话' } })).isError).not.toBe(true)
    await reopen()
    expect(dutyLine(await open(a.token))).toMatch(/大厅（channel=general）。.*不用再报到/)
  })

  it('不在大厅参与名单：不催自动报到，不改名单，仍等其它可见频道', async () => {
    const other = bridge.createAgent('LobbyMember')
    bridge.setChatParticipants('general', [other.id])
    const a = bridge.createAgent('OtherGroups', undefined, false, { duty: true })
    const c = await open(a.token)
    expect(dutyLine(c)).toBe('值守群：大厅（channel=general）')
    expect(c.getInstructions()).toContain('等所有可见频道')
    expect(bridge.chat.participants('general')).toEqual([other.id])
    expect(fact(a.id, 'general')).toBe('none') // 实际没说过，不等于可在本群报到
  })

  it('旧身份开值守并重新握手：连接文案、现有聊天记录、已读游标和待确认回执不变，原连接仍能用', async () => {
    const a = bridge.createAgent('KeepRead', undefined, false, { defaultWorkspace: 'none' })
    bridge.config.updateAgent(a.id, { dutyChannel: alphaCh }) // 旧配置，此时值守关着
    const original = await open(a.token)
    const copy = bridge.connectionInfo(a.id).prompt
    bridge.sendChat({ channel: alphaCh, text: 'old-read' })
    expect(bridge.chat.read(a.id, { channels: [alphaCh] }).messages.map((m) => m.text)).toEqual(['old-read'])
    bridge.sendChat({ channel: alphaCh, text: 'pending-ack' })
    const held = bridge.chat.read(a.id, { channels: [alphaCh], confirm: true })
    expect(held.messages.map((m) => m.text)).toEqual(['pending-ack'])
    expect(held.next_ack?.[alphaCh]).toBe(held.messages[0]!.seq)
    bridge.sendChat({ channel: alphaCh, text: 'still-unread' })
    const dir = path.join(base, 'data', 'chat')
    const records = () => Object.fromEntries(fs.readdirSync(dir).filter((f) => /\.jsonl$|^(?:entries|cursors|solo_cursors|threads|teams)\.json$/.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]))
    const before = records()
    expect(before['cursors.json']).toBeDefined()
    await bridge.updateAgent(a.id, { duty: true })
    expect(dutyLine(await open(a.token))).toBe('值守群：大厅（channel=general）')
    expect(bridge.connectionInfo(a.id).prompt === copy).toBe(true) // 不把接入信息放进测试输出
    expect(records()).toEqual(before)
    const res = await original.callTool({ name: 'chat_read', arguments: { channel: alphaCh, ack: held.next_ack, confirm: true } })
    expect(res.isError).not.toBe(true)
    const body = (res.content as { type: string; text: string }[]).find((v) => v.type === 'text' && v.text.trimStart().startsWith('{'))!.text
    const got = JSON.parse(body) as { messages: { text: string }[] }
    expect(got.messages.map((m) => m.text)).toEqual(['still-unread'])
  })

  // #1066：清掉旧依据原来只在发消息、查事实时顺带做。关掉马上再开，中间什么都没发生的话，目标又回到原来那个群，旧依据还在，握手会催报到。
  // 现在设置保存成功的那一刻就结束这个身份的依据。下面三条在改设置和握手之间都不夹聊天、握手、事实查询。
  it('设置里关掉值守马上再开：再连的第一次握手不催报到，也不说发过言', async () => {
    const a = bridge.createAgent('OffOn', undefined, false, { duty: true })
    await bridge.updateAgent(a.id, { duty: false })
    await bridge.updateAgent(a.id, { duty: true })
    const line = dutyLine(await open(a.token))
    expect(line).toContain('（channel=general）')
    expect(line).not.toContain('先报到一次')
    expect(line).not.toContain('不用再报到')
    expect(fact(a.id, 'general')).toBe('unknown')
  })

  it('旧非大厅预设与大厅缺席记录并存时不催；显式清掉旧字段也不能复活负证据', async () => {
    const a = bridge.createAgent('Ambiguous', undefined, false, { duty: true })
    bridge.config.updateAgent(a.id, { dutyChannel: alphaCh }) // 构造历史配置与依据不一致的磁盘样本
    await reopen()
    expect(dutyLine(await open(a.token))).toBe('值守群：大厅（channel=general）')
    await bridge.updateAgent(a.id, { dutyChannel: '' })
    await reopen()
    expect(fact(a.id, 'general')).toBe('unknown')
    expect(dutyLine(await open(a.token))).toBe('值守群：大厅（channel=general）')
  })

  it('改的是别的设置（名字、默认项目）：值守目标没变，依据不动，仍写先报到', async () => {
    const a = bridge.createAgent('Renamed', undefined, false, { duty: true })
    await bridge.updateAgent(a.id, { name: 'Renamed2', defaultWorkspace: 'none' })
    const line = dutyLine(await open(a.token))
    expect(line).toContain('（channel=general）')
    expect(line).toContain('先报到一次')
  })

  it('已经发过言的：关了再开，仍写「不用再报到」（已证的发言保留）', async () => {
    const a = bridge.createAgent('Posted', undefined, false, { duty: true })
    const c1 = await open(a.token)
    expect((await c1.callTool({ name: 'chat_send', arguments: { channel: 'general', text: '报到' } })).isError).not.toBe(true)
    await c1.close()
    await bridge.updateAgent(a.id, { duty: false })
    await bridge.updateAgent(a.id, { duty: true })
    expect(dutyLine(await open(a.token))).toContain('不用再报到')
  })

  it('设置没保存成（入场记录写失败、整个退回）：原来的依据不动，仍写先报到', async () => {
    const a = bridge.createAgent('RolledBack', undefined, false, { duty: true })
    const orig = fs.renameSync.bind(fs)
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(newP).endsWith('entries.json')) throw new Error('EIO: simulated entries.json write failure')
      return orig(oldP, newP)
    })
    // 一次改里关值守，同时开「整台电脑」（这一项要写入场记录，写不成整次改动退回）
    await expect(bridge.updateAgent(a.id, { duty: false, machineAccess: true })).rejects.toThrow(/entries\.json|EIO/)
    spy.mockRestore()
    expect(bridge.getState().agents.find((x) => x.id === a.id)?.duty).toBe(true)
    const line = dutyLine(await open(a.token))
    expect(line).toContain('（channel=general）')
    expect(line).toContain('先报到一次')
  })

  // #1075：关值守时废弃旧依据要写盘；这一下写不成，旧依据还在磁盘上。不能因此不让用户关，
  // 但以后重新开启时必须先把它可靠地清掉，清不掉这次开启就不算数。中间都不夹聊天、握手、查询。
  it('关值守时废弃旧依据的那次写盘失败：不拦关；再开时重新清；重开工作台后握手不写先报到', async () => {
    const a = bridge.createAgent('WriteFail', undefined, false, { duty: true })
    expect(coveredOnDisk(a.id)).toBeDefined()
    const spy = failFacts()
    await bridge.updateAgent(a.id, { duty: false })
    spy.mockRestore()
    expect(dutyOf(a.id)).toBeUndefined()
    expect(coveredOnDisk(a.id)).toBeDefined()
    await bridge.updateAgent(a.id, { duty: true })
    expect(dutyOf(a.id)).toBe(true)
    expect(coveredOnDisk(a.id)).toBeUndefined()
    await reopen()
    const line = dutyLine(await open(a.token))
    expect(line).toContain('（channel=general）')
    expect(line).not.toContain('先报到一次')
    expect(line).not.toContain('不用再报到')
  })

  it('同上，但关了以后先重开工作台再开值守：内存里的标记没了，再开时照样先清', async () => {
    const a = bridge.createAgent('RestartBetween', undefined, false, { duty: true })
    const spy = failFacts()
    await bridge.updateAgent(a.id, { duty: false })
    spy.mockRestore()
    expect(coveredOnDisk(a.id)).toBeDefined()
    await reopen()
    await bridge.updateAgent(a.id, { duty: true })
    expect(coveredOnDisk(a.id)).toBeUndefined()
    await reopen()
    expect(dutyLine(await open(a.token))).not.toContain('先报到一次')
  })

  it('再开时旧依据还是清不掉：这次开启不生效，值守仍是关着；能写了以后再开才成功，握手不催', async () => {
    const a = bridge.createAgent('StillFail', undefined, false, { duty: true })
    const spy = failFacts()
    await bridge.updateAgent(a.id, { duty: false })
    await expect(bridge.updateAgent(a.id, { duty: true })).rejects.toThrow(/post_facts\.json|EIO/)
    expect(dutyOf(a.id)).toBeUndefined()
    spy.mockRestore()
    expect(coveredOnDisk(a.id)).toBeDefined()
    await bridge.updateAgent(a.id, { duty: true })
    expect(dutyOf(a.id)).toBe(true)
    await reopen()
    expect(dutyLine(await open(a.token))).not.toContain('先报到一次')
  })

  it('清除旧非大厅预设时若旧依据无法失效，保留旧字段，不产生大厅首次提示', async () => {
    const a = bridge.createAgent('LegacyClearFail', undefined, false, { duty: true })
    bridge.config.updateAgent(a.id, { dutyChannel: alphaCh })
    const spy = failFacts()
    await expect(bridge.updateAgent(a.id, { dutyChannel: 'general' })).rejects.toThrow(/post_facts\.json|EIO/)
    spy.mockRestore()
    expect(bridge.config.getAgent(a.id)?.dutyChannel).toBe(alphaCh)
    expect(dutyLine(await open(a.token))).toBe('值守群：大厅（channel=general）')
  })

  // #1080：先清，再启用。看的是两个文件落盘的先后，不是方法返回以后的样子：
  // 写着「值守开」的新设置第一次落到 config.json 的那一刻，磁盘上的旧依据必须已经没有了。
  // 反过来的话，两次写中间进程断掉，重启后就是「开着、旧依据还在」，握手会写先报到。
  it('重新开启：新设置落盘的那一刻，磁盘上已经没有旧依据', async () => {
    const a = bridge.createAgent('Order', undefined, false, { duty: true })
    const spy = failFacts()
    await bridge.updateAgent(a.id, { duty: false })
    spy.mockRestore()
    expect(coveredOnDisk(a.id)).toBeDefined()
    // 盯 config.json 的每一次落盘：记下这份新设置里值守开没开、当时磁盘上旧依据还在不在
    const seen: { dutyOn: boolean; staleEvidence: boolean }[] = []
    const orig = fs.renameSync.bind(fs)
    const watch = vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (path.basename(String(newP)) === 'config.json') {
        const next = JSON.parse(fs.readFileSync(String(oldP), 'utf8')) as { agents: { id: string; duty?: boolean }[] }
        seen.push({ dutyOn: next.agents.find((x) => x.id === a.id)?.duty === true, staleEvidence: coveredOnDisk(a.id) !== undefined })
      }
      return orig(oldP, newP)
    })
    await bridge.updateAgent(a.id, { duty: true })
    watch.mockRestore()
    const enabling = seen.filter((s) => s.dutyOn)
    expect(enabling.length).toBeGreaterThanOrEqual(1)
    expect(enabling.every((s) => s.staleEvidence === false)).toBe(true)
  })

  it('重新开启时新设置没写成：还在运行的工作台和重开以后，值守都仍是关着，握手里没有值守入口', async () => {
    const a = bridge.createAgent('ConfigFail', undefined, false, { duty: true })
    const spy = failFacts()
    await bridge.updateAgent(a.id, { duty: false })
    spy.mockRestore()
    const orig = fs.renameSync.bind(fs)
    const failConfig = vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (path.basename(String(newP)) === 'config.json') throw new Error('EIO: simulated config.json write failure')
      return orig(oldP, newP)
    })
    await expect(bridge.updateAgent(a.id, { duty: true })).rejects.toThrow(/config\.json|EIO/)
    failConfig.mockRestore()
    // 还在运行的这个工作台：开关仍是关着（写不成就是没开），握手里没有值守群那一行
    expect(dutyOf(a.id)).toBeUndefined()
    expect(dutyLine(await open(a.token))).toBe('')
    // 之后一次不相干的保存，不会把那次没写成的「开」顺带写下去
    await bridge.updateAgent(a.id, { name: 'ConfigFail2' })
    expect(dutyOf(a.id)).toBeUndefined()
    await reopen()
    expect(dutyOf(a.id)).toBeUndefined()
    // 值守关着，握手里根本没有值守群那一行
    expect(dutyLine(await open(a.token))).toBe('')
  })
})
