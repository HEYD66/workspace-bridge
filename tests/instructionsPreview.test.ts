// 团队页「看它连上时收到什么」（bridge.instructionsPreview）：和真实握手拿到的一样，而且没有副作用——
// 不领走新人的「先报到一次」、不进会话列表、不记活动、不动记忆和已读位置（lead-dsh，12-04）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { CHECKIN_FIRST } from '../src/core/dutyEntry'

let base: string
let bridge: Bridge
let url: string
const clients: Client[] = []

async function open(token: string): Promise<{ ins: string; tools: string[] }> {
  const c = new Client({ name: 'preview-real', version: '1.0.0' })
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  clients.push(c)
  const tools = (await c.listTools()).tools.map((t) => t.name)
  return { ins: c.getInstructions() ?? '', tools }
}

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-brief-preview-'))
  fs.mkdirSync(path.join(base, 'alpha'), { recursive: true })
  bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoots: [path.join(base, 'alpha')], port: 0, userSkillsDir: path.join(base, 'skills') })
  await bridge.start()
  url = bridge.getState().mcpUrl
})

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await bridge.stop()
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('开场说明预览', () => {
  it('和真实握手一致：说明全文、工具清单都一样；值守新人的预览里也写着「先报到一次」', async () => {
    const a = bridge.createAgent('Fresh', undefined, undefined, { duty: true })
    const p = await bridge.instructionsPreview(a.id)
    expect(p.instructions).toContain(CHECKIN_FIRST)
    const real = await open(a.token)
    expect(p.instructions).toBe(real.ins)
    expect(p.tools.map((t) => t.name)).toEqual(real.tools)
    expect(p.tools.every((t) => typeof t.description === 'string')).toBe(true)
  })

  it('没有副作用：预览几次以后，真正的第一次握手照样拿到「先报到一次」；会话列表、活动记录都不变', async () => {
    const a = bridge.createAgent('Newbie', undefined, undefined, { duty: true })
    const eventsBefore = bridge.log.recent(10_000).length
    for (let i = 0; i < 3; i++) await bridge.instructionsPreview(a.id)
    expect(bridge.listAgentSessions(a.id)).toEqual([])
    expect(bridge.log.recent(10_000).length).toBe(eventsBefore)
    const first = await open(a.token)
    expect(first.ins).toContain(CHECKIN_FIRST)
    // 真的领走以后：预览也如实显示「领不到」（和第二条真实连接看到的一样）
    const p = await bridge.instructionsPreview(a.id)
    expect(p.instructions).not.toContain(CHECKIN_FIRST)
    expect(p.instructions).toBe((await open(a.token)).ins)
  })

  it('三个工具档：工具个数和真实 listTools 一样', async () => {
    for (const lite of [false, true, 'chat'] as const) {
      const a = bridge.createAgent(`Tier-${String(lite)}`)
      await bridge.updateAgent(a.id, { lite } as never)
      const p = await bridge.instructionsPreview(a.id)
      const real = await open(a.token)
      expect(p.tools.length, `lite=${String(lite)}`).toBe(real.tools.length)
      expect(p.instructions).toBe(real.ins)
    }
  })

  it('吊销的身份：报错，不建任何东西', async () => {
    const a = bridge.createAgent('Gone')
    await bridge.removeAgent(a.id)
    await expect(bridge.instructionsPreview(a.id)).rejects.toThrow(/不存在|吊销/)
  })
})
