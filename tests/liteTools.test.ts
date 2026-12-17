// 精简模式（Agent.lite）：只给文件和终端的 16 个工具，说明全是英文；开关会断开会话，重连拿到新清单。
// 真实 Bridge + 真实 MCP 客户端，每个用例一个干净的数据目录和工作区
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { CHAT_ONLY_TOOLS, LITE_TOOLS } from '../src/core/liteTools'
import { FULL_TOOL_NAMES } from '../src/core/combinedTools'
import { TOOL_NAMES } from '../src/shared/tools'

const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/

let base: string
let root: string
let bridge: Bridge
let url: string
const clients: Client[] = []

async function connect(token: string): Promise<Client> {
  const c = new Client({ name: 'lite-test', version: '1.0.0' })
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  clients.push(c)
  return c
}

function liteAgent(name = 'Gem') {
  const a = bridge.createAgent(name)
  bridge.config.updateAgent(a.id, { lite: true })
  return bridge.config.getAgent(a.id)!
}

const texts = (r: Awaited<ReturnType<Client['callTool']>>): string[] => (r.content as { type: string; text?: string }[]).map((p) => p.text ?? '')
const names = async (c: Client): Promise<string[]> => (await c.listTools()).tools.map((t) => t.name).sort()

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-lite-'))
  root = path.join(base, 'ws')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export const a = 1\n')
  bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoot: root, port: 0, userSkillsDir: path.join(base, 'user-skills') })
  await bridge.start()
  url = bridge.getState().mcpUrl
})

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await bridge.stop()
  // 测试里起的命令可能还占着临时目录，Windows 上删早了报 EPERM；多等几次
  await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('精简模式的工具清单', () => {
  it('只有文件和终端的 16 个工具；完整模式的身份不受影响', async () => {
    const lite = await connect(liteAgent().token)
    expect(await names(lite)).toEqual([...LITE_TOOLS].sort())
    expect(LITE_TOOLS.size).toBe(16)
    for (const n of LITE_TOOLS) expect(TOOL_NAMES).toContain(n)
    const full = await connect(bridge.createAgent('Full').token)
    expect(await names(full)).toEqual([...FULL_TOOL_NAMES].sort())
  })

  it('工具说明、参数说明里没有中文；每个参数都有说明；注解照旧', async () => {
    const c = await connect(liteAgent().token)
    const tools = (await c.listTools()).tools
    for (const t of tools) {
      expect(t.description, t.name).toBeTruthy()
      expect(CJK.test(JSON.stringify(t)), `${t.name}: ${JSON.stringify(t)}`).toBe(false)
      const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string }>
      for (const [k, p] of Object.entries(props)) expect(p.description, `${t.name}.${k}`).toBeTruthy()
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
    expect(byName.read_file.annotations?.readOnlyHint).toBe(true)
    expect(byName.delete.annotations?.destructiveHint).toBe(true)
    expect(byName.run_command.annotations?.destructiveHint).toBe(true)
    expect(JSON.stringify(byName.run_command.inputSchema.properties?.cwd)).toContain('last idle terminal')
    expect(byName.write_file.inputSchema.properties).not.toHaveProperty('directory')
    expect(byName.list_dir.inputSchema.properties).not.toHaveProperty('info')
    // edit_file 嵌套的 edits 也是英文
    const edits = (byName.edit_file.inputSchema.properties as Record<string, { items?: { properties?: Record<string, { description?: string }> } }>).edits
    expect(edits.items?.properties?.old_string.description).toMatch(/^Exact text/)
  })

  it('开场说明是简短的英文，带工作区列表，不带记忆、任务、群聊', async () => {
    const c = await connect(liteAgent().token)
    const ins = c.getInstructions() ?? ''
    expect(ins).toContain('Workspace Bridge')
    expect(ins).toContain(root)
    expect(ins).toContain('[default]')
    expect(CJK.test(ins.replace(/^- .*$/gm, ''))).toBe(false) // 工作区那几行是用户起的名字，可能有中文
    expect(ins.length).toBeLessThan(1500)
    expect(ins).not.toMatch(/memory|task|chat|approval|MUST/i)
  })
})

describe('精简模式下照常干活', () => {
  it('读写改文件、跑命令、读后台输出', async () => {
    const c = await connect(liteAgent().token)
    const w = await c.callTool({ name: 'write_file', arguments: { path: 'notes/a.txt', content: 'hello\n' } })
    expect(w.isError).toBeFalsy()
    const r = await c.callTool({ name: 'read_file', arguments: { path: 'notes/a.txt' } })
    const body = texts(r)[0]
    const version = /version: (\S+)/.exec(body)?.[1]
    expect(body).toContain('hello')
    const e = await c.callTool({ name: 'edit_file', arguments: { path: 'notes/a.txt', edits: [{ old_string: 'hello', new_string: 'bye' }], expected_version: version } })
    expect(e.isError).toBeFalsy()
    expect(fs.readFileSync(path.join(root, 'notes', 'a.txt'), 'utf8')).toBe('bye\n')
    const run = await c.callTool({ name: 'run_command', arguments: { command: 'echo lite-ok' } })
    const out = JSON.parse(texts(run)[0])
    expect(out.status).toBe('completed')
    expect(out.output).toContain('lite-ok')
    const bg = JSON.parse(texts(await c.callTool({ name: 'run_command', arguments: { command: 'echo bg-ok', background: true } }))[0])
    const got = JSON.parse(texts(await c.callTool({ name: 'get_command_output', arguments: { command_id: bg.command_id, wait_ms: 5000, wait_for: 'bg-ok' } }))[0])
    expect(got.output).toContain('bg-ok')
  }, 30_000)

  it('看图片：返回尺寸并附上图片内容', async () => {
    // 1×1 的 PNG
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    fs.writeFileSync(path.join(root, 'shot.png'), png)
    const c = await connect(liteAgent().token)
    const r = await c.callTool({ name: 'read_image', arguments: { path: 'shot.png' } })
    expect(r.isError).toBeFalsy()
    const parts = r.content as { type: string; text?: string; mimeType?: string }[]
    const info = JSON.parse(parts[0].text!)
    expect(info).toMatchObject({ format: 'png', width: 1, height: 1, image_attached: true })
    expect(parts.some((p) => p.type === 'image' && p.mimeType === 'image/png')).toBe(true)
  })

  it('查 TS 类型错误', async () => {
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['src'] }))
    fs.writeFileSync(path.join(root, 'src', 'bad.ts'), 'export const n: number = "not a number"\n')
    const c = await connect(liteAgent().token)
    const r = await c.callTool({ name: 'get_diagnostics', arguments: { path: 'src/bad.ts' } })
    expect(r.isError).toBeFalsy()
    const d = JSON.parse(texts(r)[0])
    expect(d.counts.error).toBeGreaterThan(0)
    expect(JSON.stringify(d)).toContain('bad.ts')
  }, 30_000)

  it('不在名单里的工具调不到（含换下去的 mkdir、file_info）', async () => {
    const c = await connect(liteAgent().token)
    for (const name of ['whoami', 'mkdir', 'file_info']) {
      const r = await c.callTool({ name, arguments: { path: 'x' } }).catch((err: Error) => ({ isError: true, content: [{ type: 'text', text: err.message }] }))
      expect(r.isError, name).toBe(true)
      expect(JSON.stringify(r.content)).toContain(name)
    }
  })

  it('不附【通知】；参数提示和暂停提示是英文', async () => {
    const agent = liteAgent('Gem')
    const c = await connect(agent.token)
    // 别人在群里 @ 它：完整模式下下一次调用会带【通知】
    const other = await connect(bridge.createAgent('Other').token)
    await other.callTool({ name: 'chat_send', arguments: { text: '@Gem 看一下 src/app.ts' } })
    const r = await c.callTool({ name: 'list_dir', arguments: { path: 'src', bogus: 1 } })
    const all = texts(r).join('\n')
    expect(all).not.toContain('【通知】')
    expect(all).toContain('[note] Unknown arguments were ignored: bogus')
    bridge.setPaused(true)
    const p = await c.callTool({ name: 'list_dir', arguments: {} })
    expect(p.isError).toBe(true)
    expect(texts(p)[0]).toContain('The user paused all AI operations')
    bridge.setPaused(false)
  })
})

describe('开关', () => {
  it('打开精简模式会断开会话；客户端带旧会话 id 回来原地接上，拿到精简清单；关掉再变回完整清单', async () => {
    const a = bridge.createAgent('Switcher')
    const c = await connect(a.token)
    expect(await names(c)).toEqual([...FULL_TOOL_NAMES].sort())
    await bridge.updateAgent(a.id, { lite: true })
    expect(bridge.listAgentSessions(a.id)).toHaveLength(0)
    expect(await names(c)).toEqual([...LITE_TOOLS].sort())
    await bridge.updateAgent(a.id, { lite: false })
    expect(await names(c)).toEqual([...FULL_TOOL_NAMES].sort())
    expect(bridge.config.getAgent(a.id)).not.toHaveProperty('lite')
  })

  it('只改名字不断开', async () => {
    const a = liteAgent('Keep')
    const c = await connect(a.token)
    await c.listTools()
    await bridge.updateAgent(a.id, { name: 'Kept' })
    expect(bridge.listAgentSessions(a.id)).toHaveLength(1)
  })

  it('存盘后重启还在；配置里认不得的值按最小权限「只群聊」收口，不放宽成完整档', async () => {
    const a = liteAgent('Persist')
    const b = bridge.createAgent('Bad')
    await bridge.stop()
    const file = path.join(base, 'data', 'config.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.agents.find((x: { id: string }) => x.id === b.id).lite = 'yes'
    fs.writeFileSync(file, JSON.stringify(raw))
    bridge = new Bridge({ dataDir: path.join(base, 'data'), port: 0, userSkillsDir: path.join(base, 'user-skills') })
    await bridge.start()
    url = bridge.getState().mcpUrl
    expect(bridge.config.getAgent(a.id)?.lite).toBe(true)
    expect(bridge.config.getAgent(b.id)?.lite).toBe('chat')
    expect(await names(await connect(a.token))).toEqual([...LITE_TOOLS].sort())
    expect(await names(await connect(b.token))).toEqual([...CHAT_ONLY_TOOLS].sort())
  })
})
