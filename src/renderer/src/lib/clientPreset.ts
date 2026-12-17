import type { ToolTier } from './toolTier'

/** 身份接的客户端（Agent.client）。'' 是未指定 */
export type AgentClient = '' | 'gemini-web' | 'arena'

export interface ClientPreset {
  id: Exclude<AgentClient, ''>
  label: string
  /** 选了它一键套用的工具档 */
  tier: ToolTier
  /** 团队页上一行说明 */
  note: string
}

/** 选客户端时套用的工具档：都是「全部工具，按需加载」（12-05 用户定）。之后还能在「工具范围」里单独改 */
export const CLIENT_PRESETS: ClientPreset[] = [
  { id: 'gemini-web', label: 'Gemini 网页版', tier: 'lazy', note: '套用「全部工具，按需加载」，所有工具都标成只读，Gemini 网页版不弹授权框。代价：Gemini 和模型都不再替你把关写文件、跑命令，要拦就用「全部停下」，改错了用回滚和回收站。没实测过 Gemini 同步工具时认不认按需加载这一档，不认的话换到「只给文件和终端工具」。' },
  { id: 'arena', label: 'Arena', tier: 'lazy', note: '套用「全部工具，按需加载」：工具清单 18 个，其余用到时再取说明。' }
]

export function clientOf(a: { client?: unknown }): AgentClient {
  return a.client === 'gemini-web' || a.client === 'arena' ? a.client : ''
}

export function presetOf(c: AgentClient): ClientPreset | undefined {
  return CLIENT_PRESETS.find((p) => p.id === c)
}
