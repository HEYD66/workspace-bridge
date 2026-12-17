// 工具按需加载（Agent.toolMode === 'lazy'，只对完整工具集起作用）：tools/list 只放常用的十几个工具和三个元工具，
// 其余工具照样注册（权限、暂停、审计、活动记录、检查点一样），只是不在清单里：
// 开场说明里附一份「工具名：一句话用途」的目录，要用时 tool_describe 取全文、tool_call 调用（转给同一个调用处理，活动记录里是真实工具名）。
// 省的是每次连接都要整份发给 AI 的工具定义
import { TOOL_CATALOG, TOOL_GROUPS, type ToolName } from '../shared/tools'
import { primaryToolName } from './combinedTools'

/** 按需加载时一直在清单里的工具：身份、群聊收发、读改文件、搜索、命令、任务、暂停等恢复 */
export const LAZY_CORE_TOOLS: ReadonlySet<string> = new Set<ToolName>([
  'whoami',
  'list_workspaces',
  'chat_send',
  'chat_read',
  'chat_wait',
  'chat_channels',
  'read_file',
  'edit_file',
  'write_file',
  'search',
  'run_command',
  'get_command_output',
  'task_list',
  'task_update',
  'wait_for_resume'
])

/** 三个元工具 */
export const LAZY_META_TOOLS = ['tool_search', 'tool_describe', 'tool_call'] as const
export const LAZY_META_SET: ReadonlySet<string> = new Set(LAZY_META_TOOLS)

/** 按需加载时 tools/list 里留哪些 */
export function lazyVisible(name: string): boolean {
  return LAZY_CORE_TOOLS.has(name) || LAZY_META_SET.has(name)
}

/** 按需加载的用法（短，几行）：Gemini 网页版会截断长的开场说明，这一段给它放在最前面 */
export function lazyHowTo(): string {
  return [
    '## 工具按需加载',
    '未列出的工具仍可用。tool_search 搜用途或旧名；tool_describe(names) 查参数；tool_call 按新旧名调用，权限同直调。',
    '例：{"name":"list_dir","arguments":{"path":"src"}}'
  ].join('\n')
}

// 共享目录保留每个原始工具的 UI 标签；发现入口则要说明合并后的用途。
const labels = new Map<string, string>(TOOL_CATALOG.map(t => [t.name, t.label]))
const combinedLabels: Partial<Record<ToolName, string>> = {
  whoami: '身份、团队与工作区', list_dir: '目录、文件信息', read_file: '单读或批读文件',
  search: '搜索内容或文件名', write_file: '写文件或建目录', changes_summary: '改动、diff 与任务留痕',
  memory_search: '搜记忆或读全文', task_list: '任务列表或详情', task_update: '创建、认领、指派、更新或审查任务',
  workspace_brief: '开工简报、频道摘要、占用或画布', get_command_output: '命令输出、状态或列表',
  set_todos: '待办、计划或进度', chat_read: '读群聊、摘要或附图', chat_create: '建群或管理成员',
  claim_files: '登记或释放文件占用', browser_open: '打开或关闭网页', load_skill: '列技能或加载说明',
  get_diagnostics: 'TS/JS 诊断与语义导航'
}

/** 只列未常驻的规范入口，旧名由 tool_search 反查。 */
export function lazyCatalog(registered: ReadonlySet<string>): string {
  const lines = ['不在清单里的工具：']
  for (const g of TOOL_GROUPS) {
    const items = TOOL_CATALOG.filter((t) => t.group === g.id && !lazyVisible(t.name) && registered.has(t.name) && primaryToolName(t.name) === t.name)
    if (!items.length) continue
    lines.push(`- ${g.label}：${items.map((t) => `${t.name}（${toolSummary(t)}）`).join('；')}`)
  }
  return lines.join('\n')
}

/** 开场说明末尾的一节：用法 + 目录 */
export function lazyInstructions(registered: ReadonlySet<string>): string {
  return `${lazyHowTo()}\n\n${lazyCatalog(registered)}`
}

/** Gemini 网页版单次请求 60 秒就超时（12-05 gemini002 报的 DEADLINE_EXCEEDED）：会阻塞的工具单次最多等这么久 */
export const GEMINI_WAIT_CAP_MS = 45_000

/**
 * 给 Gemini 网页版把会阻塞的参数压到 45 秒以内：chat_wait / wait_for_resume 的 timeout_ms（不传时默认 50 秒，也压），
 * run_command 的 timeout_ms（不传时按 defaultRunMs，超了也压），get_command_output 的 wait_ms（外接常规检查默认等 30 秒）。
 * 别的工具原样返回
 */
export function clampWaitArgs<T extends Record<string, unknown>>(name: string, args: T, defaultRunMs: number): T {
  const cap = (v: unknown, dflt?: number): number | undefined => {
    const n = typeof v === 'number' ? v : dflt
    return n === undefined ? undefined : Math.min(n, GEMINI_WAIT_CAP_MS)
  }
  if (name === 'chat_wait' && typeof args.standby_ms === 'number') return { ...args, standby_ms: cap(args.standby_ms) }
  if (name === 'chat_wait' || name === 'wait_for_resume') return { ...args, timeout_ms: cap(args.timeout_ms, 50_000) }
  if (name === 'run_command') return { ...args, timeout_ms: cap(args.timeout_ms, defaultRunMs) }
  if (name === 'get_command_output' && typeof args.wait_ms === 'number') return { ...args, wait_ms: cap(args.wait_ms) }
  return args
}

export interface LazyToolDef {
  name: string
  description?: string
}

/** 一句话用途：目录里的中文说明，没有就取工具说明的第一句 */
export function toolSummary(t: LazyToolDef): string {
  const label = Object.hasOwn(combinedLabels, t.name) ? combinedLabels[t.name as ToolName] : labels.get(t.name)
  if (label) return label
  const d = (t.description ?? '').trim()
  const m = /^[\s\S]*?(?:[。；！？]|\.\s)/.exec(d)
  return (m ? m[0] : d).slice(0, 80).trim()
}

/**
 * 按用途搜工具：query 拆成词（空白、标点分开；中文另按单字算），工具名、一句话用途、说明里出现得越多越靠前；
 * query 为空返回全部。元工具自己不列
 */
export function searchTools(tools: LazyToolDef[], query: string, limit = 10) {
  const q = query.trim().toLowerCase()
  const normalized = q.replace(/[\s-]+/g, '_')
  const pool = tools.filter(t => !LAZY_META_SET.has(t.name) && primaryToolName(t.name) === t.name)
  const view = (t: LazyToolDef) => {
    const old = normalized !== t.name && primaryToolName(normalized) === t.name
    return { name: t.name, summary: toolSummary(t) + (old ? `（兼容旧名 ${normalized}）` : ''), listed: LAZY_CORE_TOOLS.has(t.name),
      ...(old ? { matched_alias: normalized } : {}) }
  }
  if (!q) return pool.map(view)
  // 仍搜原注册说明和原标签，但旧分支只给主入口加分，不占返回名额。
  const legacy = new Map<string, string>()
  for (const t of tools) {
    const main = primaryToolName(t.name)
    if (main !== t.name) legacy.set(main, `${legacy.get(main) ?? ''} ${t.name} ${toolSummary(t)} ${t.description ?? ''}`)
  }
  const words = new Set(q.split(/[\s,，、。;；:：/|]+/).filter(Boolean))
  const scored = pool
    .map((t) => {
      const name = t.name.toLowerCase()
      const summary = toolSummary(t).toLowerCase()
      const desc = `${labels.get(t.name) ?? ''} ${t.description ?? ''} ${legacy.get(t.name) ?? ''}`.toLowerCase()
      let score = 0
      for (const w of words) {
        if (name === w) score += 20
        else if (name.includes(w)) score += 8
        if (summary.includes(w)) score += 6
        if (desc.includes(w)) score += 3
        // 中文词没搜到整词时，按单字给一点分（「截个图」能找到截图）
        if (!name.includes(w) && !summary.includes(w) && /[\u3400-\u9fff]/.test(w)) {
          for (const ch of new Set(w)) if (/[\u3400-\u9fff]/.test(ch) && summary.includes(ch)) score += 1
        }
      }
      return { t, score, exact: name === q ? 2 : name === primaryToolName(normalized) ? 1 : 0 }
    })
    .filter((x) => x.exact || x.score > 0)
    .sort((a, b) => b.exact - a.exact || b.score - a.score)
  return scored.slice(0, limit).map((x) => view(x.t))
}
