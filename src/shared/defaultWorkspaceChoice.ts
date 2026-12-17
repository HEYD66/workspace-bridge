// 团队页「默认项目」下拉里列哪些项目（T-48 / T-49）。纯函数，界面和测试用同一份；不引入 Node 模块
import type { WorkspaceInfo } from '../core/types'

type Ws = Pick<WorkspaceInfo, 'id' | 'name' | 'kind' | 'members'> & { exists?: boolean }

export interface DefaultWorkspaceChoice {
  id: string
  name: string
  /** 只对指定成员开放，而且这个身份现在不在名单里（只有新建表单会列出这种）：选它要点「创建并加入」才算授权 */
  needsJoin: boolean
  /** 要加入的受限项目目录现在找不到：列出来但不能选（后台提交时也会拒绝） */
  unavailable?: true
}

/**
 * 能选的项目（不含「大厅」那一项）。整台电脑不能当默认项目。
 * - 已有的身份（给了 agentId）：对谁都开放的，加上名单里有它的
 * - 正要新建的身份（没有 agentId）：默认只列对谁都开放的；offerRestricted 为 true（团队页新建表单）时
 *   把只对指定成员开放的也列出来，标 needsJoin
 */
export function defaultWorkspaceChoices(workspaces: readonly Ws[] | undefined, agentId?: string, opts: { offerRestricted?: boolean } = {}): DefaultWorkspaceChoice[] {
  const out: DefaultWorkspaceChoice[] = []
  for (const w of workspaces ?? []) {
    if (w.kind === 'machine') continue
    if (!w.members) out.push({ id: w.id, name: w.name, needsJoin: false })
    else if (agentId !== undefined) {
      if (w.members.includes(agentId)) out.push({ id: w.id, name: w.name, needsJoin: false })
    } else if (opts.offerRestricted === true) out.push({ id: w.id, name: w.name, needsJoin: true, ...(w.exists === false ? { unavailable: true as const } : {}) })
  }
  return out
}

/**
 * 新建表单：现在选中的默认项目是不是一个要「创建并加入」的受限项目。是就返回它，不是（大厅、对谁都开放的项目、
 * 已经不在列表里的、整台电脑）返回 undefined。按当下的项目列表算：选了以后项目变成对谁都开放，就不用再加入
 */
export function joinTargetOf(workspaces: readonly Ws[] | undefined, selected: string | undefined): { id: string; name: string } | undefined {
  if (!selected) return undefined
  const w = (workspaces ?? []).find((x) => x.id === selected)
  return w && w.kind !== 'machine' && w.members ? { id: w.id, name: w.name } : undefined
}
