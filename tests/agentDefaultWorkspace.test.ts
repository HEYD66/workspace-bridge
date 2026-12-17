// 身份的默认项目（T-48）：没设 = 原有语义（握手时取界面当前项目）；'none' = 大厅，不选项目；工作区 id = 选定的项目。
// 没有默认项目时：要用项目的工具不传 workspace 就在动手之前拒绝（NO_WORKSPACE，带有权的候选），全局 / 个人记忆、群聊、whoami 照常。
// 另有值守开关、固定大厅的保存校验。真实 Bridge + 真实 MCP 客户端，每个用例一个干净的数据目录
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import type { Agent } from '../src/core/types'

let base: string
let rootA: string
let rootB: string
let bridge: Bridge
let url: string
let wsA: string
let wsB: string
const clients: Client[] = []

interface Result {
  isError: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any
  notices: string[]
}

async function connect(token: string): Promise<Client> {
  const c = new Client({ name: 'default-ws-test', version: '1.0.0' })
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
  return { isError: Boolean(r.isError), data, notices: texts.filter((t) => t.startsWith('【通知】') || t.startsWith('【提示】')) }
}

const code = (r: Result): string => (r.isError ? (typeof r.data === 'object' ? r.data.error : 'SDK_ERROR') : 'OK')
const NONE = { defaultWorkspace: 'none' }

/** 两个项目根目录下面，除了 .bridge 之类的数据目录以外的文件 */
const filesIn = (root: string): string[] => fs.readdirSync(root).filter((n) => !n.startsWith('.')).sort()

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-defws-'))
  rootA = path.join(base, 'proj-a')
  rootB = path.join(base, 'proj-b')
  fs.mkdirSync(rootA, { recursive: true })
  fs.mkdirSync(rootB, { recursive: true })
  fs.writeFileSync(path.join(rootA, 'a.txt'), 'in a\n')
  fs.writeFileSync(path.join(rootB, 'b.txt'), 'in b\n')
  bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoot: rootA, port: 0, userSkillsDir: path.join(base, 'user-skills') })
  await bridge.start()
  await bridge.addWorkspace(rootB)
  const list = bridge.getState().workspaces ?? []
  wsA = list.find((w) => w.root === rootA)!.id
  wsB = list.find((w) => w.root === rootB)!.id
  bridge.setActiveWorkspace(wsA)
  url = bridge.getState().mcpUrl
})

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await bridge.stop()
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

describe('没设默认项目的身份：原有语义不变', () => {
  it('不写这个字段；握手时取界面当前项目，之后界面换了项目它也不跟着跳', async () => {
    const old = bridge.createAgent('Old')
    expect(old).not.toHaveProperty('defaultWorkspace')
    const c = await connect(old.token)
    const me = (await call(c, 'whoami')).data
    expect(me.defaultWorkspace?.id).toBe(wsA)
    expect(me).not.toHaveProperty('openTasksNote')
    expect(c.getInstructions()).toContain('默认是「proj-a」')
    bridge.setActiveWorkspace(wsB)
    const dir = (await call(c, 'list_dir')).data
    expect(dir.entries.map((e: { name: string }) => e.name)).toContain('a.txt')
    expect((await call(c, 'whoami')).data.defaultWorkspace.id).toBe(wsA)
  })
})

describe("大厅（defaultWorkspace: 'none'）", () => {
  let agent: Agent
  let c: Client
  beforeEach(async () => {
    agent = bridge.createAgent('New', undefined, false, NONE)
    c = await connect(agent.token)
  })

  it('存下来的是 none；whoami 的 defaultWorkspace 是 null、列表里没有哪一项是默认，openTasks 注明没有统计', async () => {
    expect(agent.defaultWorkspace).toBe('none')
    const me = (await call(c, 'whoami')).data
    expect(me.defaultWorkspace).toBeNull()
    expect(me.workspace).toBe('大厅（没选项目）')
    expect(me.workspaces.map((w: { default: boolean }) => w.default)).toEqual([false, false])
    expect(me.openTasks).toBe(0)
    expect(me.openTasksNote).toContain('没有统计')
    const list = (await call(c, 'list_workspaces')).data
    expect(list.map((w: { name: string; default: boolean }) => `${w.name}:${w.default}`)).toEqual(['proj-a:false', 'proj-b:false'])
  })

  it('要用项目的工具不传 workspace：NO_WORKSPACE，只列有权的候选，什么都没落盘', async () => {
    // 第二个项目只给别人用：不能出现在候选里
    const other = bridge.createAgent('Other')
    await bridge.setWorkspaceMembers(wsB, [other.id])
    const before = [filesIn(rootA), filesIn(rootB)]
    const r = await call(c, 'write_file', { path: 'new.txt', content: 'x' })
    expect(code(r)).toBe('NO_WORKSPACE')
    expect(r.data.message).toContain('workspace 参数')
    expect(r.data.default_workspace).toBeNull()
    expect(r.data.workspaces).toEqual([{ id: wsA, name: 'proj-a' }])
    for (const [name, args] of [
      ['list_dir', {}],
      ['read_file', { path: 'a.txt' }],
      ['edit_file', { path: 'a.txt', edits: [{ old_string: 'in a', new_string: 'changed' }] }],
      ['delete', { path: 'a.txt' }],
      ['run_command', { command: 'echo hi > made-by-command.txt' }],
      ['task_create', { title: '不该建出来' }],
      ['task_list', {}],
      ['workspace_brief', {}],
      ['checkpoint_list', {}],
      ['claim_files', { paths: ['a.txt'] }],
      ['canvas_read', {}]
    ] as [string, Record<string, unknown>][]) {
      expect(`${name}:${code(await call(c, name, args))}`).toBe(`${name}:NO_WORKSPACE`)
    }
    expect([filesIn(rootA), filesIn(rootB)]).toEqual(before)
    expect(fs.readFileSync(path.join(rootA, 'a.txt'), 'utf8')).toBe('in a\n')
    // 两个任务板上都没有东西；命令一条都没起
    expect((await call(c, 'task_list', { workspace: 'proj-a' })).data).toEqual([])
    expect((await call(c, 'list_commands')).data.commands).toEqual([])
    // 传了但没权限的项目：WORKSPACE_FORBIDDEN，不兜底到别处
    expect(code(await call(c, 'list_dir', { workspace: 'proj-b' }))).toBe('WORKSPACE_FORBIDDEN')
  })

  it('显式传有权的项目：照常能用', async () => {
    expect(code(await call(c, 'write_file', { path: 'new.txt', content: 'x', workspace: 'proj-b' }))).toBe('OK')
    expect(fs.readFileSync(path.join(rootB, 'new.txt'), 'utf8')).toBe('x')
    expect(fs.existsSync(path.join(rootA, 'new.txt'))).toBe(false)
    const t = (await call(c, 'task_create', { title: '在 a 里', workspace: wsA })).data
    expect(t.ref).toBe('T-1')
    expect((await call(c, 'task_list', { workspace: wsA })).data.map((x: { ref: string }) => x.ref)).toEqual(['T-1'])
    expect((await call(c, 'task_list', { workspace: 'proj-b' })).data).toEqual([])
  })

  it('全局和个人记忆不用项目；项目里的记忆没有项目就拒绝，不替它挑一个项目存', async () => {
    const g = await call(c, 'memory_save', { scope: 'global', title: '全局约定', content: '所有项目都适用' })
    expect(code(g)).toBe('OK')
    const p = await call(c, 'memory_save', { scope: 'personal', title: '我的笔记', content: '只有我看' })
    expect(code(p)).toBe('OK')
    expect((await call(c, 'memory_read', { id: g.data.id })).data.title).toBe('全局约定')
    const found = await call(c, 'memory_search', {})
    expect(code(found)).toBe('OK')
    expect(found.data.map((m: { title: string }) => m.title).sort()).toEqual(['全局约定', '我的笔记'])
    expect(found.notices.join('')).toContain('只搜了全局和个人记忆')
    // 新建默认是 shared（项目里的）：没有项目，拒绝
    expect(code(await call(c, 'memory_save', { title: '项目约定', content: 'x' }))).toBe('NO_WORKSPACE')
    expect(code(await call(c, 'memory_search', { scope: 'shared' }))).toBe('NO_WORKSPACE')
    expect(code(await call(c, 'memory_search', { task: 'T-1' }))).toBe('NO_WORKSPACE')
    // 传了项目就照常
    const s = await call(c, 'memory_save', { title: '项目约定', content: 'x', workspace: 'proj-a' })
    expect(code(s)).toBe('OK')
    expect(code(await call(c, 'memory_read', { id: s.data.id }))).toBe('NO_WORKSPACE')
    expect((await call(c, 'memory_read', { id: s.data.id, workspace: 'proj-a' })).data.title).toBe('项目约定')
    expect(code(await call(c, 'memory_delete', { id: s.data.id }))).toBe('NO_WORKSPACE')
    expect(code(await call(c, 'memory_delete', { id: p.data.id }))).toBe('OK')
  })

  it('群聊不传频道发大厅；任务编号当频道不跨项目猜', async () => {
    const m = (await call(c, 'chat_send', { text: '报到' })).data
    expect(m.channel).toBe('general')
    const r = await call(c, 'chat_send', { text: 'x', channel: 'T-1' })
    expect(code(r)).toBe('NOT_FOUND')
    expect(r.data.message).toContain('你没有默认项目')
  })

  it('握手说明里的工作区列表没有哪一项标成默认', async () => {
    expect(c.getInstructions()).not.toContain('【默认】')
  })
})

describe('选定了一个项目', () => {
  it('不传 workspace 就用它，不管界面开着哪个；它失权或被移除就报错，不退到别的项目', async () => {
    const agent = bridge.createAgent('Pinned', undefined, false, { defaultWorkspace: wsB })
    const c = await connect(agent.token)
    expect((await call(c, 'whoami')).data.defaultWorkspace.id).toBe(wsB)
    const dir = (await call(c, 'list_dir')).data
    expect(dir.entries.map((e: { name: string }) => e.name)).toContain('b.txt')
    expect((await call(c, 'chat_send', { text: '在 b 的群里' })).data.channel).toBe(`ws:${wsB}`)

    // 失权：这个项目只给别人了
    const other = bridge.createAgent('Other')
    await bridge.setWorkspaceMembers(wsB, [other.id])
    const r = await call(c, 'list_dir')
    expect(code(r)).toBe('NO_WORKSPACE')
    expect(r.data.message).toContain('现在用不了')
    expect(r.data.message).toContain('没有退到别的项目')
    // 已经没权了：报给它的话里不带那个项目的名字和 id
    expect(r.data.message).not.toContain('proj-b')
    expect(JSON.stringify(r.data)).not.toContain(wsB)
    expect(r.data.default_workspace_unavailable).toBe(true)
    expect(r.data.workspaces).toEqual([{ id: wsA, name: 'proj-a' }])
    expect((await call(c, 'whoami')).data.defaultWorkspace).toBeNull()
    expect((await call(c, 'chat_send', { text: '现在只能发大厅' })).data.channel).toBe('general')
    // 显式指定别的有权项目照常
    expect(code(await call(c, 'list_dir', { workspace: wsA }))).toBe('OK')

    // 重新开放后又能用，不用重连
    await bridge.setWorkspaceMembers(wsB, null)
    expect(code(await call(c, 'list_dir'))).toBe('OK')

    // 被移除
    await bridge.removeWorkspace(wsB)
    const c2 = await connect(agent.token)
    const gone = await call(c2, 'list_dir')
    expect(code(gone)).toBe('NO_WORKSPACE')
    expect(gone.data.message).toContain('已经被移除')
    expect(gone.data.message).not.toContain('proj-b')
  })

  it('选定的项目目录暂时不在：whoami、不传频道的发言、报错都按大厅算；绑定留着，目录回来接着认', async () => {
    const agent = bridge.createAgent('Pinned', undefined, false, { defaultWorkspace: wsB })
    const c = await connect(agent.token)
    expect((await call(c, 'whoami')).data.defaultWorkspace.id).toBe(wsB)
    const away = `${rootB}-moved`
    fs.renameSync(rootB, away)
    try {
      const me = (await call(c, 'whoami')).data
      expect(me.defaultWorkspace).toBeNull()
      expect(me.workspace).toBe('大厅（没选项目）')
      expect(me.workspaces.map((w: { name: string; default: boolean }) => `${w.name}:${w.default}`)).toEqual(['proj-a:false', 'proj-b:false'])
      const r = await call(c, 'list_dir')
      expect(code(r)).toBe('NO_WORKSPACE')
      // 它还有权用这个项目，只是目录不在：可以说是哪个
      expect(r.data.message).toContain('「proj-b」现在用不了（它的目录不在了）')
      expect(r.data.message).toContain('没有退到别的项目')
      expect(r.data.default_workspace).toBeNull()
      expect(r.data.workspaces).toEqual([{ id: wsA, name: 'proj-a' }])
      expect((await call(c, 'chat_send', { text: '目录不在时发大厅' })).data.channel).toBe('general')
      // 配置里的绑定没被清掉
      expect(bridge.getState().agents.find((a) => a.id === agent.id)!.defaultWorkspace).toBe(wsB)
    } finally {
      fs.renameSync(away, rootB)
    }
    // 目录回来：同一条连接接着认原来的绑定
    expect((await call(c, 'whoami')).data.defaultWorkspace.id).toBe(wsB)
    expect((await call(c, 'list_dir')).data.entries.map((e: { name: string }) => e.name)).toContain('b.txt')
    expect((await call(c, 'chat_send', { text: '回来了' })).data.channel).toBe(`ws:${wsB}`)
  })
})

describe('只群聊档', () => {
  it('看得见两个项目、身份设在大厅：whoami 不把第一个项目说成默认，不传频道的发言去大厅', async () => {
    const agent = bridge.createAgent('ChatOnly', undefined, false, NONE)
    await bridge.updateAgent(agent.id, { lite: 'chat' })
    const c = await connect(agent.token)
    const me = (await call(c, 'whoami')).data
    expect(me.tier).toBe('chat')
    expect(me.workspace).toBe('大厅')
    expect(me.workspaces.map((w: { name: string; default: boolean }) => `${w.name}:${w.default}`)).toEqual(['proj-a:false', 'proj-b:false'])
    expect((await call(c, 'chat_send', { text: '只群聊档报到' })).data.channel).toBe('general')

    // 选定一个项目：标的是它，发言去它的群
    await bridge.updateAgent(agent.id, { defaultWorkspace: wsB })
    const pinned = (await call(c, 'whoami')).data
    expect(pinned.workspace).toBe('proj-b')
    expect(pinned.workspaces.map((w: { name: string; default: boolean }) => `${w.name}:${w.default}`)).toEqual(['proj-a:false', 'proj-b:true'])
    expect((await call(c, 'chat_send', { text: '在 b 的群' })).data.channel).toBe(`ws:${wsB}`)

    // 选定的项目失权：回到大厅，不拿剩下的第一个项目充数
    const other = bridge.createAgent('Other')
    await bridge.setWorkspaceMembers(wsB, [other.id])
    const lost = (await call(c, 'whoami')).data
    expect(lost.workspace).toBe('大厅')
    expect(lost.workspaces).toEqual([{ id: wsA, name: 'proj-a', default: false }])
    expect((await call(c, 'chat_send', { text: '失权后' })).data.channel).toBe('general')
  })

  it('对照：没设默认项目的只群聊身份照旧标界面当前项目', async () => {
    const agent = bridge.createAgent('ChatOld')
    await bridge.updateAgent(agent.id, { lite: 'chat' })
    const c = await connect(agent.token)
    const me = (await call(c, 'whoami')).data
    expect(me.workspace).toBe('proj-a')
    expect(me.workspaces.map((w: { name: string; default: boolean }) => `${w.name}:${w.default}`)).toEqual(['proj-a:true', 'proj-b:false'])
  })
})

describe('改设置', () => {
  it('默认项目只能是大厅或者对这个身份开放的项目；空字符串是去掉；改了不断开，给 AI 留一条通知', async () => {
    const agent = bridge.createAgent('A')
    const c = await connect(agent.token)
    expect(code(await call(c, 'list_dir'))).toBe('OK')
    await expect(bridge.updateAgent(agent.id, { defaultWorkspace: 'w_nope' })).rejects.toThrow('默认项目只能选')
    const machine = (bridge.getState().workspaces ?? []).find((w) => w.kind === 'machine')
    if (machine) await expect(bridge.updateAgent(agent.id, { defaultWorkspace: machine.id })).rejects.toThrow('默认项目只能选')
    const other = bridge.createAgent('Other')
    await bridge.setWorkspaceMembers(wsB, [other.id])
    await expect(bridge.updateAgent(agent.id, { defaultWorkspace: wsB })).rejects.toThrow('默认项目只能选')
    await bridge.setWorkspaceMembers(wsB, null)

    const a1 = await bridge.updateAgent(agent.id, { defaultWorkspace: 'none' })
    expect(a1.defaultWorkspace).toBe('none')
    // 同一条连接，下一次调用就按新设置来，并带着通知
    const r = await call(c, 'list_dir')
    expect(code(r)).toBe('NO_WORKSPACE')
    expect(r.notices.join('')).toContain('大厅（不选项目）')

    const a2 = await bridge.updateAgent(agent.id, { defaultWorkspace: wsB })
    expect(a2.defaultWorkspace).toBe(wsB)
    const dir = await call(c, 'list_dir')
    expect(dir.data.entries.map((e: { name: string }) => e.name)).toContain('b.txt')
    expect(dir.notices.join('')).toContain('「proj-b」')

    const a3 = await bridge.updateAgent(agent.id, { defaultWorkspace: '' })
    expect(a3).not.toHaveProperty('defaultWorkspace')
    // 去掉以后回到握手时定的那个
    expect((await call(c, 'list_dir')).data.entries.map((e: { name: string }) => e.name)).toContain('a.txt')
  })

  it('配置里认不得的默认项目按大厅算，不落回跟界面走；值守开关只认 true', async () => {
    const agent = bridge.createAgent('Odd')
    await bridge.stop()
    const file = path.join(base, 'data', 'config.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.agents = raw.agents.map((a: Agent) => (a.id === agent.id ? { ...a, defaultWorkspace: 5, duty: 'yes', dutyChannel: 7 } : a))
    fs.writeFileSync(file, JSON.stringify(raw))
    bridge = new Bridge({ dataDir: path.join(base, 'data'), port: 0, userSkillsDir: path.join(base, 'user-skills') })
    await bridge.start()
    url = bridge.getState().mcpUrl
    const back = bridge.getState().agents.find((a) => a.id === agent.id)!
    expect(back.defaultWorkspace).toBe('none')
    expect(back).not.toHaveProperty('duty')
    expect(back).not.toHaveProperty('dutyChannel')
    const c = await connect(back.token)
    expect(code(await call(c, 'list_dir'))).toBe('NO_WORKSPACE')
  })

  it('精简档没有默认项目：提示是英文的，握手说明里写明每次都要传', async () => {
    const agent = bridge.createAgent('Lite', undefined, false, NONE)
    await bridge.updateAgent(agent.id, { lite: true })
    const c = await connect(agent.token)
    expect(c.getInstructions()).toContain('No default workspace is set')
    const r = await call(c, 'list_dir')
    expect(code(r)).toBe('NO_WORKSPACE')
    expect(r.data.message).toMatch(/^This connection has no default workspace\. Pass the workspace argument/)
    expect(r.data.message).not.toMatch(/[\u4e00-\u9fff]/)
    expect(code(await call(c, 'list_dir', { workspace: 'proj-a' }))).toBe('OK')
  })
})

describe('报到地点固定大厅，与默认项目和实际参与名单无关', () => {
  it('开放/不存在/受限/被排除/归档：不能新存任何非大厅值；成员和默认项目原样', async () => {
    const a = bridge.createAgent('Duty', undefined, false, NONE)
    const other = bridge.createAgent('Other')
    const on = await bridge.updateAgent(a.id, { duty: true, dutyChannel: 'general' })
    expect([on.duty, on.dutyChannel]).toEqual([true, 'general'])
    await bridge.setWorkspaceMembers(wsB, [other.id])
    const th = bridge.createChatThread(wsA, { title: '只有 Other', participants: [other.id] })
    const c = await connect(a.token)
    for (const ch of [`ws:${wsA}`, `ws:${wsB}`, 'ws:w_nope', th.id]) {
      await expect(bridge.updateAgent(a.id, { dutyChannel: ch })).rejects.toThrow('值守报到只在大厅')
    }
    expect(bridge.chat.sitsOut(th.id, a.id)).toBe(true)
    expect(bridge.getState().workspaces.find((w) => w.id === wsB)?.members).toEqual([other.id])
    expect(code(await call(c, 'chat_read', { channel: `ws:${wsB}`, mark_read: false }))).not.toBe('OK')
    bridge.setChatParticipants(th.id, null)
    expect(bridge.chat.sitsOut(th.id, a.id)).toBe(false)
    await expect(bridge.updateAgent(a.id, { dutyChannel: th.id })).rejects.toThrow('大厅')
    bridge.archiveChatThread(th.id, true)
    await expect(bridge.updateAgent(a.id, { dutyChannel: th.id })).rejects.toThrow('大厅')
    expect(bridge.config.getAgent(a.id)?.defaultWorkspace).toBe('none')
    const off = await bridge.updateAgent(a.id, { duty: false, dutyChannel: '' })
    expect(off).not.toHaveProperty('duty')
    expect(off).not.toHaveProperty('dutyChannel')
  })

  it('新建不接受其它报到地点；只有大厅与未指定兼容，不影响默认项目', () => {
    const other = bridge.createAgent('Other')
    const th = bridge.createChatThread(wsA, { title: '挑了人', participants: [other.id] })
    for (const ch of [th.id, `ws:${wsA}`]) {
      expect(() => bridge.createAgent('X', undefined, false, { ...NONE, duty: true, dutyChannel: ch })).toThrow('大厅')
    }
    expect(bridge.getState().agents.map((a) => a.name)).not.toContain('X')
    const ok = bridge.createAgent('Y', undefined, false, { defaultWorkspace: wsA, duty: true, dutyChannel: 'general' })
    expect([ok.defaultWorkspace, ok.duty, ok.dutyChannel]).toEqual([wsA, true, 'general'])
  })
})
