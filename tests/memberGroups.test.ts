import { describe, expect, it, vi } from 'vitest'
import { createMemberGroupStore, MEMBER_GROUPS_KEY } from '../src/renderer/src/lib/memberGroups'

function device(initial?: string) {
  const disk = new Map<string, string>(initial === undefined ? [] : [[MEMBER_GROUPS_KEY, initial]])
  const storage = { getItem: (k: string) => disk.get(k) ?? null, setItem: vi.fn((k: string, v: string) => { disk.set(k, v) }) }
  let n = 0
  const window = () => createMemberGroupStore(() => storage, () => `g_${++n}`)
  return { disk, storage, window }
}

describe('AI 成员的手动分组只记界面偏好', () => {
  it('首次没有组、不写盘；新组按创建顺序，成员只按 id 归到一个组', () => {
    const d = device(), s = d.window(), a = s.actions
    expect(s.getSnapshot().groups).toEqual([])
    expect(d.storage.setItem).not.toHaveBeenCalled()
    const work = a.create('  常用 '), old = a.create('旧实例')
    a.move('agent-A', work); a.move('agent-A', old); a.move('agent-B', work)
    a.rename(work, '主力')
    expect(s.getSnapshot().groups.map((g) => g.name)).toEqual(['主力', '旧实例'])
    expect([...s.getSnapshot().membership]).toEqual([['agent-A', old], ['agent-B', work]])
    a.move('agent-A', null)
    expect(s.getSnapshot().membership.has('agent-A')).toBe(false)
  })
  it('重开恢复折叠、分组和成员；解散只去掉本组的归属，不影响别的组', () => {
    const d = device(), a = d.window().actions
    const work = a.create('常用'), idle = a.create('备用')
    a.move('A', work); a.move('B', idle); a.toggle(work); a.toggle(null)
    const again = d.window()
    expect(again.getSnapshot().groups[0]).toEqual({ id: work, name: '常用', collapsed: true })
    expect(again.getSnapshot().ungroupedCollapsed).toBe(true)
    expect(again.getSnapshot().membership.get('A')).toBe(work)
    again.actions.remove(work)
    expect([...again.getSnapshot().membership]).toEqual([['B', idle]])
    again.actions.remove(idle)
    expect(d.window().getSnapshot().groups).toEqual([])
    expect(d.window().getSnapshot().ungroupedCollapsed).toBe(false)
    expect([...d.disk.keys()]).toEqual([MEMBER_GROUPS_KEY])
  })
  it('保留系统未分组；空白、重名、超长、已解散的目标都不改已保存的数据', () => {
    const d = device(), s = d.window(), a = s.actions
    const g = a.create('Common'), other = a.create('另一个'), saved = d.disk.get(MEMBER_GROUPS_KEY)
    for (const name of [' ', '未分组', ' common ', 'x'.repeat(41), 'a\nb']) expect(() => a.create(name)).toThrow()
    expect(() => a.rename(other, 'COMMON')).toThrow()
    expect(() => a.move('A', 'gone')).toThrow()
    expect(() => a.remove('gone')).toThrow()
    expect(d.disk.get(MEMBER_GROUPS_KEY)).toBe(saved)
    a.rename(g, 'common') // 同一组仅改大小写，不算重名
    expect(s.getSnapshot().groups[0].name).toBe('common')
  })
  it('损坏的本机数据不会挡住团队列表；不接受孤立归属和异常字段，也不按成员显示名猜分组', () => {
    expect(device('{').window().getSnapshot().groups).toEqual([])
    const d = device(JSON.stringify({ groups: [{ id: 'g', name: '在用', token: 'not-a-real-token' }, { id: 'g2', name: '在用' }, null], membership: [['agent-id', 'g'], ['other', 'missing'], 1], unknown: true }))
    const s = d.window()
    expect(s.getSnapshot().groups).toEqual([{ id: 'g', name: '在用', collapsed: false }])
    expect([...s.getSnapshot().membership]).toEqual([['agent-id', 'g']])
    s.actions.toggle('g')
    expect(d.disk.get(MEMBER_GROUPS_KEY)).not.toMatch(/token|unknown|missing/)
  })
  it('另一窗口的既有修改先读再写；相同快照不重复通知', () => {
    const d = device(), first = d.window(), other = d.window(), notify = vi.fn()
    const unsub = first.subscribe(notify)
    const one = first.actions.create('一'), two = other.actions.create('二')
    first.actions.move('A', one); other.refresh()
    expect(other.getSnapshot().groups.map((g) => g.id)).toEqual([one, two])
    expect(other.getSnapshot().membership.get('A')).toBe(one)
    notify.mockClear(); first.refresh(); first.actions.move('A', one)
    expect(notify).not.toHaveBeenCalled(); unsub()
  })
  it('保存失败不假装移动成功；读取不了不覆盖已有偏好', () => {
    const d = device(), s = d.window(), g = s.actions.create('常用')
    const before = d.disk.get(MEMBER_GROUPS_KEY)
    d.storage.setItem.mockImplementationOnce(() => { throw new Error('full') })
    expect(() => s.actions.move('A', g)).toThrow('未保存')
    expect(s.getSnapshot().membership.has('A')).toBe(false)
    expect(d.disk.get(MEMBER_GROUPS_KEY)).toBe(before)
    const fail = createMemberGroupStore(() => { throw new Error('blocked') })
    expect(fail.getSnapshot().groups).toEqual([])
    expect(() => fail.actions.create('别的')).toThrow('未保存')
  })
})

it('统一收起和展开只保存一次，保留分组归属', () => {
  const d = device(), a = d.window().actions
  const group = a.create('测试组')
  a.create('空组')
  a.move('ai', group)
  for (const collapsed of [true, false]) {
    d.storage.setItem.mockClear()
    a.collapseAll(collapsed)
    expect(d.storage.setItem).toHaveBeenCalledTimes(1)
    const snapshot = d.window().getSnapshot()
    expect(snapshot.groups.map((g) => g.collapsed)).toEqual([collapsed, collapsed])
    expect(snapshot.ungroupedCollapsed).toBe(collapsed)
    expect(snapshot.membership.get('ai')).toBe(group)
  }
})
