import { GLOBAL_MEMORY_PREFIX, type MemoryItem } from '../../../shared/api'

export type MemoryTab = 'all' | 'global' | 'shared' | 'private' | 'archived'

/** 跨项目是存放范围，不等于共享。只用于管理员界面的分栏，不改变读取权限。 */
export const isGlobalMemory = (m: Pick<MemoryItem, 'id'>): boolean => m.id.startsWith(GLOBAL_MEMORY_PREFIX)

export function inMemoryTab(m: Pick<MemoryItem, 'id' | 'scope' | 'archivedAt'>, tab: MemoryTab): boolean {
  if (tab === 'archived') return Boolean(m.archivedAt)
  if (m.archivedAt) return false
  if (tab === 'all') return true
  if (tab === 'private') return m.scope === 'private'
  return m.scope === 'shared' && (tab === 'global' ? isGlobalMemory(m) : !isGlobalMemory(m))
}

/** ownerName 取自所有者，不能用最后修改者（管理员也可以编辑私有笔记）。 */
export function privateMemoryCaption(m: Pick<MemoryItem, 'id' | 'scope'>, ownerName?: string): string | undefined {
  if (m.scope !== 'private') return undefined
  return `${isGlobalMemory(m) ? '跨项目' : '仅本项目'} · 所属：${ownerName || '已吊销的 AI'}`
}
