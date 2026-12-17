import { describe, expect, it } from 'vitest'
import { inMemoryTab, privateMemoryCaption, type MemoryTab } from '../src/renderer/src/lib/memoryListScope'

const rows = [
  { id: 'mg_rule', scope: 'shared' },
  { id: 'mg_personal', scope: 'private' },
  { id: 'm_project', scope: 'shared' },
  { id: 'm_private', scope: 'private' },
  { id: 'mg_archived', scope: 'private', archivedAt: 1700000000000 }
] as const

const ids = (tab: MemoryTab) => rows.filter((m) => inMemoryTab(m, tab)).map((m) => m.id)

describe('记忆页分栏：可见范围和存放范围分开', () => {
  it('全局只列跨项目共享；共享只列项目共享；AI 私有包含两种带锁笔记', () => {
    expect(ids('global')).toEqual(['mg_rule'])
    expect(ids('shared')).toEqual(['m_project'])
    expect(ids('private')).toEqual(['mg_personal', 'm_private'])
  })
  it('全部不漏项；已归档的仍只在归档栏', () => {
    expect(ids('all')).toEqual(['mg_rule', 'mg_personal', 'm_project', 'm_private'])
    expect(ids('archived')).toEqual(['mg_archived'])
  })
  it('私有行同时说明归属和范围；已移除的所有者不误写成最后的编辑者', () => {
    expect(privateMemoryCaption(rows[1], 'Alice')).toBe('跨项目 · 所属：Alice')
    expect(privateMemoryCaption(rows[3], 'Bob')).toBe('仅本项目 · 所属：Bob')
    expect(privateMemoryCaption(rows[1])).toContain('已吊销的 AI')
    expect(privateMemoryCaption(rows[0])).toBeUndefined()
  })
})
