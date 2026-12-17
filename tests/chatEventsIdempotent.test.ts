// 一线痛点：任务线里积压的自动事件（kind=event）不再被默认收信吐出、不再挤占点名；chat_send 的 client_msg_id 持久化幂等
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ChatStore, type ChatMember, type ChatSender } from '../src/core/chat'
import { ToolError } from '../src/core/fileTools'

let base: string

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-chat-ev-'))
})

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
})

const members: ChatMember[] = [
  { id: 'a_alice', name: 'Alice' },
  { id: 'a_bob', name: 'Bob' }
]
const ALICE: ChatSender = { kind: 'agent', id: 'a_alice', name: 'Alice' }
const store = (): ChatStore => new ChatStore({ dir: path.join(base, 'chat'), members: () => members })
const task = { id: 't_0123456789', ref: 'T-61', title: '值守客户端' }
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const codeOf = (fn: () => unknown): string => {
  try {
    fn()
    return 'OK'
  } catch (e) {
    return e instanceof ToolError ? e.code : String(e)
  }
}

describe('任务线积压事件不挤占默认收信', () => {
  it('任务线只有事件：chat_wait 不唤醒、不返回旧事件，超时后已读位置越过这些事件', async () => {
    const s = store()
    const r = s.ensureTaskThread('w_demo', task, ['a_alice', 'a_bob'])!
    s.postEvent(r.id, ALICE, '创建了任务 T-61')
    s.postEvent(r.id, ALICE, '认领了这个任务')
    const res = await s.receive('a_bob', { channels: ['general', r.id], timeoutMs: 300, batchMs: 120 })
    expect(res.messages).toEqual([])
    expect(res.timed_out).toBe(true)
    expect(s.cursor('a_bob', r.id)).toBe(2)
    // 再等一次也不会把旧事件读出来
    const again = await s.receive('a_bob', { channels: ['general', r.id], timeoutMs: 0 })
    expect(again.messages).toEqual([])
  })

  it('积压 35 条旧事件 + 1 条新点名：120ms 合批下一次返回点名消息，不带旧事件、不误报 timed_out', async () => {
    const s = store()
    const r = s.ensureTaskThread('w_demo', task, ['a_alice', 'a_bob'])!
    for (let i = 0; i < 35; i++) s.postEvent(r.id, ALICE, `旧事件 ${i + 1}`)
    const t0 = Date.now()
    const p = s.receive('a_bob', { channels: ['general', r.id], timeoutMs: 3000, batchMs: 120 })
    await sleep(20)
    const sent = s.send(ALICE, { text: '@Bob 请核对这一项' }, r.id)
    const res = await p
    expect(res.messages.map((m) => m.id)).toEqual([sent.id])
    expect(res.messages.some((m) => m.kind === 'event')).toBe(false)
    expect(res.timed_out).toBeUndefined()
    expect(res.woken_by).toBe('message')
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(s.cursor('a_bob', r.id)).toBe(sent.seq)
  })

  it('确认模式：next_ack 只记点名消息，旧事件照样被越过，ack 后已读位置到点名那条', async () => {
    const s = store()
    const r = s.ensureTaskThread('w_demo', task, ['a_alice', 'a_bob'])!
    for (let i = 0; i < 35; i++) s.postEvent(r.id, ALICE, `旧事件 ${i + 1}`)
    const sent = s.send(ALICE, { text: '@Bob 确认模式' }, r.id)
    const res = await s.receive('a_bob', { channels: ['general', r.id], timeoutMs: 1000, batchMs: 120, confirm: true })
    expect(res.messages.map((m) => m.id)).toEqual([sent.id])
    expect(res.next_ack?.[r.id]).toBe(sent.seq)
    const after = await s.receive('a_bob', { channels: ['general', r.id], timeoutMs: 0, ack: res.next_ack })
    expect(after.messages).toEqual([])
    expect(s.cursor('a_bob', r.id)).toBe(sent.seq)
  })

  it('显式查单条任务线（只给这个频道、或给 after）仍然看得到事件', () => {
    const s = store()
    const r = s.ensureTaskThread('w_demo', task, ['a_alice', 'a_bob'])!
    s.postEvent(r.id, ALICE, '创建了任务 T-61')
    expect(s.read('a_bob', { channels: [r.id], markRead: false }).messages.map((m) => m.kind)).toEqual(['event'])
    expect(s.read('a_bob', { channels: [r.id], after: 0, markRead: false }).messages.map((m) => m.text)).toEqual(['创建了任务 T-61'])
    // 默认跨频道收信不带
    expect(s.read('a_bob', { channels: ['general', r.id], markRead: false }).messages).toEqual([])
  })
})

describe('chat_send 的 client_msg_id 幂等', () => {
  it('同键同载荷返回同一条、频道条数不增；同键异载荷报 CONFLICT；重建 ChatStore 后仍幂等', () => {
    const s = store()
    const first = s.send(ALICE, { text: '只发一次', clientMsgId: 'cm_001' })
    const again = s.send(ALICE, { text: '只发一次', clientMsgId: 'cm_001' })
    expect(again.id).toBe(first.id)
    expect(s.lastSeq('general')).toBe(first.seq)
    expect(codeOf(() => s.send(ALICE, { text: '换了内容', clientMsgId: 'cm_001' }))).toBe('CONFLICT')
    expect(s.lastSeq('general')).toBe(first.seq)

    const reopened = store()
    const third = reopened.send(ALICE, { text: '只发一次', clientMsgId: 'cm_001' })
    expect(third.id).toBe(first.id)
    expect(reopened.lastSeq('general')).toBe(first.seq)
    expect(codeOf(() => reopened.send(ALICE, { text: '换了内容', clientMsgId: 'cm_001' }))).toBe('CONFLICT')
  })

  it('键按发送者和频道区分；不带键照常每次新增；键格式不对报 INVALID_ARGS', () => {
    const s = store()
    const BOB: ChatSender = { kind: 'agent', id: 'a_bob', name: 'Bob' }
    const a = s.send(ALICE, { text: '同一句', clientMsgId: 'k1' })
    const b = s.send(BOB, { text: '同一句', clientMsgId: 'k1' })
    expect(b.id).not.toBe(a.id)
    const n1 = s.send(ALICE, { text: '没带键' })
    const n2 = s.send(ALICE, { text: '没带键' })
    expect(n2.id).not.toBe(n1.id)
    expect(codeOf(() => s.send(ALICE, { text: 'x', clientMsgId: 'bad id with space' }))).toBe('INVALID_ARGS')
  })
})
