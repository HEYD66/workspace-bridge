// T-49：团队页新建身份时，默认项目可以选一个只对指定成员开放的项目；只有明确的「创建并加入〈项目〉」
// （createAgent 的 extra.joinWorkspace）才把这个新身份加进那一份成员名单。
// 看四件事：加入成功且只多这一个人；不带 joinWorkspace 的现行路径照旧不扩权；大厅和普通项目没有副作用；
// 目标无效或落盘失败时身份不留、名单回到原样。真实 Bridge + 真实 MCP 客户端，每个用例一个干净的临时数据目录
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { agentCanAccess } from '../src/core/mcpServer'
import { RemoteViewServer } from '../src/core/remoteView'
import type { Agent } from '../src/core/types'
import { defaultWorkspaceChoices, joinTargetOf } from '../src/shared/defaultWorkspaceChoice'
import { remoteCallRefusal } from '../src/shared/localFileLink'

let base: string
let dataDir: string
let bridge: Bridge
let url: string
/** 对所有 AI 开放 */
let wsA: string
/** 只对 other 开放 */
let wsB: string
/** 有名单但名单是空的 */
let wsC: string
let other: Agent
const clients: Client[] = []

interface Result {
  isError: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any
}

async function connect(token: string): Promise<Client> {
  const c = new Client({ name: 'join-ws-test', version: '1.0.0' })
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  clients.push(c)
  return c
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const r = await c.callTool({ name, arguments: args })
  const texts = (r.content as { type: string; text: string }[]).map((p) => p.text)
  const body = texts.find((t) => !t.startsWith('【通知】') && !t.startsWith('【提示】')) ?? ''
  let data: unknown = body
  try {
    data = JSON.parse(body)
  } catch {
    // 纯文本结果
  }
  return { isError: Boolean(r.isError), data }
}

const stateWs = (id: string) => (bridge.getState().workspaces ?? []).find((w) => w.id === id)
const membersOf = (id: string): string[] | undefined => stateWs(id)?.members
const disk = (): { agents: { id: string; name: string }[]; workspaces: { id: string; members?: string[] }[] } => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'))
const diskMembers = (id: string): string[] | undefined => disk().workspaces.find((w) => w.id === id)?.members
const agentNames = (): string[] => bridge.getState().agents.map((a) => a.name)
/** 三个项目的成员名单，内存和磁盘各一份：用来断言「别的都没动」 */
const allMembers = (): unknown => ({ mem: [membersOf(wsA), membersOf(wsB), membersOf(wsC)], disk: [diskMembers(wsA), diskMembers(wsB), diskMembers(wsC)] })
/** 聊天目录里一份依据文件的原文（入场记录、值守依据）；没有就是空串 */
const chatFile = (name: string): string => {
  const f = path.join(dataDir, 'chat', name)
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''
}
const basis = (): unknown => ({ entries: chatFile('entries.json'), postFacts: chatFile('post_facts.json') })
const failRename = (suffix: string): { mockRestore(): void } => {
  const orig = fs.renameSync.bind(fs)
  return vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
    if (path.basename(String(newP)) === suffix) throw new Error(`EIO: simulated ${suffix} write failure`)
    return orig(oldP, newP)
  })
}

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-join-ws-'))
  dataDir = path.join(base, 'data')
  const roots = ['proj-a', 'proj-b', 'proj-c'].map((n) => path.join(base, n))
  for (const r of roots) fs.mkdirSync(r, { recursive: true })
  fs.writeFileSync(path.join(roots[1], 'b.txt'), 'in b\n')
  bridge = new Bridge({ dataDir, workspaceRoot: roots[0], port: 0, userSkillsDir: path.join(base, 'user-skills') })
  await bridge.start()
  other = bridge.createAgent('Other')
  await bridge.addWorkspace(roots[1], { members: [other.id] })
  await bridge.addWorkspace(roots[2], { members: [] })
  const list = bridge.getState().workspaces ?? []
  wsA = list.find((w) => w.root === roots[0])!.id
  wsB = list.find((w) => w.root === roots[1])!.id
  wsC = list.find((w) => w.root === roots[2])!.id
  bridge.setActiveWorkspace(wsA)
  url = bridge.getState().mcpUrl
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await bridge.stop()
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

describe('新建身份：明确「创建并加入」一个受限项目', () => {
  it('身份建成，名单只多它一个，别的项目和原有成员都不动；它真的进得去那个项目', async () => {
    // 先让 other 用一次 proj-b：这份工作区的运行时已经开着，后面要看它跟着换成新名单
    const oc = await connect(other.token)
    expect((await call(oc, 'read_file', { path: 'b.txt', workspace: wsB })).isError).toBe(false)

    const a = bridge.createAgent('Joiner', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB })
    expect(a.defaultWorkspace).toBe(wsB)
    // joinWorkspace 是这一次的动作，不存进身份里
    expect(a).not.toHaveProperty('joinWorkspace')
    expect(disk().agents.find((x) => x.id === a.id)).not.toHaveProperty('joinWorkspace')
    // 入场记录按身份记：有它的一项
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, 'chat', 'entries.json'), 'utf8')))).toContain(a.id)
    expect(allMembers()).toEqual({ mem: [undefined, [other.id, a.id], []], disk: [undefined, [other.id, a.id], []] })
    expect(agentCanAccess(a, stateWs(wsB))).toBe(true)
    expect(agentCanAccess(a, stateWs(wsC))).toBe(false)
    expect(a.machineAccess).toBeUndefined()

    const c = await connect(a.token)
    const me = (await call(c, 'whoami')).data
    expect(me.defaultWorkspace?.id).toBe(wsB)
    const names = (await call(c, 'list_workspaces')).data.map((w: { name: string }) => w.name)
    expect(names).toEqual(['proj-a', 'proj-b'])
    // 没写 workspace：落在默认项目 proj-b 上，读得到
    expect((await call(c, 'read_file', { path: 'b.txt' })).isError).toBe(false)
    expect((await call(c, 'list_dir', { workspace: wsC })).isError).toBe(true)
    // 群聊：进了 proj-b 的群，没进 proj-c 的
    const channels = (await call(c, 'chat_channels')).data.map((ch: { id: string }) => ch.id)
    expect(channels).toContain(`ws:${wsB}`)
    expect(channels).not.toContain(`ws:${wsC}`)
    // 原有成员照旧能用
    expect((await call(oc, 'read_file', { path: 'b.txt', workspace: wsB })).isError).toBe(false)
  })

  it('建时开了值守：值守群仍按真实规则是大厅，不因为默认项目改到项目群', async () => {
    const a = bridge.createAgent('JoinDuty', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB, duty: true })
    expect(a.duty).toBe(true)
    expect(a).not.toHaveProperty('dutyChannel')
    const c = await connect(a.token)
    const line = (c.getInstructions() ?? '').split('\n').find((l) => l.startsWith('值守群：')) ?? ''
    expect(line).toContain('channel=general')
    expect(line).not.toContain(wsB)
  })

  it('新建同时显式加入受限项目，也不允许把自动报到改到那里：不留身份或授权', () => {
    const before = allMembers()
    expect(() => bridge.createAgent('JoinPreset', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB, duty: true, dutyChannel: `ws:${wsB}` })).toThrow(/值守报到只在大厅/)
    expect(agentNames()).not.toContain('JoinPreset')
    expect(allMembers()).toEqual(before)
  })
})

describe('不带 joinWorkspace 的现行路径：不扩权', () => {
  it('新建时默认项目写了受限项目但没有「加入」：照旧被拒，身份不建，名单不动', () => {
    const before = allMembers()
    const n = bridge.getState().agents.length
    expect(() => bridge.createAgent('NoGrant', undefined, false, { defaultWorkspace: wsB })).toThrow('默认项目只能选')
    expect(() => bridge.createAgent('NoGrant', undefined, false, { defaultWorkspace: wsC, duty: true })).toThrow('默认项目只能选')
    expect(bridge.getState().agents.length).toBe(n)
    expect(disk().agents.some((a) => a.name === 'NoGrant')).toBe(false)
    expect(allMembers()).toEqual(before)
  })

  it('已有的身份把默认项目改成没权限的受限项目：照旧被拒，改设置不会顺带进名单', async () => {
    const plain = bridge.createAgent('Plain', undefined, false, { defaultWorkspace: 'none' })
    const before = allMembers()
    await expect(bridge.updateAgent(plain.id, { defaultWorkspace: wsB })).rejects.toThrow('默认项目只能选')
    // updateAgent 不认 joinWorkspace：多传也没用
    await expect(bridge.updateAgent(plain.id, { defaultWorkspace: wsB, joinWorkspace: wsB } as never)).rejects.toThrow('默认项目只能选')
    expect(bridge.getState().agents.find((a) => a.id === plain.id)?.defaultWorkspace).toBe('none')
    expect(allMembers()).toEqual(before)
  })

  it('大厅、对所有 AI 开放的项目：和原来一样建，不造名单、不动别的名单', () => {
    const before = allMembers()
    const lobby = bridge.createAgent('Lobby', undefined, false, { defaultWorkspace: 'none' })
    const open = bridge.createAgent('Open', undefined, false, { defaultWorkspace: wsA })
    // 界面当时以为它受限、提交时它已经对所有 AI 开放：不用加入，也不能给它造一份名单把它变成受限的
    const openJoin = bridge.createAgent('OpenJoin', undefined, false, { defaultWorkspace: wsA, joinWorkspace: wsA })
    expect([lobby.defaultWorkspace, open.defaultWorkspace, openJoin.defaultWorkspace]).toEqual(['none', wsA, wsA])
    expect(allMembers()).toEqual(before)
    expect(membersOf(wsA)).toBeUndefined()
    for (const a of [lobby, open, openJoin]) expect(agentCanAccess(a, stateWs(wsB))).toBe(false)
  })
})

describe('目标无效或落盘失败：身份不留，名单回到原样', () => {
  it('加入的不是默认项目、项目不存在、整台电脑、默认是大厅：都不建', () => {
    const before = allMembers()
    const n = bridge.getState().agents.length
    const machine = (bridge.getState().workspaces ?? []).find((w) => w.kind === 'machine')
    expect(machine).toBeDefined()
    const bad: { defaultWorkspace?: string; joinWorkspace: string }[] = [
      { defaultWorkspace: wsA, joinWorkspace: wsB },
      { defaultWorkspace: wsC, joinWorkspace: wsB },
      { defaultWorkspace: 'none', joinWorkspace: wsB },
      { joinWorkspace: wsB },
      { defaultWorkspace: 'w_0000nope', joinWorkspace: 'w_0000nope' },
      { defaultWorkspace: machine!.id, joinWorkspace: machine!.id }
    ]
    for (const extra of bad) expect(() => bridge.createAgent('Bad', undefined, true, extra), JSON.stringify(extra)).toThrow(/默认项目|不在列表里/)
    expect(bridge.getState().agents.length).toBe(n)
    expect(disk().agents.some((a) => a.name === 'Bad')).toBe(false)
    expect(allMembers()).toEqual(before)
  })

  it('提交前项目被移出列表：按提交这一刻的真实项目查，不建', async () => {
    const before = [membersOf(wsA), membersOf(wsC)]
    await bridge.removeWorkspace(wsB)
    expect(() => bridge.createAgent('Gone', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB })).toThrow(/不在列表里/)
    expect(agentNames()).not.toContain('Gone')
    expect([membersOf(wsA), membersOf(wsC)]).toEqual(before)
  })

  it('落盘顺序：入场记录、值守依据在前，配置那一次改名在最后；在那之前磁盘上没有这个身份、也没有这份权限', () => {
    const order: string[] = []
    const early: { file: string; hasAgent: boolean; members: string[] | undefined }[] = []
    const orig = fs.renameSync.bind(fs)
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      const file = path.basename(String(newP))
      order.push(file)
      // 配置以外的每一次落盘：看这一刻磁盘上的配置
      if (file !== 'config.json') early.push({ file, hasAgent: disk().agents.some((a) => a.name === 'Ordered'), members: diskMembers(wsB) })
      return orig(oldP, newP)
    })
    const a = bridge.createAgent('Ordered', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB, duty: true })
    spy.mockRestore()
    expect(order).toContain('entries.json')
    expect(order).toContain('post_facts.json')
    // 配置只写一次，而且是最后一次落盘
    expect(order.filter((f) => f === 'config.json')).toEqual(['config.json'])
    expect(order[order.length - 1]).toBe('config.json')
    expect(early.length).toBeGreaterThan(0)
    for (const e of early) expect(e, e.file).toMatchObject({ hasAgent: false, members: [other.id] })
    // 发布以后才有
    expect(disk().agents.some((x) => x.id === a.id)).toBe(true)
    expect(diskMembers(wsB)).toEqual([other.id, a.id])
  })

  it('配置写不成（这时入场记录和值守依据已经写过）：不授权，写过的依据清掉；重开工作台也没有这个身份', async () => {
    const before = allMembers()
    const basisBefore = basis()
    const spy = failRename('config.json')
    expect(() => bridge.createAgent('CfgFail', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB, duty: true })).toThrow(/config\.json|EIO/)
    spy.mockRestore()
    expect(agentNames()).not.toContain('CfgFail')
    expect(disk().agents.some((a) => a.name === 'CfgFail')).toBe(false)
    expect(allMembers()).toEqual(before)
    expect(basis()).toEqual(basisBefore)
    // 配置没卡在「正在准备新身份」上：之后照常能保存、能再建
    const next = bridge.createAgent('AfterFail', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB })
    expect(membersOf(wsB)).toEqual([other.id, next.id])

    await bridge.stop()
    bridge = new Bridge({ dataDir, workspaceRoot: path.join(base, 'proj-a'), port: 0, userSkillsDir: path.join(base, 'user-skills') })
    await bridge.start()
    expect(agentNames()).not.toContain('CfgFail')
    expect(agentNames()).toContain('AfterFail')
    expect(membersOf(wsB)).toEqual([other.id, next.id])
  })

  it('准备新身份的那一段里，别的配置保存插不进来；放弃以后配置和原来一样', () => {
    const before = allMembers()
    const s = bridge.config.stageAgentJoin('Staged', undefined, false, { defaultWorkspace: wsB }, wsB)
    // 内存里先有了，磁盘上没有
    expect(membersOf(wsB)).toEqual([other.id, s.agent.id])
    expect(diskMembers(wsB)).toEqual([other.id])
    expect(disk().agents.some((a) => a.name === 'Staged')).toBe(false)
    expect(() => bridge.config.update({})).toThrow(/正在准备一个新身份/)
    expect(() => bridge.config.stageAgentJoin('Second', undefined, false, undefined, wsB)).toThrow(/还没建完/)
    s.discard()
    expect(agentNames()).not.toContain('Staged')
    expect(allMembers()).toEqual(before)
    // 放弃以后不能再发布
    expect(() => s.publish()).toThrow(/已经放弃/)
    expect(allMembers()).toEqual(before)
    bridge.config.update({})
    expect(disk().agents.some((a) => a.name === 'Staged')).toBe(false)
  })

  it('项目还在列表里，但目录此刻不在了（或者那个位置成了文件）：不授权，不建', () => {
    const before = allMembers()
    const basisBefore = basis()
    const root = path.join(base, 'proj-b')
    fs.rmSync(root, { recursive: true, force: true })
    expect(stateWs(wsB)).toBeDefined()
    expect(() => bridge.createAgent('NoDir', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB })).toThrow(/目录现在打不开/)
    fs.writeFileSync(root, 'not a directory')
    expect(() => bridge.createAgent('NoDir', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB, duty: true })).toThrow(/目录现在打不开/)
    expect(agentNames()).not.toContain('NoDir')
    expect(disk().agents.some((a) => a.name === 'NoDir')).toBe(false)
    expect(allMembers()).toEqual(before)
    expect(basis()).toEqual(basisBefore)
    // 目录回来以后可以加入
    fs.rmSync(root, { force: true })
    fs.mkdirSync(root)
    const a = bridge.createAgent('DirBack', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB })
    expect(membersOf(wsB)).toEqual([other.id, a.id])
  })

  it('入场记录写不成：身份不留，名单回到只有原来的人；之后再建一次，名单里没有上次的残留', async () => {
    const oc = await connect(other.token)
    expect((await call(oc, 'read_file', { path: 'b.txt', workspace: wsB })).isError).toBe(false)
    const before = allMembers()
    const basisBefore = basis()
    const spy = failRename('entries.json')
    expect(() => bridge.createAgent('EntryFail', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB, duty: true })).toThrow(/entries\.json|EIO/)
    spy.mockRestore()
    expect(agentNames()).not.toContain('EntryFail')
    expect(disk().agents.some((a) => a.name === 'EntryFail')).toBe(false)
    expect(allMembers()).toEqual(before)
    expect(basis()).toEqual(basisBefore)
    // 原有成员不受影响
    expect((await call(oc, 'read_file', { path: 'b.txt', workspace: wsB })).isError).toBe(false)

    const again = bridge.createAgent('Again', undefined, false, { defaultWorkspace: wsB, joinWorkspace: wsB })
    expect(membersOf(wsB)).toEqual([other.id, again.id])
    expect(diskMembers(wsB)).toEqual([other.id, again.id])
  })
})

describe('远端查看（手机 / 平板）：不能「创建并加入」，普通新建照常', () => {
  it('remoteCallRefusal：只拦带 joinWorkspace 的 agent:create', () => {
    expect(remoteCallRefusal('agent:create', ['A', undefined, false, { defaultWorkspace: 'w_1', joinWorkspace: 'w_1' }])).toContain('REMOTE_UNAVAILABLE')
    // 不是字符串也拦：不靠后面的处理函数恰好把它丢掉
    expect(remoteCallRefusal('agent:create', ['A', undefined, false, { joinWorkspace: ['w_1'] }])).toContain('REMOTE_UNAVAILABLE')
    for (const args of [['A'], ['A', undefined, false], ['A', undefined, false, undefined], ['A', undefined, false, { defaultWorkspace: 'none', duty: true }], ['A', undefined, false, { defaultWorkspace: 'w_1', joinWorkspace: '' }]]) {
      expect(remoteCallRefusal('agent:create', args), JSON.stringify(args)).toBeUndefined()
    }
    expect(remoteCallRefusal('agent:update', ['id', { joinWorkspace: 'w_1' }])).toBeUndefined()
    expect(remoteCallRefusal('workspace:list', [])).toBeUndefined()
  })

  it('远端会话 POST /rv-api/invoke：带 joinWorkspace 被拒，身份没建、名单没动；不带的照常建成', async () => {
    const tmpStatic = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-join-rv-'))
    fs.writeFileSync(path.join(tmpStatic, 'index.html'), '<html></html>')
    // 和 src/main/index.ts 里远端入口同一个守卫；放行以后落到真实的 createAgent 上
    const rv = new RemoteViewServer({
      staticRoot: tmpStatic,
      invoke: (channel, args) => {
        const refusal = remoteCallRefusal(channel, args)
        if (refusal) throw new Error(refusal)
        if (channel !== 'agent:create') throw new Error(`unexpected ${channel}`)
        const [name, , , extra] = args as [string, unknown, unknown, { defaultWorkspace?: string; joinWorkspace?: string } | undefined]
        return bridge.createAgent(name, undefined, false, extra)
      },
      send: () => {}
    })
    try {
      const info = await rv.start()
      const origin = `http://127.0.0.1:${info.port}`
      const entryRes = await fetch(origin + info.entryPath!, { redirect: 'manual' })
      const cookie = entryRes.headers.get('set-cookie')?.split(';')[0] ?? ''
      const headers = { 'content-type': 'application/json', 'x-wb-remote': '1', cookie }
      const invoke = async (args: unknown[]): Promise<{ ok: boolean; error?: string; result?: { id: string } }> =>
        (await (await fetch(`${origin}/rv-api/invoke`, { method: 'POST', headers, body: JSON.stringify({ channel: 'agent:create', args }) })).json()) as { ok: boolean; error?: string; result?: { id: string } }

      const before = allMembers()
      const refused = await invoke(['RemoteJoin', null, false, { defaultWorkspace: wsB, joinWorkspace: wsB }])
      expect(refused.ok).toBe(false)
      expect(refused.error).toContain('REMOTE_UNAVAILABLE')
      expect(agentNames()).not.toContain('RemoteJoin')
      expect(allMembers()).toEqual(before)

      // 远端原来就能做的普通新建不受影响
      const plain = await invoke(['RemotePlain', null, false, { defaultWorkspace: 'none' }])
      expect(plain.ok).toBe(true)
      expect(agentNames()).toContain('RemotePlain')
      expect(allMembers()).toEqual(before)
    } finally {
      await rv.stop().catch(() => {})
      fs.rmSync(tmpStatic, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})

describe('默认项目下拉里列哪些项目', () => {
  const list = [
    { id: 'w_open', name: '开放' },
    { id: 'w_mine', name: '有我', members: ['me', 'x'] },
    { id: 'w_theirs', name: '没我', members: ['x'] },
    { id: 'w_empty', name: '空名单', members: [] as string[] },
    { id: 'machine', name: '整台电脑', kind: 'machine' as const }
  ]

  it('新建表单（offerRestricted）：列全普通项目，受限的标出来；不含整台电脑', () => {
    expect(defaultWorkspaceChoices(list, undefined, { offerRestricted: true })).toEqual([
      { id: 'w_open', name: '开放', needsJoin: false },
      { id: 'w_mine', name: '有我', needsJoin: true },
      { id: 'w_theirs', name: '没我', needsJoin: true },
      { id: 'w_empty', name: '空名单', needsJoin: true }
    ])
  })

  it('新建表单：受限项目的目录找不到，列出来但标成不能选；对所有 AI 开放的项目不受这个影响', () => {
    const views = [
      { id: 'w_open', name: '开放', exists: false },
      { id: 'w_ok', name: '在', members: ['x'], exists: true },
      { id: 'w_lost', name: '丢了', members: ['x'], exists: false }
    ]
    expect(defaultWorkspaceChoices(views, undefined, { offerRestricted: true })).toEqual([
      { id: 'w_open', name: '开放', needsJoin: false },
      { id: 'w_ok', name: '在', needsJoin: true },
      { id: 'w_lost', name: '丢了', needsJoin: true, unavailable: true }
    ])
  })

  it('别处新建（没开 offerRestricted）和已有身份：和原来一样，只列对它开放的', () => {
    expect(defaultWorkspaceChoices(list).map((w) => w.id)).toEqual(['w_open'])
    expect(defaultWorkspaceChoices(list, 'me')).toEqual([
      { id: 'w_open', name: '开放', needsJoin: false },
      { id: 'w_mine', name: '有我', needsJoin: false }
    ])
    // 已有身份不会因为 offerRestricted 多出没权限的项目
    expect(defaultWorkspaceChoices(list, 'me', { offerRestricted: true }).map((w) => w.id)).toEqual(['w_open', 'w_mine'])
    expect(defaultWorkspaceChoices(undefined)).toEqual([])
  })

  it('joinTargetOf：只有选中受限的普通项目才要「创建并加入」', () => {
    expect(joinTargetOf(list, 'w_theirs')).toEqual({ id: 'w_theirs', name: '没我' })
    expect(joinTargetOf(list, 'w_empty')).toEqual({ id: 'w_empty', name: '空名单' })
    for (const v of ['w_open', 'none', '', undefined, 'w_gone', 'machine']) expect(joinTargetOf(list, v), String(v)).toBeUndefined()
  })
})
