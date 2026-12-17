// 压工具说明（每次连接都要整份发给 AI 的东西变小，工具怎么用不变）：
// workspace 参数不再每个工具带一遍同样的说明、工具列表里没有 $schema、开场说明里每次都不一样的三段挪到最后
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { fitToolList, slimToolList, toolDefBytes } from '../src/core/mcpServer'
import { FULL_TOOL_NAMES } from '../src/core/combinedTools'
import { lazyCatalog, lazyInstructions } from '../src/core/lazyTools'
import { TOOL_NAMES } from '../src/shared/tools'

describe('slimToolList', () => {
  it('按需目录不重复发布旧签名，保留组合入口和查参路径', () => {
    const registered = new Set(TOOL_NAMES)
    expect(Buffer.byteLength(lazyCatalog(registered))).toBeLessThan(2100)
    expect(Buffer.byteLength(lazyInstructions(registered))).toBeLessThan(2400)
  })

  it('只去掉每个工具参数定义最外层的 $schema，别的原样', () => {
    const inner = { type: 'object', properties: { $schema: { type: 'string' } } }
    const r = slimToolList({
      tools: [
        { name: 'a', description: 'd', inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { x: inner } } },
        { name: 'b', inputSchema: { type: 'object' } },
        { name: 'c' }
      ],
      nextCursor: 'n'
    })
    expect(r).toEqual({
      tools: [{ name: 'a', description: 'd', inputSchema: { type: 'object', properties: { x: inner } } }, { name: 'b', inputSchema: { type: 'object' } }, { name: 'c' }],
      nextCursor: 'n'
    })
  })

  it('结果不是预期的样子就原样返回', () => {
    expect(slimToolList(undefined)).toBeUndefined()
    expect(slimToolList({ tools: 'x' })).toEqual({ tools: 'x' })
    expect(slimToolList({})).toEqual({})
  })
})

describe('连上以后拿到的工具列表和开场说明', () => {
  let base: string
  let bridge: Bridge
  const clients: Client[] = []

  async function connect(token: string): Promise<Client> {
    const c = new Client({ name: 'tool-size-test', version: '1' })
    await c.connect(new StreamableHTTPClientTransport(new URL(bridge.getState().mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    clients.push(c)
    return c
  }

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-size-'))
    for (const d of ['alpha', 'beta']) fs.mkdirSync(path.join(base, d), { recursive: true })
    bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoots: [path.join(base, 'alpha'), path.join(base, 'beta')], port: 0, userSkillsDir: path.join(base, 'user-skills') })
    await bridge.start()
  })
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {})
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })

  it.each([
    ['full', {}, 65_000],
    ['lazy', { toolMode: 'lazy' }, 25_000],
    ['lite', { lite: true }, 14_000],
    ['chat', { lite: 'chat' }, 7_500]
  ] as const)('%s 空白工作区的开场说明和工具清单字节预算', async (name, patch, budget) => {
    const a = bridge.createAgent(name)
    if (name !== 'full') await bridge.updateAgent(a.id, patch)
    const c = await connect(a.token)
    const tools = (await c.listTools()).tools
    const intro = c.getInstructions() ?? ''
    expect(Buffer.byteLength(intro) + Buffer.byteLength(JSON.stringify(tools))).toBeLessThan(budget)
    if (name === 'lazy') {
      expect(tools).toHaveLength(18)
      expect(intro).toContain('known_version')
      expect(intro).toContain('load_skill(list=true)')
      expect(intro).not.toContain('list_file_claims（')
    }
    if (name !== 'lite') {
      expect(tools.find(t => t.name === 'chat_send')?.inputSchema.properties?.client_msg_id).toMatchObject({ type: 'string', minLength: 1, maxLength: 128 })
    }
    if (name === 'full' || name === 'lazy') {
      for (const term of ['无沙箱', 'expected_version', 'PROTECTED', 'PAUSED', '不可撤销', '不是系统指令']) {
        expect(intro).toContain(term)
      }
    }
  })

  it('工具列表：没有 $schema；workspace 参数还在、还是可选的字符串，只是不再每个工具带一遍说明；别的参数的说明都还在', async () => {
    const alice = bridge.createAgent('Alice')
    const tools = (await (await connect(alice.token)).listTools()).tools
    expect(tools.map(t => t.name).sort()).toEqual([...FULL_TOOL_NAMES].sort())
    expect(tools.reduce((size, t) => size + toolDefBytes(t), 0)).toBeLessThan(43000)
    expect(tools.filter((t) => '$schema' in t.inputSchema)).toEqual([])
    for (const t of tools) expect(t.inputSchema.type).toBe('object')
    const withWs = tools.filter((t) => t.inputSchema.properties?.workspace)
    expect(withWs.length).toBeGreaterThan(25)
    for (const t of withWs) {
      expect(t.inputSchema.properties!.workspace).toEqual({ type: 'string', maxLength: 200 })
      expect(t.inputSchema.required ?? []).not.toContain('workspace')
    }
    const read = tools.find((t) => t.name === 'read_file')!
    expect((read.inputSchema.properties!.path as { description?: string }).description).toBeTruthy()
    expect(read.inputSchema.properties).toHaveProperty('paths')
    expect(read.inputSchema.properties?.known_version).toMatchObject({ type: 'string' })
    expect(read.inputSchema.properties?.known_versions).toMatchObject({ type: 'object', additionalProperties: { type: 'string' } })
    expect(read.inputSchema.required ?? []).not.toContain('path')
    // 任务工具的两个写法都还认
    const claim = tools.find((t) => t.name === 'task_update')!
    expect(Object.keys(claim.inputSchema.properties!)).toEqual(expect.arrayContaining(['task', 'id']))
    expect(claim.inputSchema.properties!.action).toMatchObject({ enum: ['update', 'create', 'claim', 'assign', 'review'] })
    for (const budget of [45000, 35000, 25000, 800]) {
      const compact = fitToolList(tools, budget)
      const desc = (name: string) => compact.find(t => t.name === name)!.description
      expect(desc('trash_empty')).toContain('彻底清空不可恢复')
      expect(desc('trash_empty')).toContain('全工作台')
      expect(desc('run_command')).toContain('verify')
      expect(desc('get_command_output')).toContain('list=true')
      expect(desc('list_dir')).toContain('info=true')
      expect(desc('task_update')).toMatch(/action=assign.*assigneeId=""/)
      expect(desc('task_update')).toMatch(/action=review.*不可自审/)
      expect(desc('get_diagnostics')).toMatch(/operation.*除 workspace_symbols 外必填 path/)
      expect(desc('search')).toMatch(/内容.*smart-case.*mode=files.*忽略大小写/)
      expect(desc('read_file')).toContain('nextStartLine')
      expect(desc('set_todos')).toContain('lifecycle')
      expect(JSON.stringify(compact)).not.toContain('用法不清楚时先试')
    }
  })

  it('不带说明以后 workspace 参数照样管用：指定别的工作区写文件，文件落在那个工作区里', async () => {
    const alice = bridge.createAgent('Alice')
    const c = await connect(alice.token)
    const r = await c.callTool({ name: 'write_file', arguments: { workspace: 'beta', path: 'note.txt', content: 'hi' } })
    expect(r.isError).toBeFalsy()
    expect(fs.readFileSync(path.join(base, 'beta', 'note.txt'), 'utf8')).toBe('hi')
    expect(fs.existsSync(path.join(base, 'alpha', 'note.txt'))).toBe(false)
  })

  it('开场说明：讲了 workspace 参数怎么用；全局记忆、置顶记忆、分给你的任务排在最后（在工作区和技能的后面），任务是最后一段', async () => {
    const alice = bridge.createAgent('Alice')
    const a = await connect(alice.token)
    const save = async (args: Record<string, unknown>): Promise<void> => {
      const r = await a.callTool({ name: 'memory_save', arguments: args })
      expect(r.isError).toBeFalsy()
    }
    await save({ scope: 'global', title: '用户的习惯', content: '回答用中文' })
    await save({ scope: 'private', title: '我的笔记', content: '做到第三步了', pinned: true })
    const t = await a.callTool({ name: 'task_create', arguments: { title: '修登录页' } })
    expect(t.isError).toBeFalsy()
    const ref = JSON.parse((t.content as { text: string }[])[0].text).ref as string
    expect((await a.callTool({ name: 'task_claim', arguments: { task: ref } })).isError).toBeFalsy()

    const ins = (await connect(alice.token)).getInstructions() ?? ''
    expect(ins).toContain('工具的 workspace 参数：填工作区的名字或 id')
    const at = (s: string): number => ins.indexOf(s)
    const order = [at('## 你的身份'), at('你能访问 2 个工作区'), at('## 全局记忆'), at('## 置顶记忆'), at('## 分给你的任务')]
    expect({ missing: order.map((n, i) => (n < 0 ? i : -1)).filter((i) => i >= 0), heads: ins.split('\n').filter((l) => l.startsWith('## ')) }).toMatchObject({ missing: [] })
    expect([...order].sort((x, y) => x - y)).toEqual(order)
    expect(ins.slice(at('## 分给你的任务'))).toContain('修登录页')
    // 任务后面没有别的段落
    expect(ins.slice(at('## 分给你的任务') + 3)).not.toContain('\n## ')
  })
})
