// 第 B2 批：whoami 先折叠再算上下文预算，折叠省下的空间不再拿去省略较早的工具结果
import { expect, it } from 'vitest'
import { buildContext } from '../src/core/llm/runner'
import type { ChatMessage } from '../src/core/types'

const OMITTED = '（较早的工具结果已省略，需要时重新调用）'

it('重复 whoami 折叠后总量不超预算时，不再省略任何工具结果', () => {
  const messages: ChatMessage[] = [{ id: 'u', ts: 0, role: 'user', content: '开始' }]
  const pad = 'x'.repeat(20_000)
  // 10 份一样的大 whoami，折叠前约 200 KB，超过 150 KB 预算；折叠后只剩 1 份全文
  for (let i = 0; i < 10; i++) {
    const result = JSON.stringify({ agentId: 'a', workspaces: [{ name: pad }], serverTime: String(i) })
    messages.push({ id: 'm' + i, role: 'assistant', content: '', ts: i + 1, toolCalls: [{ id: 't' + i, name: 'whoami', args: {}, status: 'ok', result }] })
  }
  const tools = buildContext(messages).items.filter((t) => t.role === 'tool')
  expect(tools).toHaveLength(10)
  expect(tools.some((t) => t.text === OMITTED)).toBe(false)
  expect(tools[0].text).toContain(pad)
  expect(tools.slice(1).every((t) => t.text.includes('unchanged'))).toBe(true)
})

it('折叠后仍超预算时，照旧省略较早的工具结果，最近 6 个保留原文', () => {
  const messages: ChatMessage[] = [{ id: 'u', ts: 0, role: 'user', content: '开始' }]
  for (let i = 0; i < 10; i++) {
    // 每份内容不同，不能折叠
    const result = JSON.stringify({ agentId: 'a', workspaces: [{ name: String(i).repeat(20_000) }], serverTime: String(i) })
    messages.push({ id: 'm' + i, role: 'assistant', content: '', ts: i + 1, toolCalls: [{ id: 't' + i, name: 'whoami', args: {}, status: 'ok', result }] })
  }
  const tools = buildContext(messages).items.filter((t) => t.role === 'tool')
  expect(tools.slice(-6).every((t) => t.text !== OMITTED)).toBe(true)
  expect(tools.some((t) => t.text === OMITTED)).toBe(true)
})
