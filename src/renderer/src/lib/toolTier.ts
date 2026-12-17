import type { Agent } from '../../../shared/api'

/**
 * 接入身份拿哪一套工具。存在 Agent.lite 和 Agent.toolMode 里：
 * lite 不设 = 全部工具（toolMode 'lazy' 时是「全部工具，按需加载」），true = 只给文件和终端，'chat' = 只群聊
 */
export type ToolTier = 'full' | 'lazy' | 'lite' | 'chat'

/** 和后台同一条规矩：没填或 false 是全部工具，true 是只给文件和终端，其余的值（'chat'，或认不得的）一律按只群聊算，不往大了猜。
 *  按需加载只在全部工具上起作用 */
export function toolTierOf(a: Pick<Agent, 'lite'> & { toolMode?: unknown }): ToolTier {
  const v: unknown = a.lite
  if (v === undefined || v === false) return a.toolMode === 'lazy' ? 'lazy' : 'full'
  return v === true ? 'lite' : 'chat'
}

/** 界面上选的档位，写回 Agent.lite 的值（按需加载也是 false：它是全部工具的一种发法） */
export function liteOfToolTier(t: ToolTier): boolean | 'chat' {
  return t === 'chat' ? 'chat' : t === 'lite'
}

/** 界面上选的档位，写回去的整个补丁：lite 和 toolMode 一起改（toolMode '' 是关掉按需加载） */
export function patchOfToolTier(t: ToolTier): { lite: boolean | 'chat'; toolMode: 'lazy' | '' } {
  return { lite: liteOfToolTier(t), toolMode: t === 'lazy' ? 'lazy' : '' }
}

export interface ToolTierInfo {
  id: ToolTier
  title: string
  /** 团队列表里名字后面的小标；全部工具不标 */
  chip: string
  color?: string
  /** 选项下面一直看得见的一行：这一档给什么、不给什么 */
  text: string
  /** 收在选项名旁边 ⓘ 里的话：具体是哪些工具、给谁用 */
  more: string
}

/** 说明里的工具个数和后台的白名单对不上时，scripts/verify-lite.mjs、verify-agent-tier.mjs 会报出来 */
export const TOOL_TIERS: ToolTierInfo[] = [
  { id: 'full', title: '全部工具', chip: '', text: '文件、终端、群聊、任务、记忆、浏览器，全都给。', more: '在这台电脑上干活的 AI 用这一档。' },
  {
    id: 'lazy',
    title: '全部工具，按需加载',
    chip: '按需',
    color: '#d29922',
    text: '清单里只拿到 18 个工具，其余用到时再取说明，能做的事和全部工具一样。',
    more: '工具清单里只放常用的 15 个（身份、群聊收发、读改文件、搜索、命令、任务）和 tool_search、tool_describe、tool_call 三个元工具；别的工具开场说明里有「工具名：一句话用途」的目录，用到时先 tool_describe 取全文，再经 tool_call 调用，权限、暂停、审计照常。省上下文：完整的工具清单约 71 KB。模型要会主动去取工具说明，不太会的模型可能少用一些工具。'
  },
  {
    id: 'lite',
    title: '只给文件和终端工具',
    chip: '精简',
    color: '#58a6ff',
    text: '只拿到 16 个工具：读写文件、执行命令。没有群聊、任务、记忆。',
    more: '16 个工具是：读写、搜索、移动、删除文件，看图片，查 TS/JS 类型错误，执行命令和读命令输出。工具说明和开场说明换成简短的英文。给对工具数量、说明写法有限制的客户端用，比如 Gemini 网页版的自定义 MCP。'
  },
  {
    id: 'chat',
    title: '只群聊',
    chip: '只群聊',
    color: '#3fb950',
    text: '只拿到 8 个工具：只能在群里收发消息。读不了也改不了这台电脑上的文件，不能执行命令。',
    more: '8 个工具是：看自己是谁、看团队成员、列频道、读消息、等消息、发消息、看群里的图、暂停时等恢复。给只参与讨论的网页 AI 用，工具单短，省上下文。'
  }
]
