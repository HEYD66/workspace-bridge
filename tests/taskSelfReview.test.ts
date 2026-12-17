// 任务防自审：只有执行者本人能提交审查 / 标完成（用户不受限）；不能审查自己的交付，也不能审查自己提交审查的那一版
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Actor } from '../src/core/memory'
import { TaskStore } from '../src/core/tasks'

const USER: Actor = { id: 'user', name: '用户', kind: 'user' }
const BOSS: Actor = { id: 'a_boss', name: '协调员', kind: 'agent' }
const WORKER: Actor = { id: 'a_worker', name: '执行者', kind: 'agent' }
const OTHER: Actor = { id: 'a_other', name: '路人', kind: 'agent' }
const names: Record<string, string> = { a_boss: '协调员', a_worker: '执行者', a_other: '路人' }

let base: string
let store: TaskStore
let notices: { target: string; text: string }[]

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-selfreview-'))
  notices = []
  store = new TaskStore(path.join(base, 'tasks.json'), { nameOf: (id) => names[id], notify: (target, text) => notices.push({ target, text }) })
})

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
})

describe('任务防自审', () => {
  it('合法流程：A 派给 B → B 提交 review → A 审查通过 done；审查通知用 task_update(action=review, decision=accept|reject)', () => {
    const t = store.create(BOSS, { title: '派活', assigneeId: WORKER.id })
    expect(store.update(WORKER, t.ref, { status: 'review', result: '做完了，见 src/x.ts' }).status).toBe('review')
    const n = notices.find((x) => x.target === BOSS.id)!
    expect(n.text).toContain('请用 task_update(action=review, decision=accept|reject) 处理')
    expect(n.text).not.toContain('task_review')
    expect(store.review(BOSS, t.ref, 'accept').status).toBe('done')
  })

  it('非执行者不能替别人提交审查或标完成：路人和派活的人都报 FORBIDDEN，任务不变', () => {
    const t = store.create(BOSS, { title: '派活', assigneeId: WORKER.id })
    const before = store.get(t.ref).history.length
    expect(() => store.update(OTHER, t.ref, { status: 'review', result: 'x' })).toThrow(/FORBIDDEN.*执行者是 执行者/)
    expect(() => store.update(OTHER, t.ref, { status: 'done', result: 'x' })).toThrow(/FORBIDDEN/)
    expect(() => store.update(BOSS, t.ref, { status: 'review', result: 'x' })).toThrow(/FORBIDDEN.*你是审查人/)
    expect(() => store.update(BOSS, t.ref, { status: 'done' })).toThrow(/FORBIDDEN.*你是审查人/)
    expect(store.get(t.ref).status).toBe('todo')
    expect(store.get(t.ref).history).toHaveLength(before)
  })

  it('没有执行者的任务不能直接提交审查 / 标完成，认领后可以', () => {
    const u = store.create(USER, { title: '没人做' })
    expect(() => store.update(WORKER, u.ref, { status: 'done' })).toThrow(/FORBIDDEN.*task_claim/)
    store.claim(WORKER, u.ref)
    expect(store.update(WORKER, u.ref, { status: 'done', result: 'ok' }).status).toBe('done')
  })

  it('先自己认领提交审查、再指派给别人：不能审查自己提交的那一版；执行者重新提交后可以审', () => {
    const t = store.create(BOSS, { title: '绕路自审' })
    store.claim(BOSS, t.ref)
    expect(store.update(BOSS, t.ref, { status: 'review', result: '我自己做的' }).status).toBe('review')
    store.assign(BOSS, t.ref, WORKER.id)
    expect(store.get(t.ref).status).toBe('review')
    expect(() => store.review(BOSS, t.ref, 'accept')).toThrow(/FORBIDDEN.*你提交审查的/)
    expect(store.get(t.ref).status).toBe('review')
    store.update(WORKER, t.ref, { status: 'review', result: '执行者复核后重新提交' })
    expect(store.review(BOSS, t.ref, 'accept').status).toBe('done')
  })

  it('执行者不能审查自己的交付，报错里写明审查人', () => {
    const t = store.create(BOSS, { title: '派活', assigneeId: WORKER.id })
    store.update(WORKER, t.ref, { status: 'review', result: '交付' })
    expect(() => store.review(WORKER, t.ref, 'accept')).toThrow(/FORBIDDEN.*审查人是 协调员/)
  })

  it('用户不受限：可以替执行者提交审查、审查通过', () => {
    const t = store.create(BOSS, { title: '派活', assigneeId: WORKER.id })
    expect(store.update(USER, t.ref, { status: 'review', result: '用户代交' }).status).toBe('review')
    expect(store.review(USER, t.ref, 'accept').status).toBe('done')
  })
})
