// 会话被工作台重置时，正挂着的请求不能悬着。
// 来由（11-30，MCP #1101 起）：新 AI 在大厅挂着 chat_wait，用户把它加进一个项目；工作台因为「它能用的项目变了」关掉它的会话，
// 而那个等待请求既没有回应、连接也没断，对方干等到自己的超时（约两分钟）才重连，这期间点它的消息没人收。
// 现在：关会话之前先把主连接上的等待叫醒，让它带着通知正常返回；叫不醒的（副连接、别的长调用）当场回一个明确的报错。
// 这里不用 SDK 的客户端，直接发 HTTP 请求：要看的就是「这一个请求几时结束、拿到什么」。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bridge } from '../src/core/bridge'

interface Settled {
  ms: number
  how: 'response' | 'error'
  status?: number
  json?: { result?: { content?: { type: string; text?: string }[] }; error?: { code: number; message: string; data?: { code?: string } }; id?: unknown }
  text?: string
}

describe('会话重置时正挂着的请求', () => {
  let base: string
  let bridge: Bridge
  let url: string
  let stopped = false

  beforeEach(async () => {
    stopped = false
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-inflight-'))
    for (const d of ['alpha', 'beta']) fs.mkdirSync(path.join(base, d), { recursive: true })
    bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoots: [path.join(base, 'alpha'), path.join(base, 'beta')], port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
    url = bridge.getState().mcpUrl
  })

  afterEach(async () => {
    if (!stopped) await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  })

  const post = async (token: string, body: unknown, sid?: string, reader?: string, signal?: AbortSignal): Promise<{ status: number; sid: string | null; text: string }> => {
    const r = await fetch(reader ? `${url}?reader=${reader}` : url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...(sid ? { 'mcp-session-id': sid } : {}) },
      body: JSON.stringify(body),
      signal
    })
    return { status: r.status, sid: r.headers.get('mcp-session-id'), text: await r.text() }
  }
  const open = async (token: string, reader?: string): Promise<{ sid: string; instructions: string }> => {
    const init = await post(token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'inflight-test', version: '1' } } }, undefined, reader)
    expect(init.status).toBe(200)
    await post(token, { jsonrpc: '2.0', method: 'notifications/initialized' }, init.sid!, reader)
    // 之前改成员留给它的通知先取走：不然下面的等待一发出去就会被这些旧通知叫回来
    await post(token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } }, init.sid!, reader)
    return { sid: init.sid!, instructions: (JSON.parse(init.text) as { result: { instructions: string } }).result.instructions }
  }
  const handshake = async (token: string, reader?: string): Promise<string> => (await open(token, reader)).sid
  const wait = (id: number, timeoutMs: number, ack?: Record<string, number>): unknown => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'chat_wait', arguments: { timeout_ms: timeoutMs, confirm: true, ...(ack ? { ack } : {}) } } })
  /** 发一个会挂很久的等待，返回一个「它几时结束、拿到什么」的观察口；自己最多等 capMs 就掐掉（掐掉算没结束） */
  const hang = (token: string, sid: string, reader?: string, ack?: Record<string, number>, capMs = 6000): { settled: () => Settled | undefined; done: Promise<void> } => {
    const t0 = Date.now()
    const ac = new AbortController()
    const cap = setTimeout(() => ac.abort(), capMs)
    let s: Settled | undefined
    const done = post(token, wait(7, 30000, ack), sid, reader, ac.signal)
      .then((r) => {
        let json: Settled['json']
        try {
          json = JSON.parse(r.text) as Settled['json']
        } catch {
          json = undefined
        }
        s = { ms: Date.now() - t0, how: 'response', status: r.status, json, text: r.text }
      })
      .catch(() => {
        s = { ms: Date.now() - t0, how: 'error' }
      })
      .finally(() => clearTimeout(cap))
    return { settled: () => s, done }
  }
  const holdNextClose = () => {
    const proto = StreamableHTTPServerTransport.prototype
    const actualClose = proto.close
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let entered = false
    const closing = vi.spyOn(proto, 'close').mockImplementationOnce(async function (this: StreamableHTTPServerTransport) {
      entered = true
      await gate
      await actualClose.call(this)
    })
    return { release, entered: () => entered, restore: () => closing.mockRestore() }
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const texts = (s: Settled | undefined): string[] => (s?.json?.result?.content ?? []).filter((p) => p.type === 'text').map((p) => p.text ?? '')
  type Delivery = { messages?: { text: string }[]; woken_by?: string; next_ack?: Record<string, number> }
  const data = (s: Settled | undefined): Delivery => JSON.parse(texts(s).find((t) => !t.startsWith('【通知】')) ?? '{}') as Delivery
  /** 建两个身份，beta 项目先只给 Other 用 */
  const setup = async (): Promise<{ other: { id: string }; x: { id: string; token: string }; betaId: string }> => {
    const other = bridge.createAgent('Other')
    const x = bridge.createAgent('Newcomer')
    const betaId = bridge.getState().workspaces.find((w) => w.name === 'beta')!.id
    await bridge.setWorkspaceMembers(betaId, [other.id])
    return { other, x, betaId }
  }

  it('主连接挂着等的时候被加进项目：这次等待马上正常返回并带着原因；接着再等，立刻收到新项目里的消息', async () => {
    const { other, x, betaId } = await setup()
    const sid = await handshake(x.token)
    const h = hang(x.token, sid)
    await sleep(400)
    expect(h.settled()).toBeUndefined()
    const t0 = Date.now()
    await bridge.setWorkspaceMembers(betaId, [other.id, x.id])
    bridge.sendChat({ channel: `ws:${betaId}`, text: '@Newcomer 进来了吗' })
    await h.done
    const s = h.settled()!
    // 不是悬到自己掐掉：改成员之后 1.5 秒内就结束了，而且是一次正常的工具结果
    expect(s.how).toBe('response')
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(s.status).toBe(200)
    expect(s.json?.error).toBeUndefined()
    expect(s.json?.id).toBe(7)
    expect(data(s).woken_by).toBe('notice')
    expect(texts(s).some((t) => t.startsWith('【通知】') && t.includes('用户调整了工作区「beta」能用的 AI') && t.includes('使用原会话 id'))).toBe(true)
    // 用原来的会话接着等：新项目里那句话当场拿到
    const next = await post(x.token, wait(8, 3000), sid)
    expect(next.status).toBe(200)
    const body = JSON.parse(next.text) as Settled['json']
    const got = JSON.parse((body?.result?.content ?? []).map((p) => p.text ?? '').find((t) => !t.startsWith('【通知】')) ?? '{}') as { messages?: { text: string }[] }
    expect((got.messages ?? []).map((m) => m.text)).toContain('@Newcomer 进来了吗')
  })

  it('挂着等的时候被移出项目、被换了工具档：同样马上正常返回', async () => {
    const { other, x, betaId } = await setup()
    await bridge.setWorkspaceMembers(betaId, [other.id, x.id])
    const sid = await handshake(x.token)
    let h = hang(x.token, sid)
    await sleep(300)
    let t0 = Date.now()
    await bridge.setWorkspaceMembers(betaId, [other.id])
    await h.done
    expect(h.settled()?.how).toBe('response')
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(data(h.settled()).woken_by).toBe('notice')
    const ack = data(h.settled()).next_ack
    expect(ack?._notices).toBeGreaterThan(0)
    h = hang(x.token, sid, undefined, ack)
    await sleep(300)
    expect(h.settled()).toBeUndefined() // 正在等下一次变更，不是上一条未确认通知的重发
    t0 = Date.now()
    await bridge.updateAgent(x.id, { lite: true })
    await h.done
    expect(h.settled()?.how).toBe('response')
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(h.settled()?.json?.error).toBeUndefined()
    expect(texts(h.settled()).some((t) => t.includes('精简模式'))).toBe(true)
  })

  it('副连接挂着等（叫不醒）：重置时当场拿到带原请求 id 的报错，不悬着；用原来的会话重试能通', async () => {
    const { other, x, betaId } = await setup()
    const sid = await handshake(x.token, 'bot')
    const h = hang(x.token, sid, 'bot')
    await sleep(400)
    const t0 = Date.now()
    await bridge.setWorkspaceMembers(betaId, [other.id, x.id])
    await h.done
    const s = h.settled()!
    expect(s.how).toBe('response')
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(s.json?.id).toBe(7)
    expect(s.json?.error?.data?.code).toBe('SESSION_RESET')
    expect(s.json?.error?.message).toContain('用户调整了工作区「beta」能用的 AI')
    expect(s.json?.error?.message).toContain('读取或等待可直接重试')
    expect(s.json?.error?.message).toContain('不要自动重发')
    const again = await post(x.token, wait(9, 500), sid, 'bot')
    expect(again.status).toBe(200)
    expect((JSON.parse(again.text) as Settled['json'])?.error).toBeUndefined()
  })

  it('同一个 id 已经原地续接：旧副连接收尾只结束旧等待，新等待仍收到下一条群消息', async () => {
    const { other, x, betaId } = await setup()
    const sid = await handshake(x.token, 'bot')
    const receive = vi.spyOn(bridge.chat, 'receive')
    const old = hang(x.token, sid, 'bot')
    await vi.waitFor(() => expect(receive).toHaveBeenCalled())

    // 在旧 transport 实际关闭的位置设一道闸：不靠猜 300ms 窗口，也不伪造 HTTP 响应。
    const gate = holdNextClose()
    const reset = bridge.setWorkspaceMembers(betaId, [other.id, x.id])
    try {
      await vi.waitFor(() => expect(gate.entered()).toBe(true), { timeout: 3000 })
      receive.mockClear()
      const fresh = hang(x.token, sid, 'bot')
      await vi.waitFor(() => expect(receive).toHaveBeenCalled(), { timeout: 3000 })
      gate.release()
      await reset
      await old.done
      expect(old.settled()?.json?.error?.data?.code).toBe('SESSION_RESET')
      bridge.sendChat({ channel: 'general', text: '续接后的第一条' })
      await fresh.done
      expect(fresh.settled()?.json?.error).toBeUndefined()
      expect(data(fresh.settled()).messages?.map((m) => m.text)).toContain('续接后的第一条')
    } finally {
      gate.release()
      await reset
      gate.restore()
      receive.mockRestore()
    }
  })

  it('退役时交出首次报到占位：同号主连接在旧实例关完前续接，关完后另一条主连接也不再领首次提示', async () => {
    const other = bridge.createAgent('Other')
    const beta = bridge.getState().workspaces.find((w) => w.name === 'beta')!.id
    await bridge.setWorkspaceMembers(beta, [other.id])
    const x = bridge.createAgent('DutyHolder', undefined, undefined, { defaultWorkspace: 'none', duty: true })
    const first = await open(x.token)
    expect(first.instructions.split('\n')[1]).toContain('先报到一次')
    const receive = vi.spyOn(bridge.chat, 'receive')
    const waiting = hang(x.token, first.sid)
    await vi.waitFor(() => expect(receive).toHaveBeenCalled())

    const gate = holdNextClose()
    const reset = bridge.setWorkspaceMembers(beta, [other.id, x.id])
    try {
      await vi.waitFor(() => expect(gate.entered()).toBe(true), { timeout: 3000 })
      await waiting.done
      expect(data(waiting.settled()).woken_by).toBe('notice')
      // 原对话已经沿用原 id 在新实例上正常工作，期间没发任何群消息。
      const r = await post(x.token, { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'whoami', arguments: {} } }, first.sid)
      expect(r.status).toBe(200)
      expect(JSON.parse(r.text).result.isError).not.toBe(true)
      gate.release()
      await reset
      expect(bridge.chat.publicPostFact(x.id, 'general')).toBe('none')
      // 只在旧实例已经完全关闭后开另一条主连接；在闸里测的话，旧占位未释放也会让用例假过。
      const another = await open(x.token)
      expect(another.sid).not.toBe(first.sid)
      expect(another.instructions.split('\n')[1]).toBe('值守群：大厅（channel=general）')
    } finally {
      gate.release()
      await reset
      gate.restore()
      receive.mockRestore()
    }
  })

  it('工作台关闭时挂着的等待：当场结束，不让对方等到超时', async () => {
    const { x } = await setup()
    const sid = await handshake(x.token)
    const h = hang(x.token, sid)
    await sleep(400)
    const t0 = Date.now()
    await bridge.stop()
    stopped = true
    await h.done
    expect(h.settled()).toBeDefined()
    expect(Date.now() - t0).toBeLessThan(2500)
    const s = h.settled()!
    // 正常返回、拿到报错、连接被断开都行；要的是它没有悬着
    if (s.how === 'response' && s.json?.error) expect(s.json.error.data?.code).toBe('SESSION_RESET')
  })

  it('没有人在等的时候重置：和以前一样，下一次调用用原来的会话接上，并带着通知', async () => {
    const { other, x, betaId } = await setup()
    const sid = await handshake(x.token)
    await bridge.setWorkspaceMembers(betaId, [other.id, x.id])
    const r = await post(x.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chat_channels', arguments: {} } }, sid)
    expect(r.status).toBe(200)
    const body = JSON.parse(r.text) as Settled['json']
    expect(body?.error).toBeUndefined()
    const parts = (body?.result?.content ?? []).map((p) => p.text ?? '')
    expect(parts.some((t) => t.includes('ws:' + betaId))).toBe(true)
    expect(parts.some((t) => t.startsWith('【通知】') && t.includes('用户调整了工作区「beta」能用的 AI'))).toBe(true)
  })
})
