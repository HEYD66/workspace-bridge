// LlmService 自动接活限流（B-2）：被限流的通知不丢，窗口到期后自动续跑；暂停、停止、新一轮接管时清掉重试定时器
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LlmService, type LlmHost } from '../src/core/llm/service'

const AGENT = 'a-limit'
const AUTO_WINDOW_MS = 10 * 60_000
const MAX_AUTO_RUNS = 12
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type LiveView = { autoRuns: number[]; pending: { text: string }[]; limitTimer?: unknown; wakeTimer?: unknown; abort?: unknown }
const liveOf = (svc: LlmService): LiveView => {
  svc.getChat(AGENT)
  return (svc as unknown as { live: Map<string, LiveView> }).live.get(AGENT)!
}

let dir: string
let svc: LlmService | undefined
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-llm-limit-'))
})
afterEach(async () => {
  await svc?.close()
  svc = undefined
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const setup = async () => {
  let paused = false
  let notice: ((id: string, text: string, ch?: string) => void) | undefined
  let stateCb: (() => void) | undefined
  const host: LlmHost = {
    createAgentServer: () => {
      const s = new McpServer({ name: 'fake', version: '0.0.0' })
      s.registerTool('noop', { description: 'noop' }, async () => ({ content: [{ type: 'text', text: 'ok' }] }))
      return s
    },
    agentExists: (id) => id === AGENT,
    agentName: () => 'limit-member',
    mcpEndpoint: () => ({ url: 'http://127.0.0.1:2/mcp', token: 't' }),
    isPaused: () => paused,
    onNotice: (cb) => {
      notice = cb
      return () => {}
    },
    onStateChange: (cb) => {
      stateCb = cb
      return () => {}
    },
    onReset: () => () => {}
  }
  const requests: string[] = []
  svc = new LlmService({
    dataDir: dir,
    host,
    fetch: async (_url, init) => {
      requests.push(String(init?.body ?? ''))
      return Response.json({ choices: [{ message: { content: '收到' } }] })
    }
  })
  const p = svc.saveProvider({ name: 'fixture', kind: 'openai', baseUrl: 'http://localhost:9000', models: ['fixture'] })
  await svc.setAgentModel(AGENT, { providerId: p.id, model: 'fixture', autoTasks: true })
  return {
    svc,
    requests,
    notify: (text: string) => notice!(AGENT, text, 'general'),
    setPaused: (v: boolean) => {
      paused = v
      stateCb?.()
    }
  }
}

/** 让最早那次自动开始在 freeInMs 后滑出 10 分钟窗口 */
const saturate = (s: LlmService, freeInMs: number) => {
  const at = Date.now() - AUTO_WINDOW_MS + freeInMs
  liveOf(s).autoRuns = Array.from({ length: MAX_AUTO_RUNS }, () => at)
}

describe('LlmService 自动接活限流', () => {
  it('限流时通知保留在队列里，窗口到期后自动续跑一次', async () => {
    const t = await setup()
    // 窗口 1.5 秒后才放开：下面 350ms / 600ms 两次「还没发请求」的检查离到期留足余量，CPU 忙时也不抖
    saturate(t.svc, 1500)
    t.notify('held-notice')
    await sleep(350)
    const live = liveOf(t.svc)
    expect(t.requests).toHaveLength(0)
    expect(live.pending.map((n) => n.text)).toEqual(['held-notice'])
    expect(live.limitTimer).toBeDefined()
    expect(t.svc.getChat(AGENT).messages.some((m) => /排着的通知会保留/.test(m.error ?? ''))).toBe(true)
    // 限流期间再来的通知也排着，不重复建定时器、不丢
    t.notify('second-notice')
    await sleep(250)
    expect(t.requests).toHaveLength(0)
    expect(live.pending.map((n) => n.text)).toEqual(['held-notice', 'second-notice'])
    await expect.poll(() => t.requests.length, { timeout: 5000 }).toBe(1)
    expect(t.requests[0]).toContain('held-notice')
    expect(t.requests[0]).toContain('second-notice')
    await expect.poll(() => t.svc.getChat(AGENT).status, { timeout: 5000 }).toBe('idle')
    expect(live.limitTimer).toBeUndefined()
    expect(live.pending).toHaveLength(0)
  })

  it('限流等待期间按全部停下：清掉重试定时器和队列，恢复后也不误跑', async () => {
    const t = await setup()
    saturate(t.svc, 500)
    t.notify('paused-notice')
    await sleep(300)
    const live = liveOf(t.svc)
    expect(live.limitTimer).toBeDefined()
    t.setPaused(true)
    await sleep(20)
    expect(live.limitTimer).toBeUndefined()
    expect(live.pending).toHaveLength(0)
    t.setPaused(false)
    await sleep(700)
    expect(t.requests).toHaveLength(0)
  })

  it('限流等待期间停止对话：清掉重试定时器，不误触发', async () => {
    const t = await setup()
    saturate(t.svc, 500)
    t.notify('stopped-notice')
    await sleep(300)
    const live = liveOf(t.svc)
    expect(live.limitTimer).toBeDefined()
    await t.svc.stopChat(AGENT)
    expect(live.limitTimer).toBeUndefined()
    expect(live.pending).toHaveLength(0)
    await sleep(700)
    expect(t.requests).toHaveLength(0)
  })

  it('限流等待期间用户发消息接管：重试定时器立刻清掉，这一轮先做用户的话', async () => {
    const t = await setup()
    saturate(t.svc, AUTO_WINDOW_MS)
    t.notify('queued-notice')
    await sleep(300)
    const live = liveOf(t.svc)
    expect(live.limitTimer).toBeDefined()
    t.svc.sendChat(AGENT, 'manual-message')
    expect(live.limitTimer).toBeUndefined()
    await expect.poll(() => t.requests.length, { timeout: 5000 }).toBe(1)
    expect(t.requests[0]).toContain('manual-message')
    await expect.poll(() => t.svc.getChat(AGENT).status, { timeout: 5000 }).toBe('idle')
    // 仍在限流窗口内：排着的通知留着，等窗口到期（afterEach 的 close 会清掉定时器）
    expect(live.pending.map((n) => n.text)).toEqual(['queued-notice'])
    expect(t.requests).toHaveLength(1)
  })
})
