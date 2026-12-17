// 团队侧栏：按手动分组把 AI 成员排成一段一段，和「移到分组」菜单里列哪些去处（T-50）。
// 纯函数，界面和测试用同一份；分组数据本身在 memberGroups.ts，这里不读不写

interface GroupLike {
  id: string
  name: string
  collapsed: boolean
}

export const UNGROUPED_NAME = '未分组'

export interface MemberSection<A> {
  /** 自建组的 id；null 是「未分组」那一段 */
  id: string | null
  name: string
  collapsed: boolean
  members: A[]
}

/**
 * 一个组都没建：返回 null，界面照原来的样子平铺，不出「未分组」这个组头。
 * 建过组：自建组按创建顺序各一段（空组也有，好让人看到它、往里移）；剩下的成员排在最后的「未分组」一段，
 * 没有剩下的就不出这一段。组内成员保持原列表里的先后。归属指向一个已经不在的组，当未分组
 */
export function memberSections<A extends { id: string }>(agents: readonly A[], groups: readonly GroupLike[], groupOf: (agentId: string) => string | null, ungroupedCollapsed: boolean): MemberSection<A>[] | null {
  if (groups.length === 0) return null
  const byGroup = new Map<string, A[]>(groups.map((g) => [g.id, []]))
  const rest: A[] = []
  for (const a of agents) {
    const g = groupOf(a.id)
    const list = g === null ? undefined : byGroup.get(g)
    if (list) list.push(a)
    else rest.push(a)
  }
  const out: MemberSection<A>[] = groups.map((g) => ({ id: g.id, name: g.name, collapsed: g.collapsed, members: byGroup.get(g.id) ?? [] }))
  if (rest.length > 0) out.push({ id: null, name: UNGROUPED_NAME, collapsed: ungroupedCollapsed, members: rest })
  return out
}

export interface MoveTarget {
  id: string | null
  name: string
  /** 成员现在就在这里：菜单里列出来但点不了 */
  current: boolean
}

export function filterMembers<A extends { name: string }>(members: A[], groupName: string, query: string): A[] {
  const q = query.trim().toLowerCase()
  if (!q || groupName.toLowerCase().includes(q)) return members
  return members.filter((a) => a.name.toLowerCase().includes(q))
}

export function selectMembers(current: string[], targets: { id: string }[], checked: boolean): string[] {
  const next = new Set(current)
  for (const { id } of targets) {
    if (checked) next.add(id)
    else next.delete(id)
  }
  return [...next]
}

/** 「移到分组」菜单的去处：每个自建组，最后是「未分组」。current 给的是成员现在的组（未分组是 null） */
export function moveTargets(groups: readonly GroupLike[], current: string | null): MoveTarget[] {
  const here = current !== null && groups.some((g) => g.id === current) ? current : null
  return [...groups.map((g) => ({ id: g.id as string | null, name: g.name, current: g.id === here })), { id: null, name: UNGROUPED_NAME, current: here === null }]
}

/** 菜单项的 id（界面上是 data-menu-id）：移回未分组是 'member-move-to:' */
export const moveMenuId = (groupId: string | null): string => `member-move-to:${groupId ?? ''}`
export const GROUP_RENAME_MENU_ID = 'member-group-rename'
export const GROUP_REMOVE_MENU_ID = 'member-group-remove'
