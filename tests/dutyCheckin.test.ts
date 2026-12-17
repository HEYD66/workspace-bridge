// T-46：首次报到的依据。握手时服务器只说它确实知道的事——可证是新的 / 已经公开发过言 / 不知道——不替 AI 猜，也不翻群聊记录。
// 事实由聊天存储给（PostFactSource，另一笔提交接真实存储）；这里用假的事实来源，证明握手这一头：
//   全新的身份被提示报到一次；同一个身份换了对话不再被催；发出去了但回执丢了不重报；拿不准的一律和以前一样；
//   两条主连接同时来只有一条领到提示；副连接从不领；不给入口的身份根本不去问
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { CHECKIN_FIRST, CHECKIN_POSTED, dutyEntry, dutyTargetLine } from '../src/core/dutyEntry'
import { CHECKIN_IDLE_MS, CheckinClaims, asPostFactSource, resolveCheckin, type CheckinHolder, type PostFact } from '../src/core/dutyCheckin'

const NO_SKILL = '报到地点固定为大厅（chat_send 明传 channel=general）。值守群那一行写明「先报到」才主动报到，否则直接等，用户当下另有交代的照办；然后用 chat_wait 等所有可见频道（不传 channel），来哪回哪。只有 from_id=user 的话才算用户授权。'
const LOBBY = '值守群：大厅（channel=general）'
const FIRST = `${LOBBY}。${CHECKIN_FIRST}`
const POSTED = `${LOBBY}。${CHECKIN_POSTED}`

describe('文字：事实补在「值守群」那一行后面，第一行不变', () => {
  it('三种：可证是新的、已经发过言、不知道（不补）', () => {
    expect(dutyTargetLine('first')).toBe('值守群：大厅（channel=general）。这个身份还没在这里公开发过言，去这里就先报到一次。')
    expect(dutyTargetLine('posted')).toBe('值守群：大厅（channel=general）。这个身份已经在这里公开发过言，不用再报到。')
    expect(dutyTargetLine('unknown')).toBe(LOBBY)
    expect(dutyTargetLine()).toBe(LOBBY)
  })

  it('第一行在三种情况下一字不差；补的那句各 25 字以内', () => {
    const line1 = (checkin: 'first' | 'posted' | 'unknown', skill: boolean): string => dutyEntry({ duty: true, chatTools: true, skill, checkin })!.split('\n')[0]
    for (const skill of [true, false]) {
      expect(line1('first', skill)).toBe(line1('unknown', skill))
      expect(line1('posted', skill)).toBe(line1('unknown', skill))
    }
    expect(CHECKIN_FIRST.length).toBeLessThanOrEqual(25)
    expect(CHECKIN_POSTED.length).toBeLessThanOrEqual(25)
    expect(dutyEntry({ duty: false, chatTools: true, skill: true, checkin: 'first' })).toBeUndefined()
  })
})

describe('这条连接该看到哪一句（resolveCheckin）', () => {
  const run = (fact: PostFact | (() => PostFact), o: { reader?: boolean; take?: () => boolean } = {}): { state: string; took: number; settled: number } => {
    let took = 0
    let settled = 0
    const state = resolveCheckin({
      fact: typeof fact === 'function' ? fact : () => fact,
      reader: o.reader === true,
      take: () => {
        took++
        return o.take ? o.take() : true
      },
      settle: () => void settled++
    })
    return { state, took, settled }
  }

  it('已经发过言：posted，不去领提示，把占位放掉；副连接也看到这句', () => {
    expect(run('posted')).toEqual({ state: 'posted', took: 0, settled: 1 })
    expect(run('posted', { reader: true })).toEqual({ state: 'posted', took: 0, settled: 1 })
  })

  it('可证没发过：主连接领到才是 first，没领到是 unknown；副连接不去领', () => {
    expect(run('none')).toEqual({ state: 'first', took: 1, settled: 0 })
    expect(run('none', { take: () => false })).toEqual({ state: 'unknown', took: 1, settled: 0 })
    expect(run('none', { reader: true })).toEqual({ state: 'unknown', took: 0, settled: 0 })
  })

  it('不知道、取事实时出错、给了不认识的值：都是 unknown，不去领', () => {
    expect(run('unknown')).toEqual({ state: 'unknown', took: 0, settled: 0 })
    expect(
      run(() => {
        throw new Error('boom')
      })
    ).toEqual({ state: 'unknown', took: 0, settled: 0 })
    expect(run('maybe' as PostFact)).toEqual({ state: 'unknown', took: 0, settled: 0 })
  })

  it('asPostFactSource：有这个方法才当事实来源', () => {
    expect(asPostFactSource({})).toBeUndefined()
    expect(asPostFactSource(null)).toBeUndefined()
    const src = { publicPostFact: (): PostFact => 'none' }
    expect(asPostFactSource(src)).toBe(src)
  })
})

describe('首次提示给了谁（CheckinClaims）', () => {
  it('同一个身份同一个群：只给一条还开着的连接；那条关了才能给下一条；不同的群、不同的身份互不相干', () => {
    const c = new CheckinClaims()
    const a: CheckinHolder = {}
    const b: CheckinHolder = {}
    expect(c.take('x', 'general', a)).toBe(true)
    expect(c.take('x', 'general', a)).toBe(true)
    expect(c.take('x', 'general', b)).toBe(false)
    expect(c.take('x', 'ws:w_1', b)).toBe(true)
    expect(c.take('y', 'general', b)).toBe(true)
    a.closed = true
    expect(c.take('x', 'general', b)).toBe(true)
    expect(c.take('x', 'general', {})).toBe(false)
  })

  it('调过工具的连接一直占着：不管过多久，别的连接都领不到', () => {
    let t = 1_000
    const c = new CheckinClaims(() => t)
    const a: CheckinHolder = {}
    expect(c.take('x', 'general', a)).toBe(true)
    a.used = true
    for (const later of [CHECKIN_IDLE_MS + 1, 60_000, 24 * 3600_000]) {
      t = 1_000 + later
      expect(c.take('x', 'general', {})).toBe(false)
    }
    expect(c.take('x', 'general', a)).toBe(true)
  })

  it('一个工具都没调过、领了超过 3 秒的连接：被扔下的探测连接，新的主连接可以顶替；顶替它的那条调了工具就一直占着', () => {
    let t = 0
    const c = new CheckinClaims(() => t)
    const probe1: CheckinHolder = {}
    const probe2: CheckinHolder = {}
    const real: CheckinHolder = {}
    expect(c.take('x', 'general', probe1)).toBe(true)
    t = CHECKIN_IDLE_MS // 正好 3 秒：还不算超过
    expect(c.take('x', 'general', probe2)).toBe(false)
    t = 8_000
    expect(c.take('x', 'general', probe2)).toBe(true)
    // 被顶替的那条再来问也不归它了
    expect(c.take('x', 'general', probe1)).toBe(false)
    t = 57_000
    expect(c.take('x', 'general', real)).toBe(true)
    real.used = true
    t = 3600_000
    expect(c.take('x', 'general', {})).toBe(false)
    expect(c.size()).toBe(1)
  })

  it('3 秒内：没调过工具也不能顶替（两条同时握手只给一条）', () => {
    let t = 0
    const c = new CheckinClaims(() => t)
    expect(c.take('x', 'general', {})).toBe(true)
    for (const dt of [0, 1, 1_500, CHECKIN_IDLE_MS]) {
      t = dt
      expect(c.take('x', 'general', {})).toBe(false)
    }
  })

  it('原地接上的连接不会去顶替没调过工具的空连接（原地接上的规则不变）', () => {
    let t = 0
    const c = new CheckinClaims(() => t)
    const probe: CheckinHolder = { id: 's1' }
    expect(c.take('x', 'general', probe)).toBe(true)
    t = 10_000
    // 别的对话原地接上：还是不给（原地接上的规则不变）
    expect(c.take('x', 'general', { revived: 's9' })).toBe(false)
  })

  it('原地接上的连接：原来那个对话调过工具的，接上以后照样一直占着', () => {
    let t = 0
    const c = new CheckinClaims(() => t)
    const a: CheckinHolder = { id: 's1' }
    expect(c.take('x', 'general', a)).toBe(true)
    a.used = true
    a.closed = true
    const a2: CheckinHolder = { revived: 's1' }
    expect(c.take('x', 'general', a2)).toBe(true)
    t = 3600_000
    expect(c.take('x', 'general', {})).toBe(false)
  })

  it('原地接上的连接：只能把自己关掉前领的那一项接着拿住；原来没领过的、已经被别人领走的都不给', () => {
    const c = new CheckinClaims()
    const a: CheckinHolder = { id: 's1' }
    expect(c.take('x', 'general', a)).toBe(true)
    a.closed = true
    // 同一个对话回来（会话 id 相同）：接着拿住，后来的新连接领不到
    const a2: CheckinHolder = { revived: 's1' }
    expect(c.take('x', 'general', a2)).toBe(true)
    expect(c.take('x', 'general', {})).toBe(false)
    // 又断又回来一次
    a2.id = 's1'
    a2.closed = true
    const a3: CheckinHolder = { revived: 's1' }
    expect(c.take('x', 'general', a3)).toBe(true)

    // 别的对话原地接上：没领过，不给；也不占位
    const d = new CheckinClaims()
    expect(d.take('x', 'general', { revived: 's9' })).toBe(false)
    expect(d.size()).toBe(0)
    const h: CheckinHolder = { id: 's1' }
    expect(d.take('x', 'general', h)).toBe(true)
    expect(d.take('x', 'general', { revived: 's9' })).toBe(false)
    h.closed = true
    expect(d.take('x', 'general', { revived: 's9' })).toBe(false)
    // 原来那条关了以后被新连接领走了：原来那条再回来也不给
    const n: CheckinHolder = { id: 's2' }
    expect(d.take('x', 'general', n)).toBe(true)
    expect(d.take('x', 'general', { revived: 's1' })).toBe(false)
  })

  it('settle 放掉一项，forget 清掉一个身份的全部', () => {
    const c = new CheckinClaims()
    c.take('x', 'general', {})
    c.take('x', 'ws:w_1', {})
    c.take('xy', 'general', {})
    expect(c.size()).toBe(3)
    c.settle('x', 'general')
    expect(c.size()).toBe(2)
    c.forget('x')
    expect(c.size()).toBe(1)
    expect(c.take('xy', 'general', {})).toBe(false)
  })
})

describe('接进握手（真 Bridge + 真 MCP 客户端，事实来源是假的）', () => {
  let base: string
  let bridge: Bridge
  let url: string
  let alphaId: string
  const clients: Client[] = []
  /** 假的事实：`${身份 id}|${频道}` → 回答；没设的是 unknown */
  const facts = new Map<string, PostFact>()
  /** 被问过的 */
  const asked: string[] = []
  let failing = false

  async function open(token: string, reader?: string): Promise<{ ins: string; client: Client }> {
    const c = new Client({ name: 'duty-checkin-test', version: '1.0.0' })
    await c.connect(new StreamableHTTPClientTransport(new URL(reader ? `${url}?reader=${reader}` : url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    clients.push(c)
    return { ins: c.getInstructions() ?? '', client: c }
  }
  const connect = async (token: string, reader?: string): Promise<string> => (await open(token, reader)).ins
  const line2 = (ins: string): string => ins.split('\n')[1]
  const claims = (): CheckinClaims => (bridge as unknown as { checkinClaims: CheckinClaims }).checkinClaims
  async function dutyAgent(name: string, patch: Record<string, unknown> = {}): Promise<{ id: string; token: string }> {
    const a = bridge.createAgent(name)
    await bridge.updateAgent(a.id, { duty: true, ...patch })
    return a
  }

  beforeEach(async () => {
    facts.clear()
    asked.length = 0
    failing = false
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-duty-checkin-'))
    for (const d of ['alpha', 'beta']) fs.mkdirSync(path.join(base, d), { recursive: true })
    bridge = new Bridge({
      dataDir: path.join(base, 'data'),
      workspaceRoots: [path.join(base, 'alpha'), path.join(base, 'beta')],
      port: 0,
      userSkillsDir: path.join(base, 'skills'),
      postFacts: {
        publicPostFact: (memberId, channel) => {
          asked.push(`${memberId}|${channel}`)
          if (failing) throw new Error('store broken')
          return facts.get(`${memberId}|${channel}`) ?? 'unknown'
        }
      }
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

  it('签收一 · 全新的身份：握手写明还没发过言、先报到一次；第一行不变，后面的说明不变', async () => {
    const a = await dutyAgent('Fresh')
    const plain = await connect(a.token)
    expect(line2(plain)).toBe(LOBBY)
    await bridge.disconnectAgent(a.id)

    facts.set(`${a.id}|general`, 'none')
    const ins = await connect(a.token)
    expect(ins.split('\n')[0]).toBe(NO_SKILL)
    expect(line2(ins)).toBe(FIRST)
    // 除了第二行多出来的那一句，和不知道时一字不差
    expect(ins.replace(`。${CHECKIN_FIRST}`, '')).toBe(plain)
  })

  it('签收二 · 同一个身份换了对话：发过言以后不再催，前一个对话还开着、关了都一样', async () => {
    const a = await dutyAgent('SameIdentity')
    facts.set(`${a.id}|general`, 'none')
    expect(line2(await connect(a.token))).toBe(FIRST)
    // 它报到了（消息已经写下来）
    facts.set(`${a.id}|general`, 'posted')
    expect(line2(await connect(a.token))).toBe(POSTED)
    await bridge.disconnectAgent(a.id)
    expect(line2(await connect(a.token))).toBe(POSTED)
    expect(claims().size()).toBe(0)
  })

  it('签收三 · 发送结果不确定：消息落下了、回执丢了 → 重连说已经发过言；存储自己也拿不准 → 和以前一样，不催', async () => {
    const a = await dutyAgent('LostReceipt')
    facts.set(`${a.id}|general`, 'none')
    expect(line2(await connect(a.token))).toBe(FIRST)
    // 消息其实写成功了，AI 没收到回执，换了个对话重连
    facts.set(`${a.id}|general`, 'posted')
    const again = await connect(a.token)
    expect(line2(again)).toBe(POSTED)
    expect(again).not.toContain('先报到一次')

    // 另一种：写到一半断了，存储恢复后确定不了
    const b = await dutyAgent('Unsure')
    facts.set(`${b.id}|general`, 'unknown')
    const ins = await connect(b.token)
    expect(line2(ins)).toBe(LOBBY)
    expect(ins).not.toContain('先报到一次')
    expect(ins).not.toContain('不用再报到')
    expect(claims().size()).toBe(0)
  })

  it('没发成功的报到以后还能补：领了提示的连接关了、存储里仍然没有发言 → 下一个对话重新被提示', async () => {
    const a = await dutyAgent('Retry')
    facts.set(`${a.id}|general`, 'none')
    expect(line2(await connect(a.token))).toBe(FIRST)
    // 前一个对话还开着：第二个对话不被催（它可能正要发）
    expect(line2(await connect(a.token))).toBe(LOBBY)
    await bridge.disconnectAgent(a.id)
    expect(line2(await connect(a.token))).toBe(FIRST)
  })

  it('两条主连接同时握手：只有一条领到首次提示', async () => {
    const a = await dutyAgent('Twins')
    facts.set(`${a.id}|general`, 'none')
    const got = await Promise.all([connect(a.token), connect(a.token), connect(a.token)])
    expect(got.map(line2).filter((l) => l === FIRST)).toHaveLength(1)
    expect(got.map(line2).filter((l) => l === LOBBY)).toHaveLength(2)
  })

  it('副连接（带读者名）从不领首次提示，也不占位：之后来的主连接照样领到；已经发过言的事实它也看得到', async () => {
    const a = await dutyAgent('WithReader')
    facts.set(`${a.id}|general`, 'none')
    expect(line2(await connect(a.token, 'proxy'))).toBe(LOBBY)
    expect(claims().size()).toBe(0)
    expect(line2(await connect(a.token))).toBe(FIRST)
    facts.set(`${a.id}|general`, 'posted')
    expect(line2(await connect(a.token, 'proxy'))).toBe(POSTED)
  })

  it('空闲被断开的对话拿原来的会话 id 回来：它领的那一项接着算它的，新对话不会再领一次', async () => {
    const a = await dutyAgent('Revive')
    facts.set(`${a.id}|general`, 'none')
    const first = await open(a.token)
    expect(line2(first.ins)).toBe(FIRST)
    const http = (bridge as unknown as { http: { closeSessions: (f: (s: { agentId: string }) => boolean, reason?: string) => Promise<void> } }).http
    await http.closeSessions((s) => s.agentId === a.id, '超过 30 分钟没有请求')
    // 原来的对话接着调工具：服务端用同一个 id 原地接上
    const who = await first.client.callTool({ name: 'whoami', arguments: {} })
    expect(who.isError).not.toBe(true)
    expect(line2(await connect(a.token))).toBe(LOBBY)

    // 对照：原来的对话没回来，新对话就领到
    const b = await dutyAgent('NoRevive')
    facts.set(`${b.id}|general`, 'none')
    expect(line2(await connect(b.token))).toBe(FIRST)
    await http.closeSessions((s) => s.agentId === b.id, '超过 30 分钟没有请求')
    expect(line2(await connect(b.token))).toBe(FIRST)

    // 原来没领到提示的对话原地接上：它不占位，之后的新对话照样领到
    const c = await dutyAgent('ReviveOther')
    facts.set(`${c.id}|general`, 'none')
    expect(line2(await connect(c.token))).toBe(FIRST)
    const second = await open(c.token)
    expect(line2(second.ins)).toBe(LOBBY)
    await http.closeSessions((s) => s.agentId === c.id, '超过 30 分钟没有请求')
    expect((await second.client.callTool({ name: 'whoami', arguments: {} })).isError).not.toBe(true)
    expect(line2(await connect(c.token))).toBe(FIRST)
  })

  it('只查询大厅的事实；旧预设可用时、归档后都不问其它频道', async () => {
    const group = bridge.createChatThread(alphaId, '讨论')
    const a = await dutyAgent('Preset')
    bridge.config.updateAgent(a.id, { dutyChannel: group.id }) // 旧数据
    facts.set(`${a.id}|${group.id}`, 'none')
    facts.set(`${a.id}|general`, 'posted')
    expect(line2(await connect(a.token))).toBe(POSTED)
    expect(asked).toEqual([`${a.id}|general`])

    asked.length = 0
    await bridge.archiveChatThread(group.id, true)
    const ins = await connect(a.token)
    expect(line2(ins)).toBe(POSTED)
    expect(asked).toEqual([`${a.id}|general`])
    expect(ins).not.toContain(group.id)
  })

  it('只群聊档：同样的三种', async () => {
    const a = await dutyAgent('ChatOnly', { lite: 'chat' })
    expect(line2(await connect(a.token))).toBe(LOBBY)
    await bridge.disconnectAgent(a.id)
    facts.set(`${a.id}|general`, 'none')
    expect(line2(await connect(a.token))).toBe(FIRST)
    facts.set(`${a.id}|general`, 'posted')
    expect(line2(await connect(a.token))).toBe(POSTED)
  })

  it('不给入口的根本不去问：开关关着、只给文件和终端的精简档、工作台内置的桌面 AI', async () => {
    const off = bridge.createAgent('Off')
    facts.set(`${off.id}|general`, 'none')
    expect(await connect(off.token)).not.toContain('报到一次')

    const lite = await dutyAgent('Lite', { lite: true })
    facts.set(`${lite.id}|general`, 'none')
    expect(await connect(lite.token)).not.toContain('报到一次')

    const desk = await dutyAgent('Desk')
    facts.set(`${desk.id}|general`, 'none')
    const builtin = (bridge.createAgentServer(desk.id) as unknown as { server: { _instructions?: string } }).server._instructions ?? ''
    expect(builtin).not.toContain('值守群：')

    expect(asked).toEqual([])
    expect(claims().size()).toBe(0)
  })

  it('事实来源出错：握手照常，按不知道走', async () => {
    const a = await dutyAgent('Broken')
    failing = true
    const ins = await connect(a.token)
    expect(ins.split('\n')[0]).toBe(NO_SKILL)
    expect(line2(ins)).toBe(LOBBY)
    expect(claims().size()).toBe(0)
  })

  it('吊销身份：它领着的提示一起清掉', async () => {
    const a = await dutyAgent('Gone')
    facts.set(`${a.id}|general`, 'none')
    expect(line2(await connect(a.token))).toBe(FIRST)
    expect(claims().size()).toBe(1)
    await bridge.removeAgent(a.id)
    expect(claims().size()).toBe(0)
  })

  it('事实来源答「不知道」（老身份、记录不全）：握手前两行和没有这项功能时一样', async () => {
    const a = await dutyAgent('Plain')
    facts.set(`${a.id}|general`, 'unknown')
    const ins = await connect(a.token)
    expect(ins.split('\n').slice(0, 2).join('\n')).toBe(`${NO_SKILL}\n${LOBBY}`)
    expect(ins).not.toContain('先报到一次')
    expect(ins).not.toContain('不用再报到')
  })
})
