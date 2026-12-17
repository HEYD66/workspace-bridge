// 团队侧栏手动分组。和项目置顶一样，这是当前设备的界面偏好；不读写 Agent、项目名单或连接信息。
import { useSyncExternalStore } from 'react'

export interface MemberGroup { id: string; name: string; collapsed: boolean }
interface Layout {
  groups: readonly MemberGroup[]
  membership: ReadonlyMap<string, string>
  ungroupedCollapsed: boolean
}
export const MEMBER_GROUPS_KEY = 'wb.team.member-groups.v1'
const EMPTY: Layout = { groups: [], membership: new Map(), ungroupedCollapsed: false }
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const controls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const validId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !controls.test(v)
const keyOfName = (s: string): string => s.normalize('NFKC').toLowerCase()
function nameOf(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s || controls.test(s) || [...s].length > 40) throw new Error('请输入 1 到 40 字的单行组名')
  if (keyOfName(s) === '未分组') throw new Error('「未分组」是默认分组，请换个名字')
  return s
}
function decode(text: string | null): Layout {
  if (text === null) return EMPTY
  try {
    const obj: unknown = JSON.parse(text)
    if (!record(obj) || !Array.isArray(obj.groups)) return EMPTY
    const groups: MemberGroup[] = [], ids = new Set<string>(), names = new Set<string>()
    for (const g of obj.groups) {
      if (!record(g) || !validId(g.id) || ids.has(g.id)) continue
      let name: string
      try { name = nameOf(g.name) } catch { continue }
      const key = keyOfName(name)
      if (names.has(key)) continue
      ids.add(g.id); names.add(key)
      groups.push({ id: g.id, name, collapsed: g.collapsed === true })
    }
    const membership = new Map<string, string>()
    for (const pair of Array.isArray(obj.membership) ? obj.membership : []) {
      if (Array.isArray(pair) && pair.length === 2 && validId(pair[0]) && typeof pair[1] === 'string' && ids.has(pair[1])) membership.set(pair[0], pair[1])
    }
    return { groups, membership, ungroupedCollapsed: groups.length > 0 && obj.ungroupedCollapsed === true }
  } catch { return EMPTY }
}
const encode = (s: Layout): string => JSON.stringify({ groups: s.groups, membership: [...s.membership], ungroupedCollapsed: s.ungroupedCollapsed })
const createId = (): string => `g_${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`}`
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

/** 分组名不作标识；重命名 AI 或分组、换项目、断开重连，都不改变归属。只保存明确列出的字段。 */
export function createMemberGroupStore(storageOf: () => StorageLike = () => window.localStorage, makeId: () => string = createId) {
  let layout = EMPTY, last: string | null | undefined
  const subs = new Set<() => void>()
  const emit = () => { for (const fn of subs) fn() }
  const read = (storage: StorageLike, notify: boolean) => {
    const raw = storage.getItem(MEMBER_GROUPS_KEY)
    if (raw === last) return
    last = raw; layout = decode(raw)
    if (notify) emit()
  }
  const refresh = () => { try { read(storageOf(), true) } catch { /* 不可读时保留已显示的列表 */ } }
  const getSnapshot = () => {
    if (last === undefined) try { read(storageOf(), false) } catch { /* SSR 或禁用本机存储 */ }
    return layout
  }
  const syncEvent = (e: StorageEvent) => { if (e.key === MEMBER_GROUPS_KEY || e.key === null) refresh() }
  const subscribe = (fn: () => void) => {
    const first = !subs.size
    subs.add(fn)
    if (first && typeof window !== 'undefined') window.addEventListener('storage', syncEvent)
    refresh() // 其他窗口可能在列表未挂载时改过
    return () => {
      subs.delete(fn)
      if (!subs.size && typeof window !== 'undefined') window.removeEventListener('storage', syncEvent)
    }
  }
  function change(fn: (s: Layout) => Layout): void {
    let storage: StorageLike
    try { storage = storageOf(); read(storage, true) } catch { throw new Error('分组未保存：当前窗口无法读取本机存储') }
    const next = fn(layout)
    if (next === layout) return
    const raw = encode(next)
    // 写成功再更新显示；不能把“只在这次打开里变了”说成重开仍在。
    try { storage.setItem(MEMBER_GROUPS_KEY, raw) } catch { throw new Error('分组未保存：当前窗口无法写入本机存储') }
    layout = next; last = raw; emit()
  }
  const requireGroup = (s: Layout, id: string) => {
    if (!s.groups.some((g) => g.id === id)) throw new Error('这个分组已不存在，请重新选择')
  }
  const requireName = (s: Layout, raw: string, except?: string) => {
    const name = nameOf(raw)
    if (s.groups.some((g) => g.id !== except && keyOfName(g.name) === keyOfName(name))) throw new Error('已有同名分组，请换个名字')
    return name
  }
  const actions = {
    create(raw: string): string {
      const id = makeId()
      change((s) => {
        const name = requireName(s, raw)
        if (!validId(id) || s.groups.some((g) => g.id === id)) throw new Error('未能生成分组标识，请重试')
        return { ...s, groups: [...s.groups, { id, name, collapsed: false }] }
      })
      return id
    },
    rename(id: string, raw: string) {
      change((s) => {
        requireGroup(s, id)
        const name = requireName(s, raw, id)
        return { ...s, groups: s.groups.map((g) => g.id === id ? { ...g, name } : g) }
      })
    },
    remove(id: string) {
      change((s) => {
        requireGroup(s, id)
        const groups = s.groups.filter((g) => g.id !== id)
        return { groups, membership: new Map([...s.membership].filter(([, target]) => target !== id)), ungroupedCollapsed: groups.length > 0 && s.ungroupedCollapsed }
      })
    },
    move(agentId: string, groupId: string | null) {
      change((s) => {
        if (!validId(agentId)) throw new Error('成员标识无效')
        if (groupId !== null) requireGroup(s, groupId)
        if ((s.membership.get(agentId) ?? null) === groupId) return s
        const membership = new Map(s.membership)
        if (groupId === null) membership.delete(agentId)
        else membership.set(agentId, groupId)
        return { ...s, membership }
      })
    },
    collapseAll(collapsed: boolean) {
      change((s) => ({
        ...s, ungroupedCollapsed: collapsed,
        groups: s.groups.map((g) => ({ ...g, collapsed }))
      }))
    },
    toggle(id: string | null) {
      change((s) => {
        if (id === null) return s.groups.length ? { ...s, ungroupedCollapsed: !s.ungroupedCollapsed } : s
        requireGroup(s, id)
        return { ...s, groups: s.groups.map((g) => g.id === id ? { ...g, collapsed: !g.collapsed } : g) }
      })
    }
  }
  return { getSnapshot, subscribe, refresh, actions }
}

const store = createMemberGroupStore()
export function useMemberGroups() {
  const s = useSyncExternalStore(store.subscribe, store.getSnapshot, () => EMPTY)
  return { groups: s.groups, ungroupedCollapsed: s.ungroupedCollapsed, groupOf: (agentId: string) => s.membership.get(agentId) ?? null, ...store.actions }
}
