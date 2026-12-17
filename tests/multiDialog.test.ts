// 同一个身份在两个网页对话里同时干活（用户旧对话没关又开了新的）：两条主连接都在调工具时，各自的【通知】里提醒一次。
// 另外：只握手不调工具的空连接 5 分钟没请求就关，调过工具的照旧 30 分钟。真 Bridge、真 HTTP、真 MCP 客户端，时钟可注入
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import type { McpHttpServer } from '../src/core/httpServer'

let base: string
let bridge: Bridge
let url: string
let t = 1_000_000_000
const clients: Client[] = []

async function open(token: string, name: string, reader?: string, extraHeaders: Record<string, string> = {}): Promise<{ client: Client; sessionId: string }> {
  const c = new Client({ name, version: '1.0.0' })
  const tr = new StreamableHTTPClientTransport(new URL(reader ? `${url}?reader=${reader}` : url), { requestInit: { headers: { Authorization: `Bearer ${token}`, ...extraHeaders } } })
  await c.connect(tr)
  clients.push(c)
  return { client: c, sessionId: tr.sessionId ?? '' }
}

/** 调一次工具，返回【通知】块里「同一身份」那几行 */
async function sameIdentityNotices(c: Client): Promise<string[]> {
  const r = await c.callTool({ name: 'whoami', arguments: {} })
  expect(r.isError, JSON.stringify(r.content)).not.toBe(true)
  const texts = ((r.content as { type: string; text?: string }[]) ?? []).filter((p) => p.type === 'text').map((p) => p.text ?? '')
  const block = texts.find((x) => x.startsWith('【通知】'))
  // 通知只在最后一块
  if (block) expect(texts[texts.length - 1]).toBe(block)
  return (block ?? '').split('\n').filter((l) => l.includes('[同一身份]'))
}

const http = (): McpHttpServer => (bridge as unknown as { http: McpHttpServer }).http

beforeEach(async () => {
  t = 1_000_000_000
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-multi-dialog-'))
  fs.mkdirSync(path.join(base, 'alpha'), { recursive: true })
  bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoots: [path.join(base, 'alpha')], port: 0, userSkillsDir: path.join(base, 'skills'), sessions: { now: () => t } })
  await bridge.start()
  url = bridge.getState().mcpUrl
})

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await bridge.stop()
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('同一身份两个对话同时干活', () => {
  it('两条主连接都在调工具：两边各收到一次提醒（带对方客户端名和多久以前），之后不再重复', async () => {
    const a = bridge.createAgent('Twin')
    const old = await open(a.token, 'old-dialog')
    const neu = await open(a.token, 'new-dialog')
    // 只有旧对话在调：没有别的连接在干活
    expect(await sameIdentityNotices(old.client)).toEqual([])
    t += 20_000
    // 新对话也开始调：旧对话 20 秒前调过
    const n1 = await sameIdentityNotices(neu.client)
    expect(n1).toHaveLength(1)
    expect(n1[0]).toBe(
      '- [同一身份] 这个身份还有另一条连接也在调用工具（客户端：old-dialog，20 秒前）。如果是你自己开的另一个客户端，忽略这条；如果不是，可能是用户在另一个对话里也用着这个身份——动手前先 chat_read 看看群里那边在做什么，别两边做同一件事。'
    )
    t += 5_000
    const o1 = await sameIdentityNotices(old.client)
    expect(o1).toHaveLength(1)
    expect(o1[0]).toContain('客户端：new-dialog，5 秒前')
    // 每对连接只提醒一次
    t += 5_000
    expect(await sameIdentityNotices(old.client)).toEqual([])
    expect(await sameIdentityNotices(neu.client)).toEqual([])
    // 团队页：两条都「在用」
    const list = bridge.listAgentSessions(a.id)
    expect(list.filter((s) => s.active).map((s) => s.id).sort()).toEqual([old.sessionId, neu.sessionId].sort())
    // 3 分钟后都不算在用了
    t += 3 * 60_000 + 1_000
    expect(bridge.listAgentSessions(a.id).filter((s) => s.active)).toHaveLength(0)
  })

  it('一条主连接 + 一条副连接（带读者名）：都不提醒，副连接也不标「在用」', async () => {
    const a = bridge.createAgent('WithProxy')
    const main = await open(a.token, 'main-dialog')
    const proxy = await open(a.token, 'proxy-script', 'proxy')
    expect(await sameIdentityNotices(main.client)).toEqual([])
    expect(await sameIdentityNotices(proxy.client)).toEqual([])
    t += 1_000
    expect(await sameIdentityNotices(main.client)).toEqual([])
    expect(await sameIdentityNotices(proxy.client)).toEqual([])
    const list = bridge.listAgentSessions(a.id)
    expect(list.find((s) => s.id === main.sessionId)?.active).toBe(true)
    expect(list.find((s) => s.id === proxy.sessionId)?.active).toBeUndefined()
  })

  it('另一条超过 3 分钟没调工具：这边调不提醒；那边回来再调时，这边刚调过，那边收到提醒', async () => {
    const a = bridge.createAgent('Stale')
    const first = await open(a.token, 'first-dialog')
    const second = await open(a.token, 'second-dialog')
    expect(await sameIdentityNotices(first.client)).toEqual([])
    t += 3 * 60_000 + 1_000
    expect(await sameIdentityNotices(second.client)).toEqual([])
    t += 2_000
    const back = await sameIdentityNotices(first.client)
    expect(back).toHaveLength(1)
    expect(back[0]).toContain('客户端：second-dialog，2 秒前')
  })

  it('T-54：每次调用都新开一条连接的客户端（旧连接没关掉）不提醒；之后真的有两条交替在用照样提醒', async () => {
    const a = bridge.createAgent('PerCall')
    for (let i = 0; i < 4; i++) {
      t += 3_000
      const c = await open(a.token, 'cli')
      t += 500
      expect(await sameIdentityNotices(c.client)).toEqual([])
    }
    // 最后两条交替用：后建的那条之后，前一条又调了工具，算同时在用
    t += 3_000
    const x = await open(a.token, 'cli-x')
    t += 500
    expect(await sameIdentityNotices(x.client)).toEqual([])
    t += 1_000
    const y = await open(a.token, 'cli-y')
    t += 500
    expect(await sameIdentityNotices(y.client)).toEqual([])
    t += 1_000
    expect((await sameIdentityNotices(x.client)).join('\n')).toContain('客户端：cli-y')
  })

  it('别的身份在调工具不算', async () => {
    const a = bridge.createAgent('One')
    const b = bridge.createAgent('Two')
    const ac = await open(a.token, 'a-dialog')
    const bc = await open(b.token, 'b-dialog')
    expect(await sameIdentityNotices(ac.client)).toEqual([])
    expect(await sameIdentityNotices(bc.client)).toEqual([])
  })

  it('本机代理按任务线开的几条连接（握手带 X-WB-Acp: 1）互相不提醒；它和一条普通连接之间照样提醒', async () => {
    const a = bridge.createAgent('Coder')
    const ACP = { 'X-WB-Acp': '1' }
    const t1 = await open(a.token, 'claude-agent', undefined, ACP)
    const t2 = await open(a.token, 'claude-agent', undefined, ACP)
    expect(await sameIdentityNotices(t1.client)).toEqual([])
    t += 5_000
    expect(await sameIdentityNotices(t2.client)).toEqual([])
    t += 5_000
    expect(await sameIdentityNotices(t1.client)).toEqual([])
    // 用户又拿同一个身份开了个网页对话：那是别人，要提醒
    const web = await open(a.token, 'web-dialog')
    t += 5_000
    const w = await sameIdentityNotices(web.client)
    expect(w.length).toBeGreaterThan(0)
    expect(w.join('\n')).toContain('客户端：claude-agent')
    t += 5_000
    expect((await sameIdentityNotices(t1.client)).join('\n')).toContain('客户端：web-dialog')
  })
})

describe('空连接早点关', () => {
  it('握手后没调过工具的连接 5 分钟没请求就关（写明原因）；调过工具的留着，30 分钟才关；被关的再来请求照样原地接上', async () => {
    const a = bridge.createAgent('Probe')
    const empty = await open(a.token, 'probe')
    await empty.client.listTools() // 列工具不算调工具
    const busy = await open(a.token, 'worker')
    expect(await sameIdentityNotices(busy.client)).toEqual([])

    t += 4 * 60_000
    await http().sweepIdle()
    expect(bridge.listAgentSessions(a.id).map((s) => s.id).sort()).toEqual([empty.sessionId, busy.sessionId].sort())

    t += 60_000 + 1_000
    await http().sweepIdle()
    expect(bridge.listAgentSessions(a.id).map((s) => s.id)).toEqual([busy.sessionId])
    const closed = (http() as unknown as { closedSessions: Map<string, { reason?: string; revivable: boolean }> }).closedSessions.get(empty.sessionId)
    expect(closed).toEqual({ agentId: a.id, reason: '握手后一直没调用工具，5 分钟没有请求', clientName: 'probe', revivable: true })

    // 被关的那条又来请求：用原来的 id 原地接上，调工具照常
    const again = await empty.client.callTool({ name: 'whoami', arguments: {} })
    expect(again.isError).not.toBe(true)
    expect(bridge.listAgentSessions(a.id).map((s) => s.id)).toContain(empty.sessionId)

    // 调过工具的：从最后一次请求起 30 分钟才关
    t += 24 * 60_000
    await http().sweepIdle()
    expect(bridge.listAgentSessions(a.id).map((s) => s.id)).toContain(busy.sessionId)
    t += 60_000
    await http().sweepIdle()
    expect(bridge.listAgentSessions(a.id).map((s) => s.id)).not.toContain(busy.sessionId)
    expect((http() as unknown as { closedSessions: Map<string, { reason?: string }> }).closedSessions.get(busy.sessionId)?.reason).toBe('超过 30 分钟没有请求')
  })
})
