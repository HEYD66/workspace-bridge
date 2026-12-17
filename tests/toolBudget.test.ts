import type http from 'node:http'
import { describe, expect, it } from 'vitest'
import { isAcpClient, toolBudgetOf } from '../src/core/httpServer'
import { fitToolList, slimToolList, toolDefBytes } from '../src/core/mcpServer'

// 给 Antigravity 这类工具定义总量有上限、超了悄悄丢工具的客户端：按连接把整份工具列表压到上限以内（T-36，12-04 实测 agy 一个 MCP 服务只留约 50 KB）
const mk = (i: number) => ({
  name: `tool_${i}`,
  description: `第 ${i} 个工具，做某件事。` + '这一句是很长的补充说明，告诉 AI 什么时候该用、什么时候不该用；'.repeat(12),
  inputSchema: {
    type: 'object',
    properties: {
      channel: { type: 'string', minLength: 1, maxLength: 100, description: '频道 id。大厅是 general，项目群是 ws:<id>；还有很多补充说明。'.repeat(3) },
      description: { type: 'string', maxLength: 4000, description: '这个参数就叫 description。别的说明。' },
      mode: { type: 'string', enum: ['a', 'b'], default: 'a', description: '模式。第二句。' },
      count: { type: 'integer', minimum: 1, maximum: 50, description: '条数。' },
      images: { type: 'array', maxItems: 4, items: { type: 'object', properties: { id: { type: 'string', description: '图片 id。来自 chat_image。' } }, required: ['id'] } },
      pick: { anyOf: [{ type: 'string', description: '名字。或者别的。' }, { type: 'integer' }] }
    },
    required: ['channel', 'description'],
    additionalProperties: false
  }
})
const tools = Array.from({ length: 30 }, (_, i) => mk(i))
const sum = (ts: Parameters<typeof toolDefBytes>[0][]) => ts.reduce((s, t) => s + toolDefBytes(t), 0)
/** 调用方式：参数名、类型、必填、可选值、嵌套结构 */
const shape = (s: unknown): unknown =>
  JSON.parse(JSON.stringify(s, (k, v) => (['description', 'minLength', 'maxLength', 'maxItems', 'default', 'minimum', 'maximum'].includes(k) && typeof v !== 'object' ? undefined : v)))

describe('fitToolList：整份工具列表压到字节上限以内', () => {
  it('没超：原样返回', () => {
    expect(fitToolList(tools, sum(tools) + 1)).toBe(tools)
  })

  it('稍超：只把参数说明压成第一句，工具说明和约束都不动', () => {
    const out = fitToolList(tools, sum(tools) - 100)
    expect(sum(out)).toBeLessThanOrEqual(sum(tools) - 100)
    expect(out[0].description).toBe(tools[0].description)
    expect(out[0].inputSchema.properties.channel).toEqual({ type: 'string', minLength: 1, maxLength: 100, description: '频道 id。' })
    expect(out[0].inputSchema.properties.images.items.properties.id.description).toBe('图片 id。')
    expect(out[0].inputSchema.properties.pick.anyOf[0].description).toBe('名字。')
  })

  it('超很多：压到上限以内；调用方式（参数名、类型、必填、enum、嵌套）不变；名叫 description 的参数还在', () => {
    const budget = Math.floor(sum(tools) * 0.5)
    const out = fitToolList(tools, budget)
    expect(sum(out)).toBeLessThanOrEqual(budget)
    expect(out.map((t) => t.name)).toEqual(tools.map((t) => t.name))
    for (let i = 0; i < out.length; i++) expect(shape(out[i].inputSchema)).toEqual(shape(tools[i].inputSchema))
    expect(Object.keys(out[0].inputSchema.properties)).toContain('description')
    expect(out[0].inputSchema.properties.mode.enum).toEqual(['a', 'b'])
    expect(out[0].inputSchema.required).toEqual(['channel', 'description'])
    // 工具说明至少留第一句，并说明压缩过
    expect(out[0].description.startsWith('第 0 个工具，做某件事。')).toBe(true)
    expect(out[0].description).toMatch(/说明已压缩/)
  })

  it('slimToolList：不给上限只去 $schema（别的客户端不受影响）', () => {
    const r = { tools: [{ ...tools[0], inputSchema: { $schema: 'x', ...tools[0].inputSchema } }] }
    const plain = slimToolList(r)
    expect(plain.tools[0].description).toBe(tools[0].description)
    expect('$schema' in plain.tools[0].inputSchema).toBe(false)
    expect(plain.tools[0].inputSchema.properties).toEqual(tools[0].inputSchema.properties)
    const slim = slimToolList({ tools }, 20_000)
    expect(sum(slim.tools)).toBeLessThanOrEqual(20_000)
  })
})

describe('toolBudgetOf：握手请求头 X-WB-Tool-Budget', () => {
  const req = (v: string | string[] | undefined) => ({ headers: v === undefined ? {} : { 'x-wb-tool-budget': v } }) as unknown as http.IncomingMessage
  it('认 800–1000000 的整数，别的不认', () => {
    expect(toolBudgetOf(req('45000'))).toBe(45000)
    expect(toolBudgetOf(req(['1500', '9']))).toBe(1500)
    expect(toolBudgetOf(req(undefined))).toBeUndefined()
    expect(toolBudgetOf(req('10'))).toBeUndefined()
    expect(toolBudgetOf(req('abc'))).toBeUndefined()
    expect(toolBudgetOf(req('2000.5'))).toBeUndefined()
  })
})

describe('isAcpClient：握手请求头 X-WB-Acp', () => {
  const req = (v: string | undefined) => ({ headers: v === undefined ? {} : { 'x-wb-acp': v } }) as unknown as http.IncomingMessage
  it('只认 1', () => {
    expect(isAcpClient(req('1'))).toBe(true)
    expect(isAcpClient(req(undefined))).toBe(false)
    expect(isAcpClient(req('true'))).toBe(false)
    expect(isAcpClient(req('0'))).toBe(false)
  })
})
