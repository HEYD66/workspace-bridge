// T-50：团队侧栏按手动分组排成员、「移到分组」菜单的去处。纯函数
import { describe, expect, it } from 'vitest'
import { filterMembers, selectMembers, memberSections, moveMenuId, moveTargets } from '../src/renderer/src/lib/memberGroupSections'
import { eligibleIds, placeMemberPicker, sameIds, selectedMember, syncMemberDraft } from '../src/renderer/src/lib/memberPicker'

const agents = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]

it('活动筛选允许历史身份，滚出缓存后回退到全部；已离群的主脑同样无效', () => {
  const history = [...agents, { id: 'revoked' }]
  expect(selectedMember(history, 'revoked')?.id).toBe('revoked')
  expect(selectedMember(agents, 'revoked')?.id ?? null).toBeNull()
  expect(selectedMember(agents, null)).toBeUndefined()
  expect(selectedMember(agents.slice(1), 'a')).toBeUndefined()
  expect(selectedMember(agents, 'a')).toBe(agents[0])
})

describe('群聊选择器与外部名单同步', () => {
  const ids = ['a', 'b', 'c']
  const start = syncMemberDraft(null, ids, ['a', 'b'])
  it('未编辑时同步最新选择，忽略无效 ID 和排序变化', () => {
    expect(syncMemberDraft(start, ['b', 'c', 'a'], ['b', 'a'])).toBe(start)
    const next = syncMemberDraft(start, ids, ['c', 'gone'])
    expect(next).toMatchObject({ selected: ['c'], updated: false })
    expect(sameIds(next.base, next.selected)).toBe(true)
  })
  it('本地取消 a、勾选 c，外部取消 b、新增 d，合并而不覆盖', () => {
    const draft = { ...start, selected: ['b', 'c'] }
    const next = syncMemberDraft(draft, [...ids, 'd'], ['a', 'd'])
    expect(next).toMatchObject({ selected: ['c', 'd'], base: ['a', 'd'], updated: true })
    expect(syncMemberDraft(next, [...ids, 'd'], ['d', 'a'])).toBe(next)
    expect(start.selected).toEqual(['a', 'b'])
  })
  it('已选成员离开后不再参与确认；重新加入时不恢复过期选择', () => {
    const next = syncMemberDraft({ ...start, selected: ['a', 'b', 'c'] }, ['a', 'b'], ['a', 'b'])
    expect(next).toMatchObject({ selected: ['a', 'b'], updated: true })
    expect(syncMemberDraft(next, ids, ['b']).selected).toEqual(['b'])
    expect(eligibleIds(['b'], ['b', 'b', 'gone', 'lead'])).toEqual(['b'])
    expect(eligibleIds([], ['lead'])).toEqual([])
  })
})

describe('群聊浮层定位', () => {
  const phone = { offsetLeft: 0, offsetTop: 0, width: 320, height: 480 }
  it('桌面贴右、手机贴左、中间按钮平移进屏幕', () => {
    expect(placeMemberPicker({ left: 750, right: 850, bottom: 80 }, { ...phone, width: 1200 }, 288, 150)).toMatchObject({ side: 'right', left: 562 })
    expect(placeMemberPicker({ left: 14, right: 110, bottom: 80 }, phone, 292, 150)).toMatchObject({ side: 'left', left: 14 })
    expect(placeMemberPicker({ left: 96, right: 196, bottom: 80 }, phone, 292, 150)).toMatchObject({ side: 'shift', left: 8 })
  })
  it('软键盘、缩放导致可见区平移时，整体上移并限制高度，极矮时仍可滚动', () => {
    const view = { ...phone, offsetLeft: 40, offsetTop: 120, height: 280 }
    const pos = placeMemberPicker({ left: 20, right: 110, bottom: 250 }, view, 292, 150)
    expect(pos.left).toBeGreaterThanOrEqual(48)
    expect(pos.top).toBeGreaterThanOrEqual(128)
    expect(pos.top + pos.listHeight + 150).toBeLessThanOrEqual(392)
    const tiny = placeMemberPicker({ left: 70, right: 112, bottom: 188 }, { ...view, height: 120 }, 292, 164)
    expect(tiny).toMatchObject({ top: 128, maxHeight: 104, listHeight: 40 })
  })
})
const of = (m: Record<string, string>) => (id: string): string | null => m[id] ?? null
const shape = (s: ReturnType<typeof memberSections<{ id: string }>>): unknown => s?.map((x) => [x.id, x.name, x.collapsed, x.members.map((m) => m.id)])

describe('成员按分组排成段', () => {
  it('一个组都没建：返回 null（界面照原样平铺，没有「未分组」组头）', () => {
    expect(memberSections(agents, [], of({}), false)).toBeNull()
    // 没有组的时候，归属和「未分组折叠」都不该起作用
    expect(memberSections(agents, [], of({ a: 'g_gone' }), true)).toBeNull()
  })

  it('刚建一个空组：空组在前、人数 0，原来的成员都在最后的「未分组」', () => {
    expect(shape(memberSections(agents, [{ id: 'g1', name: '常用', collapsed: false }], of({}), false))).toEqual([
      ['g1', '常用', false, []],
      [null, '未分组', false, ['a', 'b', 'c', 'd']]
    ])
  })

  it('组按创建顺序，组内成员保持原列表先后；折叠状态原样带出来', () => {
    const groups = [
      { id: 'g1', name: '常用', collapsed: true },
      { id: 'g2', name: '备用', collapsed: false }
    ]
    expect(shape(memberSections(agents, groups, of({ d: 'g1', a: 'g1', c: 'g2' }), true))).toEqual([
      ['g1', '常用', true, ['a', 'd']],
      ['g2', '备用', false, ['c']],
      [null, '未分组', true, ['b']]
    ])
  })

  it('所有成员都进了组：不出「未分组」这一段', () => {
    const s = memberSections([{ id: 'a' }], [{ id: 'g1', name: '常用', collapsed: false }], of({ a: 'g1' }), false)
    expect(shape(s)).toEqual([['g1', '常用', false, ['a']]])
  })

  it('归属指向已经不在的组：当未分组；身份被吊销（不在列表里）：不占人数', () => {
    const s = memberSections([{ id: 'a' }, { id: 'b' }], [{ id: 'g1', name: '常用', collapsed: false }], of({ a: 'g_gone', b: 'g1', revoked: 'g1' }), false)
    expect(shape(s)).toEqual([
      ['g1', '常用', false, ['b']],
      [null, '未分组', false, ['a']]
    ])
  })
})

describe('「移到分组」菜单的去处', () => {
  const groups = [
    { id: 'g1', name: '常用', collapsed: false },
    { id: 'g2', name: '备用', collapsed: true }
  ]

  it('每个组一项，最后是未分组；现在所在的那一项标出来', () => {
    expect(moveTargets(groups, 'g2')).toEqual([
      { id: 'g1', name: '常用', current: false },
      { id: 'g2', name: '备用', current: true },
      { id: null, name: '未分组', current: false }
    ])
    expect(moveTargets(groups, null).map((t) => t.current)).toEqual([false, false, true])
    // 所在的组已经不在：按未分组算
    expect(moveTargets(groups, 'g_gone').map((t) => t.current)).toEqual([false, false, true])
  })

  it('菜单项 id：组是 member-move-to:<组 id>，未分组是 member-move-to:', () => {
    expect(moveMenuId('g1')).toBe('member-move-to:g1')
    expect(moveMenuId(null)).toBe('member-move-to:')
  })
})

it('按组名或成员名筛选后，批量勾选只影响匹配项', () => {
  const members = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]
  const hits = filterMembers(members, 'Work', ' ALP ')
  expect(filterMembers(members, 'Work', 'work')).toEqual(members)
  expect(hits).toEqual([members[0]])
  expect(selectMembers(['b', 'c'], hits, true)).toEqual(['b', 'c', 'a'])
  expect(selectMembers(['a', 'b', 'c'], hits, false)).toEqual(['b', 'c'])
  expect(selectMembers(['a', 'c'], members, true)).toEqual(['a', 'c', 'b'])
  expect(selectMembers(['a'], [], false)).toEqual(['a'])
})
