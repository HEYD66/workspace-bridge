// T-19：点系统通知跳到画布上哪张卡片。通知说的是「事情在哪个项目 + 哪个 AI」，卡片在 AI 归属的项目框里，两个项目可以不一样
import { describe, expect, it } from 'vitest'
import type { MemberStatus, TaskItem } from '../src/core/types'
import { attentionMessage, attentionNavId, AttentionTracker, collectAttention, parseAttentionNavId } from '../src/shared/attentionNotify'
import { buildBoard, cardKey, LOBBY_GROUP, type BoardInput } from '../src/renderer/src/lib/canvasBoard'
import { locateAgentCard, missingCardText, pickAgentCard } from '../src/renderer/src/lib/canvasTarget'
import { getNav, navFromRequest, navigate } from '../src/renderer/src/lib/nav'

const agent = (id: string) => ({ id, name: `AI-${id}`, color: '#123456' })
const WS = [
  { id: 'w_a', name: '项目A' },
  { id: 'w_b', name: '项目B' }
]
let n = 0
const task = (patch: Partial<TaskItem>): TaskItem =>
  ({ id: `t_${++n}`, ref: `T-${n}`, title: `任务 ${n}`, description: '', status: 'in_progress', priority: 'normal', createdBy: 'user', createdAt: 1, updatedAt: n, history: [], ...patch }) as TaskItem
const online = (tasks: MemberStatus['tasks'] = []): MemberStatus => ({ status: 'waiting', sessions: 1, tasks }) as MemberStatus
const ask = (by: string): TaskItem['questions'] => [{ id: 'q1', text: '用蓝色还是绿色？', askedBy: by, askedAt: 5, status: 'open' }] as TaskItem['questions']

/** 主进程那头：从各项目的画布数据里算出该弹的通知，点它时发出去的 id */
function clickedNavId(input: BoardInput): string {
  const board = buildBoard(input)
  const sources = input.workspaces.map((w) => ({ workspaceId: w.id, workspaceName: w.name, model: board.models[w.id] }))
  const tracker = new AttentionTracker()
  tracker.update([], false)
  const msg = attentionMessage(tracker.update(collectAttention(sources), false))
  expect(msg).not.toBeNull()
  return attentionNavId(msg!.target)
}

describe('通知的画布目标 id', () => {
  it('「项目 id:AI id」，拆得回来；不是这个格式的不认', () => {
    expect(attentionNavId({ workspaceId: 'w_b', cardId: 'a1' })).toBe('w_b:a1')
    expect(parseAttentionNavId('w_b:a1')).toEqual({ workspaceId: 'w_b', agentId: 'a1' })
    // AI 的 id 是 UUID，带连字符不带冒号；只在第一个冒号处拆
    expect(parseAttentionNavId('w_5c454fac:aab18225-ee29-4d53-b4b8-a758fc19b621')).toEqual({ workspaceId: 'w_5c454fac', agentId: 'aab18225-ee29-4d53-b4b8-a758fc19b621' })
    for (const bad of [undefined, '', 'w_b', ':a1', 'w_b:']) expect(parseAttentionNavId(bad), String(bad)).toBeUndefined()
  })
})

describe('按 AI 找它现在真正的那张卡', () => {
  it('跨项目：AI 归项目 A，在项目 B 的任务里提问。通知说的是 B，卡片在 A 框里，要找到 A 里那张', () => {
    // a 手上进行中的活在 A（归属按这个定），同时在 B 的一个任务里提了问题
    const input: BoardInput = {
      agents: [agent('a'), agent('b')],
      workspaces: WS,
      memberStatus: { a: online([{ ref: 'T-1', title: 'A 的活', workspaceId: 'w_a' }]) },
      tasksByWs: {
        w_a: [task({ ref: 'T-1', title: 'A 的活', assigneeId: 'a' })],
        w_b: [task({ ref: 'T-7', title: 'B 的活', assigneeId: 'a', questions: ask('a') })]
      }
    }
    const id = clickedNavId(input)
    // 通知带的项目是事情所在的 B
    expect(id).toBe('w_b:a')
    const target = parseAttentionNavId(id)!
    const found = locateAgentCard(input, target.agentId)
    expect(found).toEqual({ found: true, key: cardKey('a', 'w_a'), groupId: 'w_a' })
    // 画布页手上有现成的图：直接在图里找，结果一样
    expect(pickAgentCard(buildBoard(input), input.agents, target.agentId)).toEqual(found)
    // 原来的拼法「AI@事情所在的项目」在画布上没有这张卡：这就是点了没反应的原因
    const keys = buildBoard(input).cards.map((c) => c.key)
    expect(keys).toContain(cardKey('a', 'w_a'))
    expect(keys).not.toContain(cardKey(target.agentId, target.workspaceId))

    // 从点通知那一头走：主进程发的 app:navigate 到了界面，id 原样进导航，画布页读到的就是这一串，拆出来还是那个 AI
    const to = navFromRequest({ section: 'canvas', id })
    expect(to).toEqual({ section: 'canvas', id: 'w_b:a' })
    navigate(to!)
    expect(getNav()).toEqual({ section: 'canvas', id: 'w_b:a' })
    expect(locateAgentCard(input, parseAttentionNavId(getNav().id)!.agentId)).toEqual(found)
    // 画布页用完会清掉，同一条通知再点一次还能再跳
    navigate({ section: 'canvas', id: undefined })
    expect(getNav().id).toBeUndefined()
    navigate(navFromRequest({ section: 'canvas', id })!)
    expect(getNav().id).toBe('w_b:a')
  })

  it('跳转请求：分区不认识的不跳；没带 id 的只切分区', () => {
    expect(navFromRequest({ section: 'nope', id: 'x' })).toBeUndefined()
    expect(navFromRequest(undefined)).toBeUndefined()
    expect(navFromRequest({ section: 'group', id: 'ws:w_a' })).toEqual({ section: 'group', id: 'ws:w_a' })
    expect(navFromRequest({ section: 'canvas' })).toEqual({ section: 'canvas' })
  })

  it('同项目：和原来拼出来的是同一张', () => {
    const input: BoardInput = { agents: [agent('a')], workspaces: WS, memberStatus: { a: online() }, tasksByWs: { w_b: [task({ assigneeId: 'a', questions: ask('a') })] } }
    const target = parseAttentionNavId(clickedNavId(input))!
    expect(locateAgentCard(input, target.agentId)).toEqual({ found: true, key: cardKey(target.agentId, target.workspaceId), groupId: 'w_b' })
  })

  it('哪个项目都不沾的 AI：卡片在「没在项目里」那个框', () => {
    const input: BoardInput = { agents: [agent('a')], workspaces: WS, memberStatus: { a: online() }, tasksByWs: {} }
    expect(locateAgentCard(input, 'a')).toEqual({ found: true, key: cardKey('a', LOBBY_GROUP), groupId: LOBBY_GROUP })
  })

  it('卡片不在了：身份被吊销、被收纳、离线不画，各说各的原因', () => {
    const input: BoardInput = { agents: [agent('a'), agent('b')], workspaces: WS, memberStatus: { a: online() }, tasksByWs: {} }
    const revoked = locateAgentCard(input, 'gone')
    expect(revoked).toEqual({ found: false, reason: 'revoked' })
    const archived = locateAgentCard({ ...input, archived: ['a'] }, 'a')
    expect(archived).toEqual({ found: false, reason: 'archived', name: 'AI-a' })
    // b 没连着：离线
    const hidden = locateAgentCard({ ...input, hideOffline: true }, 'b')
    expect(hidden).toEqual({ found: false, reason: 'hidden', name: 'AI-b' })
    for (const miss of [revoked, archived, hidden]) {
      if (miss.found) throw new Error('unreachable')
      expect(missingCardText(miss)).toMatch(/卡片/)
    }
    expect(missingCardText({ found: false, reason: 'archived', name: 'AI-a' })).toContain('AI-a')
  })

  it('收纳着或离线不画的 AI，只要还有事等用户，卡片照画，照样找得到', () => {
    const input: BoardInput = { agents: [agent('a')], workspaces: WS, tasksByWs: { w_b: [task({ assigneeId: 'a', questions: ask('a') })] }, archived: ['a'], hideOffline: true }
    expect(locateAgentCard(input, 'a')).toEqual({ found: true, key: cardKey('a', 'w_b'), groupId: 'w_b' })
  })
})
