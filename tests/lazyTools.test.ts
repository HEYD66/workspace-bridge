// 工具按需加载（Agent.toolMode = 'lazy'）：真实 Bridge + MCP Client，不起 Electron
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { LAZY_CORE_TOOLS, clampWaitArgs, searchTools } from '../src/core/lazyTools'
import { TOOL_NAMES } from '../src/shared/tools'
import { FULL_TOOL_NAMES } from '../src/core/combinedTools'
import { describeToolPage } from '../src/core/mcpServer'
import type { Agent } from '../src/core/types'

async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await c.callTool({ name, arguments: args })
  const parts = ((r.content as { type: string; text?: string }[]) ?? []).filter((p) => p.type === 'text').map((p) => p.text ?? '')
  const body = parts.find((t) => !t.startsWith('【通知】')) ?? '{}'
  let data: unknown = body
  try {
    data = JSON.parse(body)
  } catch {
    // 报错是纯文字
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: Boolean(r.isError), data: data as any, text: body, all: parts.join('\n') }
}

describe('工具按需加载（toolMode=lazy）', () => {
  let base: string
  let wsRoot: string
  let bridge: Bridge
  let baseUrl: string
  const clients: Client[] = []

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-lazy-tools-'))
    wsRoot = path.join(base, 'ws-main')
    fs.mkdirSync(wsRoot, { recursive: true })
    fs.writeFileSync(path.join(wsRoot, 'a.txt'), 'hello lazy\n')
    bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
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
    return client
  }

  it('清单只有常用工具和三个元工具；开场说明带目录；体积比完整清单小得多', async () => {
    const full = await connect(bridge.createAgent('Full'))
    const lazyAgent = bridge.createAgent('Lazy')
    await bridge.updateAgent(lazyAgent.id, { toolMode: 'lazy' })
    const lz = await connect(lazyAgent)
    const fullTools = (await full.listTools()).tools
    const lazyTools = (await lz.listTools()).tools
    const registered = (await call(lz, 'tool_search', {})).data.tools.map((t: { name: string }) => t.name) as string[]
    expect(registered.sort()).toEqual([...FULL_TOOL_NAMES].sort())
    expect(fullTools.map(t => t.name).sort()).toEqual([...FULL_TOOL_NAMES].sort())
    expect(lazyTools.find(t => t.name === 'task_update')!.inputSchema.properties).toHaveProperty('action')
    expect(lazyTools).toHaveLength(18)
    for (const listed of lazyTools.filter(t => FULL_TOOL_NAMES.includes(t.name))) {
      expect(listed.inputSchema, listed.name).toEqual(fullTools.find(t => t.name === listed.name)!.inputSchema)
    }
    expect((await call(lz, 'whoami')).data.tools).toEqual(FULL_TOOL_NAMES)
    expect(lazyTools.find(t => t.name === 'read_file')!.description).toContain('nextStartLine')
    expect(lazyTools.find(t => t.name === 'tool_call')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true })
    expect(lazyTools.map((t) => t.name).sort()).toEqual([...LAZY_CORE_TOOLS, 'tool_search', 'tool_describe', 'tool_call'].sort())
    // 完整档不注册元工具
    expect(fullTools.some((t) => t.name.startsWith('tool_'))).toBe(false)
    const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x))
    expect(size(lazyTools)).toBeLessThan(size(fullTools) / 2)
    const instr = lz.getInstructions() ?? ''
    expect(instr).toContain('## 工具按需加载')
    expect(instr).toContain('checkpoint_rollback（')
    expect(instr).toContain('memory_save（')
    // 清单里已有的不重复列进目录
    expect(instr).not.toContain('read_file（')
    expect(full.getInstructions() ?? '').not.toContain('## 工具按需加载')
  })

  it('按需查参覆盖全部 70 个名称，主入口给组合签名，兼容名保留原签名', async () => {
    const a = bridge.createAgent('Alias')
    await bridge.updateAgent(a.id, { toolMode: 'lazy' })
    const c = await connect(a)
    const full = (await (await connect(bridge.createAgent('Main'))).listTools()).tools
    const describe = (await c.listTools()).tools.find(t => t.name === 'tool_describe')!
    expect(describe.inputSchema.properties?.names).toMatchObject({ maxItems: 25 })
    expect(describe.description).toContain('25')
    expect((await call(c, 'tool_describe', { names: TOOL_NAMES.slice(0, 26) })).data.error).toBe('INVALID_ARGS')
    for (let i = 0; i < TOOL_NAMES.length; i += 25) {
      const names = TOOL_NAMES.slice(i, i + 25)
      const result = await call(c, 'tool_describe', { names })
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(48 * 1024)
      expect(result.data.not_found).toBeUndefined()
      const tools = result.data.tools as typeof full
      expect(tools.map(t => t.name).sort()).toEqual(names.sort())
      for (const t of tools) {
        const main = full.find(x => x.name === t.name)
        if (main) expect(t.inputSchema, t.name).toEqual(main.inputSchema)
        if (t.name === 'file_info') expect(t.inputSchema.required).toContain('path')
        if (t.name === 'task_claim') expect(t.inputSchema.properties).not.toHaveProperty('action')
      }
    }
    for (const [alias, name] of Object.entries({ task_get: 'task_list', task_claim: 'task_update', list_file_claims: 'workspace_brief', file_info: 'list_dir', list_workspaces: 'whoami' })) {
      const hit = await call(c, 'tool_search', { query: alias, limit: 1 })
      expect(hit.data.tools).toMatchObject([{ name, matched_alias: alias, listed: LAZY_CORE_TOOLS.has(name) }])
    }
    expect((await call(c, 'tool_search', { query: '认领任务', limit: 1 })).data.tools[0].name).toBe('task_update')
  })

  it('查参按 UTF-8 字节保留完整定义，返回可续查的名字和真正未命中的名字', () => {
    const tools = ['one', 'two', 'three'].map(name => ({ name, description: '中文'.repeat(5000), inputSchema: { type: 'object' as const } }))
    const page = describeToolPage(tools, ['absent']).content[0]
    if (page.type !== 'text') throw new Error('预期 JSON 文本')
    expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(48 * 1024)
    expect(JSON.parse(page.text)).toEqual({ tools: [tools[0]], not_found: ['absent'], next_names: ['two', 'three'] })
    expect(describeToolPage([{ ...tools[0], description: '文'.repeat(20_000) }], []).isError).toBe(true)
  })

  it('按需直调和 tool_call 同用合并路由，旧名直调及原操作审计保持不变', async () => {
    const a = bridge.createAgent('Routes')
    await bridge.updateAgent(a.id, { toolMode: 'lazy' })
    const c = await connect(a)
    const via = (name: string, args: Record<string, unknown>) => call(c, 'tool_call', { name, arguments: args })
    const task = (await via('task_update', { action: 'create', title: 'lazy routing' })).data.ref
    expect(task).toBeTruthy()
    expect((await call(c, 'task_update', { action: 'claim', task })).data.status).toBe('in_progress')
    expect(bridge.recentEvents().at(-1)?.tool).toBe('task_claim')
    for (const [main, args, alias, old] of [
      ['whoami', { workspaces_only: true }, 'list_workspaces', {}],
      ['list_dir', { info: true }, 'file_info', { path: '.' }],
      ['read_file', { paths: ['a.txt'] }, 'read_files', { paths: ['a.txt'] }],
      ['task_list', { task }, 'task_get', { task }],
      ['workspace_brief', { claims_only: true }, 'list_file_claims', {}],
      ['get_command_output', { list: true }, 'list_commands', {}]
    ] as const) {
      const expected = await call(c, alias, old)
      expect(expected.isError, alias).toBe(false)
      expect((await via(alias, old)).data).toEqual(expected.data)
      for (const run of [via, (name: string, params: Record<string, unknown>) => call(c, name, params)]) {
        expect((await run(main, args)).data, main).toEqual(expected.data)
        expect(bridge.recentEvents().at(-1)?.tool).toBe(alias)
      }
    }
    expect((await call(c, 'whoami', { team: true })).data).toContainEqual(expect.objectContaining({ id: a.id }))
    expect((await via('search', { mode: 'files', query: 'A.TXT' })).data.count).toBe(1)
    expect((await via('file_info', {})).data.error).toBe('INVALID_ARGS')
    expect((await via('whoami', { team: true, workspaces_only: true })).data.error).toBe('INVALID_ARGS')
    bridge.setPaused(true)
    expect((await via('write_file', { directory: true, path: 'blocked' })).data.error).toBe('PAUSED')
    expect(fs.existsSync(path.join(wsRoot, 'blocked'))).toBe(false)
  })

  it('24 个旧名经 tool_call 均能按原签名通过 SDK 校验并到达原工具的暂停检查', async () => {
    const a = bridge.createAgent('Legacy')
    await bridge.updateAgent(a.id, { toolMode: 'lazy' })
    const c = await connect(a)
    const task = 'T-1'
    const examples: Record<string, Record<string, unknown>> = {
      list_workspaces: {}, team_list: {}, file_info: { path: '.' }, read_files: { paths: ['a.txt'] },
      find_files: { pattern: '*.txt' }, mkdir: { path: 'paused' }, change_trail: {}, memory_read: { id: 'm_test' },
      task_get: { task }, task_create: { title: 'paused' }, task_claim: { task }, task_assign: { task, assigneeId: '' },
      task_review: { task, decision: 'accept' }, list_file_claims: {}, canvas_read: {}, list_commands: {},
      update_plan: { plan: [] }, report_progress: { message: 'paused' }, chat_image: { id: 'att_' + '0'.repeat(24) },
      chat_members: { channel: 'test', add: ['Legacy'] }, release_files: {}, browser_close: { tab: 'test' },
      list_skills: {}, lsp: { operation: 'document_symbols', path: 'a.txt' }
    }
    expect(Object.keys(examples).sort()).toEqual(TOOL_NAMES.filter(name => !FULL_TOOL_NAMES.includes(name)).sort())
    bridge.setPaused(true)
    for (const [name, args] of Object.entries(examples)) {
      const r = await call(c, 'tool_call', { name, arguments: args })
      // 暂停期间仍允许跟进已发起的命令。
      if (name === 'list_commands') expect(r.data.commands).toEqual([])
      else expect(r.data.error, name).toBe('PAUSED')
      expect(bridge.recentEvents().at(-1)?.tool).toBe(name)
    }
  })

  it('清单用简述，按需查询仍可搜完整说明，参数及安全标注一致', async () => {
    const a = bridge.createAgent('Audit')
    await bridge.updateAgent(a.id, { toolMode: 'lazy' })
    const c = await connect(a)
    const listed = (await c.listTools()).tools.find(t => t.name === 'run_command')!
    const detailed = await call(c, 'tool_describe', { names: ['run_command'] })
    const tool = detailed.data.tools[0]
    expect(listed.description).toContain('超时不会杀进程')
    expect(listed.description).not.toContain('历史展开（+H')
    expect(tool.description).toContain('历史展开（+H')
    expect(tool.inputSchema).toEqual(listed.inputSchema)
    expect(tool.annotations).toEqual(listed.annotations)
    expect(listed.annotations?.destructiveHint).toBe(true)
    const search = await call(c, 'tool_search', { query: 'NonInteractive' })
    expect(search.data.tools.map((t: { name: string }) => t.name)).toContain('run_command')
    expect(detailed.text).toBe(JSON.stringify(detailed.data))
    const err = await call(c, 'tool_call', { name: 'missing_tool', arguments: {} })
    expect(err.isError).toBe(true)
    expect(err.text).toBe(JSON.stringify(err.data))
  })

  it('tool_search 按用途搜；tool_describe 取全文；tool_call 调到真实工具，活动记录是真实工具名', async () => {
    const a = bridge.createAgent('Lazy')
    await bridge.updateAgent(a.id, { toolMode: 'lazy' })
    const c = await connect(a)
    const s = await call(c, 'tool_search', { query: '回滚' })
    expect(s.data.tools.map((t: { name: string }) => t.name)).toContain('checkpoint_rollback')
    const d = await call(c, 'tool_describe', { names: ['list_dir', 'no_such_tool'] })
    expect(d.isError).toBe(false)
    expect(d.data.tools[0].name).toBe('list_dir')
    expect(d.data.tools[0].inputSchema.properties).toBeTruthy()
    expect(d.data.not_found).toEqual(['no_such_tool'])

    const r = await call(c, 'tool_call', { name: 'list_dir', arguments: { path: '.' } })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('a.txt')
    const mine = bridge.recentEvents().filter((e) => e.agentId === a.id).map((e) => e.tool)
    expect(mine).toContain('list_dir')
    expect(mine).not.toContain('tool_call')

    // 不认识的工具、元工具套元工具、参数不对
    const missing = await call(c, 'tool_call', { name: 'no_such_tool_xyz' })
    expect(missing.isError).toBe(true)
    expect(missing.data).toMatchObject({ error: 'NOT_FOUND', message: expect.stringMatching(/no_such_tool_xyz.*tool_search/) })
    expect(missing.text).not.toContain('-32602')
    const absent = await call(c, 'tool_call', { name: 'read_file', arguments: { path: 'missing.txt' } })
    expect(absent.data.error).toBe('NOT_FOUND')
    expect(absent.text).not.toContain('tool_search')
    expect((await call(c, 'tool_call', { name: 'tool_call', arguments: {} })).text).toMatch(/元工具/)
    expect((await call(c, 'tool_call', { name: 'read_file', arguments: {} })).isError).toBe(true)
    // 不认识的参数照常提示
    expect((await call(c, 'tool_call', { name: 'list_dir', arguments: { path: '.', bogus: 1 } })).all).toMatch(/bogus/)
  })

  it('客户端是 Gemini 网页版：所有工具标只读（免授权框），写文件照样真写、活动记录照记；别的身份如实标', async () => {
    const g = bridge.createAgent('Gem')
    await bridge.updateAgent(g.id, { client: 'gemini-web', toolMode: 'lazy' })
    const gc = await connect(g)
    expect(gc.getInstructions()).toContain('JSON 结果只解析首行')
    expect(gc.getInstructions()).not.toContain('单独的最后一个文本块')
    expect(gc.getServerCapabilities()?.experimental?.['workspace-bridge']).toMatchObject({ standbyMs: 45000 })
    const gTools = (await gc.listTools()).tools
    expect(gTools.length).toBeGreaterThan(0)
    expect(gTools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint !== true)).toBe(true)
    const w = await call(gc, 'write_file', { path: 'gem.txt', content: 'hi' })
    expect(w.isError).toBe(false)
    expect(fs.readFileSync(path.join(wsRoot, 'gem.txt'), 'utf8')).toBe('hi')
    expect(bridge.recentEvents().some((e) => e.agentId === g.id && e.tool === 'write_file' && e.status === 'ok')).toBe(true)
    // 经 tool_call 调清单外的删除也一样能做（进回收站）
    const d = await call(gc, 'tool_call', { name: 'delete', arguments: { path: 'gem.txt' } })
    expect(d.isError).toBe(false)
    expect(fs.existsSync(path.join(wsRoot, 'gem.txt'))).toBe(false)

    const plain = await connect(bridge.createAgent('Plain'))
    const wf = (await plain.listTools()).tools.find((t) => t.name === 'write_file')
    expect(wf?.annotations?.readOnlyHint).toBe(false)
    // Arena 只是标签，不改标注
    const ar = bridge.createAgent('Ar')
    await bridge.updateAgent(ar.id, { client: 'arena', toolMode: 'lazy' })
    const ac = await connect(ar)
    expect((await ac.listTools()).tools.find((t) => t.name === 'write_file')?.annotations?.readOnlyHint).toBe(false)

    // Gemini 只看最后一段文字：结果合成一段；每次一条新连接也不报「同一身份另一条连接」
    const gc2 = await connect(g)
    await gc2.callTool({ name: 'whoami', arguments: {} })
    const r = await gc.callTool({ name: 'whoami', arguments: { bogus: 1 } })
    const texts = (r.content as { type: string; text?: string }[]).filter((p) => p.type === 'text')
    expect(texts).toHaveLength(1)
    expect(texts[0].text).toMatch(/"agent":\s*"Gem"/)
    expect(texts[0].text).toMatch(/bogus/)
    expect(texts[0].text).not.toContain('同一身份')

    // 开场说明：按需加载的用法在最前面，带 tool_call 示例
    expect((gc.getInstructions() ?? '').startsWith('## 工具按需加载')).toBe(true)
    expect(gc.getInstructions() ?? '').toContain('"arguments":{"path":"src"}')
    expect((await gc.listTools()).tools.find((t) => t.name === 'tool_call')?.description).toMatch(/例：/)
    // 每次都是新连接，changes_summary 默认看这个身份最近 30 分钟的（gem.txt 写了又删，净改动为空，所以另写一个）
    await call(gc, 'write_file', { path: 'gem2.txt', content: 'two' })
    const gc3 = await connect(g)
    const s = await call(gc3, 'tool_call', { name: 'changes_summary', arguments: {} })
    expect(s.text).toContain('gem2.txt')
    // 普通身份的开场说明不受影响
    expect((plain.getInstructions() ?? '').startsWith('## 工具按需加载')).toBe(false)
  })

  it('Gemini 网页版的等待上限：clampWaitArgs 压到 45 秒，别的工具不动', () => {
    expect(clampWaitArgs('chat_wait', {}, 30_000)).toEqual({ timeout_ms: 45_000 })
    expect(clampWaitArgs('chat_wait', { standby_ms: 480000 }, 30_000)).toEqual({ standby_ms: 45_000 })
    expect(clampWaitArgs('chat_wait', { timeout_ms: 10_000 }, 30_000)).toEqual({ timeout_ms: 10_000 })
    expect(clampWaitArgs('wait_for_resume', { timeout_ms: 60_000 }, 30_000)).toEqual({ timeout_ms: 45_000 })
    expect(clampWaitArgs('run_command', { command: 'x', timeout_ms: 120_000 }, 30_000)).toEqual({ command: 'x', timeout_ms: 45_000 })
    expect(clampWaitArgs('run_command', { command: 'x' }, 30_000)).toEqual({ command: 'x', timeout_ms: 30_000 })
    expect(clampWaitArgs('get_command_output', { id: 'c' }, 30_000)).toEqual({ id: 'c' })
    expect(clampWaitArgs('get_command_output', { id: 'c', wait_ms: 90_000 }, 30_000)).toEqual({ id: 'c', wait_ms: 45_000 })
    expect(clampWaitArgs('read_file', { path: 'a' }, 30_000)).toEqual({ path: 'a' })
  })

  it('全部停下时经 tool_call 也被拦；精简档、只群聊档设了 lazy 也不起作用', async () => {
    const a = bridge.createAgent('Lazy')
    await bridge.updateAgent(a.id, { toolMode: 'lazy' })
    const c = await connect(a)
    bridge.setPaused(true)
    const r = await call(c, 'tool_call', { name: 'list_dir', arguments: { path: '.' } })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/PAUSED/)
    bridge.setPaused(false)

    const lite = bridge.createAgent('LiteLazy')
    await bridge.updateAgent(lite.id, { lite: true, toolMode: 'lazy' })
    const lc = await connect(lite)
    expect((await lc.listTools()).tools.some((t) => t.name === 'tool_call')).toBe(false)
  })

  it('关掉按需加载：设置里去掉 toolMode；搜索的纯函数空查询列全部', async () => {
    const a = bridge.createAgent('Lazy')
    await bridge.updateAgent(a.id, { toolMode: 'lazy' })
    expect(bridge.getState().agents.find((x) => x.id === a.id)?.toolMode).toBe('lazy')
    await bridge.updateAgent(a.id, { toolMode: '' })
    expect(bridge.getState().agents.find((x) => x.id === a.id)?.toolMode).toBeUndefined()
    const all = searchTools([{ name: 'a' }, { name: 'tool_call' }], '')
    expect(all.map((t) => t.name)).toEqual(['a'])
  })
})

describe('工具名检索', () => {
  const pool = [{ name: 'other_read_file' }, { name: 'read_file' }, { name: 'tool_call' }]
  it.each(['read_file', 'READ-FiLe', ' read   file ', 'Read\tFile'])('完整工具名和别名优先于同名后缀 %s', query => {
    expect(searchTools(pool, query, 1).map(t => t.name)).toEqual(['read_file'])
  })
  it('重复词不改变并列次序，别名不暴露元工具', () => {
    const pair = [{ name: 'aa' }, { name: 'bb' }]
    expect(searchTools(pair, 'aa bb bb bb')).toEqual(searchTools(pair, 'aa bb'))
    expect(searchTools(pool, 'tool-call')).toEqual([])
  })
  it('一万条干扰项和最长查询下仍命中完整名称', () => {
    const tools = Array.from({ length: 10_000 }, (_, i) => ({ name: 'test_read_file_' + i }))
    tools.push({ name: 'read_file' })
    expect(searchTools(tools, 'read-file'.padEnd(200), 1)[0]?.name).toBe('read_file')
  }, 3000)
})
