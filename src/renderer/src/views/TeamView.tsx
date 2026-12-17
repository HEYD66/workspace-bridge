import { Briefcase, Check, ChevronRight, Circle, Ellipsis, Eye, EyeOff, FolderInput, FolderPlus, HardDrive, KeyRound, Link2, Pencil, Plus, Trash2, Users, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { NO_DEFAULT_WORKSPACE } from '../../../core/types'
import type { Agent, AgentModel, BridgeState, ConnectionInfo, OAuthGrantInfo, Role } from '../../../shared/api'
import { defaultWorkspaceChoices, joinTargetOf } from '../../../shared/defaultWorkspaceChoice'
import { AgentModelCard, AgentModelFields } from '../components/AgentModel'
import { ConnectGuide } from '../components/ConnectGuide'
import { InstructionsPreviewButton } from '../components/InstructionsPreview'
import { useContextMenu, type MenuEntry } from '../components/ContextMenu'
import { MemberStatusLine } from '../components/MemberStatusBadge'
import { Avatar, Badge, Button, ConfirmButton, CopyButton, cx, EmptyState, Field, IconButton, InfoTip, Input, PageLink, PanelHeader, Segmented, TextArea } from '../components/ui'
import { errText, timeAgo, toolLabel } from '../lib/format'
import { useMemberGroups } from '../lib/memberGroups'
import { filterMembers, GROUP_REMOVE_MENU_ID, GROUP_RENAME_MENU_ID, memberSections, moveMenuId, moveTargets, type MemberSection } from '../lib/memberGroupSections'
import { isBusy, MEMBER_STATUS_META, memberStatusOf } from '../lib/memberStatus'
import { navigate } from '../lib/nav'
import { patchOfToolTier, TOOL_TIERS, toolTierOf, type ToolTier } from '../lib/toolTier'
import { CLIENT_PRESETS, clientOf, presetOf, type AgentClient } from '../lib/clientPreset'

export type TeamSel = { kind: 'agent' | 'role'; id: string } | { kind: 'new-agent' | 'new-role' }

/**
 * 输组名的那一格：新建分组和改名共用。回车确定，Esc 或右边的叉取消；点到别处时，填了新名字就当确定，没填或没改就当取消。
 * 名字行不行由 onSubmit 那头说了算（空的、重名、存不下来），不行就把原因显示在下面，输入框留着
 */
function GroupNameInput({ initial, error, onSubmit, onCancel }: { initial: string; error: string; onSubmit: (name: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(initial)
  const input = useRef<HTMLInputElement>(null)
  // 出现时拿焦点并全选。放在 effect 里而不用 autoFocus：从菜单点「改名」进来时，菜单关掉会把焦点还给原来的按钮，
  // 那一步也在 effect 里，先于这里；用 autoFocus 的话会被它抢走，输入框一失焦就当成取消了
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  return (
    <div className="min-w-0 flex-1 py-0.5">
      <div className="flex items-center gap-1">
        <input
          ref={input}
          data-member-group-input
          value={value}
          placeholder="组名，回车确定"
          aria-label={initial ? '分组的新名字' : '新分组的名字'}
          aria-invalid={error ? true : undefined}
          onChange={(e) => setValue(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            // 输入法还在选字时的回车是「上屏」，不是确定
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              onSubmit(value)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              onCancel()
            }
          }}
          onBlur={() => {
            const name = value.trim()
            if (!name || name === initial) onCancel()
            else onSubmit(value)
          }}
          className={cx('h-6 min-w-0 flex-1 rounded border bg-canvas px-1.5 text-[12px] text-fg outline-none placeholder:text-faint', error ? 'border-bad' : 'border-line focus:border-accent')}
        />
        {/* 按下时不让输入框先失焦，不然会先走一遍「点到别处」 */}
        <IconButton title="取消" onMouseDown={(e) => e.preventDefault()} onClick={onCancel}>
          <X size={13} />
        </IconButton>
      </div>
      {error && (
        <div data-member-group-error role="alert" className="mt-0.5 px-0.5 text-[11px] text-bad">
          {error}
        </div>
      )}
    </div>
  )
}

export function TeamList({ state, selected, onSelect }: { state: BridgeState; selected?: TeamSel; onSelect: (s: TeamSel) => void }) {
  const online = new Map(state.presence.map((p) => [p.agentId, p]))
  const isSel = (kind: string, id: string) => selected && 'id' in selected && selected.kind === kind && selected.id === id
  // 手动分组（T-50）：只是这台设备上的界面偏好，怎么存在 lib/memberGroups 里；这里只管画和点
  const mg = useMemberGroups()
  const ctx = useContextMenu()
  /** 正在输组名：新建，或者给哪个组改名 */
  const [naming, setNaming] = useState<{ kind: 'new' } | { kind: 'rename'; id: string } | null>(null)
  const [nameError, setNameError] = useState('')
  /** 移动、折叠、解散没做成的原因（比如存不下来、组已经不在） */
  const [groupError, setGroupError] = useState('')
  const sections = memberSections(state.agents, mg.groups, mg.groupOf, mg.ungroupedCollapsed)
  const [query, setQuery] = useState('')
  const searching = !!query.trim()
  const expanded = sections?.some((s) => !s.collapsed)
  const visible = filterMembers(state.agents, '', query)
  const matches = sections?.map((s) => searching
    ? { ...s, members: filterMembers(s.members, s.name, query), collapsed: false }
    : s).filter((s) => !searching || s.members.length)

  const attempt = (fn: () => void): void => {
    try {
      fn()
      setGroupError('')
    } catch (e) {
      setGroupError(errText(e))
    }
  }
  const startNaming = (n: { kind: 'new' } | { kind: 'rename'; id: string }): void => {
    setNaming(n)
    setNameError('')
    setGroupError('')
  }
  const cancelNaming = (): void => {
    setNaming(null)
    setNameError('')
  }
  const submitName = (name: string): void => {
    if (!naming) return
    try {
      if (naming.kind === 'new') mg.create(name)
      else mg.rename(naming.id, name)
      cancelNaming()
    } catch (e) {
      setNameError(errText(e))
    }
  }
  /** 「移到分组」菜单：每个组一项，最后是移回未分组；现在所在的那一项打勾、点不了 */
  const moveEntries = (agent: Agent): MenuEntry[] => {
    const out: MenuEntry[] = []
    for (const t of moveTargets(mg.groups, mg.groupOf(agent.id))) {
      if (t.id === null) out.push('-')
      out.push({
        id: moveMenuId(t.id),
        label: t.id === null ? '移回未分组' : t.name,
        icon: t.current ? <Check size={13} /> : undefined,
        disabled: t.current ? (t.id === null ? '现在就在未分组' : '已经在这个组里') : false,
        run: () => attempt(() => mg.move(agent.id, t.id))
      })
    }
    return out
  }
  const groupEntries = (s: MemberSection<Agent> & { id: string }): MenuEntry[] => [
    { id: GROUP_RENAME_MENU_ID, label: '改名', icon: <Pencil size={13} />, run: () => startNaming({ kind: 'rename', id: s.id }) },
    {
      id: GROUP_REMOVE_MENU_ID,
      label: '解散分组',
      icon: <Trash2 size={13} />,
      danger: true,
      // 解散只是去掉这个组：里面的 AI 一个不少，回到「未分组」
      confirm: s.members.length > 0 ? `${s.members.length} 个成员回到未分组，再点一次解散` : '这是个空组，再点一次解散',
      run: () => attempt(() => mg.remove(s.id))
    }
  ]

  const memberRow = (a: Agent): ReactNode => {
    const p = online.get(a.id)
    const role = state.roles.find((r) => r.id === a.roleId)
    // T-23：工作台给了细分状态就用它，没有就照原来显示
    const ms = memberStatusOf(state, a.id)
    return (
      <div
        key={a.id}
        data-member-row={a.id}
        onClick={() => onSelect({ kind: 'agent', id: a.id })}
        onContextMenu={sections ? (e) => ctx.open(e, moveEntries(a)) : undefined}
        className={cx('mx-1.5 flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-hover', isSel('agent', a.id) && 'bg-accent/15')}
      >
        <Avatar name={a.name} color={a.color} size={22} active={ms ? isBusy(ms) : !!p} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[13px]" title={a.name}>{a.name}</span>
            <ToolTierChip agent={a} />
          </div>
          {(p || (ms && ms.status !== 'offline') || isSel('agent', a.id)) && <div className="truncate text-[11px] text-muted">
            {ms ? <MemberStatusLine status={ms} dot /> : p?.currentTool ? <span className="text-accent">正在{toolLabel(p.currentTool)}…</span> : `${role?.name ?? '无职位'} · ${p ? '在线' : '离线'}`}
          </div>}
        </div>
        {/* 建过组才有：点它出「移到哪个组」的菜单（右键这一行也行）。ctx.open 会拦住这次点击，不会顺带选中这一行 */}
        {sections && (
          <IconButton title="移到分组" data-member-move aria-haspopup="menu" className="text-faint" onClick={(e) => ctx.open(e, moveEntries(a))}>
            <FolderInput size={13} />
          </IconButton>
        )}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col overflow-auto pb-4">
      <PanelHeader title="AI 成员">
        <IconButton title="新建分组" data-member-group-new onClick={() => startNaming({ kind: 'new' })}>
          <FolderPlus size={14} />
        </IconButton>
        <IconButton title="新建接入身份" onClick={() => onSelect({ kind: 'new-agent' })}>
          <Plus size={14} />
        </IconButton>
      </PanelHeader>
      {(sections || state.agents.length > 6 || query) && (
        <div className="mx-3 mb-1 flex shrink-0 items-center gap-2 text-xs">
          <input type="search" placeholder="搜索 AI 或分组" aria-label="搜索 AI 或分组" value={query} onChange={(e) => setQuery(e.target.value)}
            className="h-7 min-w-0 flex-1 rounded-md border border-line bg-canvas px-2 outline-none focus:border-accent" />
          {sections && !searching && (
            <button type="button" className="cursor-pointer text-muted hover:text-fg" onClick={() => attempt(() => mg.collapseAll(!!expanded))}>
              {expanded ? '全部收起' : '全部展开'}
            </button>
          )}
        </div>
      )}
      {naming?.kind === 'new' && (
        <div className="mx-1.5 flex px-2 pb-1">
          <GroupNameInput initial="" error={nameError} onSubmit={submitName} onCancel={cancelNaming} />
        </div>
      )}
      {groupError && (
        <div data-member-group-error role="alert" className="mx-1.5 px-2 pb-1 text-[11px] text-bad">
          {groupError}
        </div>
      )}
      {state.agents.length === 0 && <div className="px-3 pb-2 text-xs text-muted">还没有接入身份</div>}
      {/* 一个组都没建：和原来一样平铺 */}
      {searching && !(matches ?? visible).length && <div className="p-3 text-xs text-muted">没有匹配的成员</div>}
      {!sections && visible.map(memberRow)}
      {matches?.map((s) => {
        const connected = s.members.filter((a) => online.has(a.id)).length
        const own = s.id !== null ? { ...s, id: s.id } : undefined
        const renaming = naming?.kind === 'rename' && naming.id === s.id
        // 折叠着的组里有当前选中的成员：组名用强调色，免得找不到它在哪
        const hidesSelected = s.collapsed && s.members.some((a) => isSel('agent', a.id))
        return (
          <div key={s.id ?? ''} data-member-group={s.id ?? ''}>
            <div className="mx-1.5 mt-1 flex items-center rounded pr-1 pl-1 hover:bg-hover">
              {renaming ? (
                <GroupNameInput initial={s.name} error={nameError} onSubmit={submitName} onCancel={cancelNaming} />
              ) : (
                <>
                  <button
                    type="button"
                    data-member-group-header
                    disabled={searching}
                    aria-expanded={!s.collapsed}
                    title={s.collapsed ? '展开' : '折叠'}
                    onClick={() => attempt(() => mg.toggle(s.id))}
                    onContextMenu={own ? (e) => ctx.open(e, groupEntries(own)) : undefined}
                    className="flex h-6 min-w-0 flex-1 cursor-pointer items-center gap-1 text-left text-[12px] text-muted"
                  >
                    <ChevronRight size={13} className={cx('shrink-0 text-faint transition-transform', !s.collapsed && 'rotate-90')} />
                    <span data-member-group-name className={cx('truncate', hidesSelected && 'text-accent')}>
                      {s.name}
                    </span>
                    <span data-member-group-count className="shrink-0 text-[11px] text-faint">
                      {s.members.length}
                    </span>
                    {connected > 0 && <span className="ml-auto shrink-0 text-[11px] text-ok">{connected} 在线</span>}
                  </button>
                  {own && (
                    <IconButton title={`分组「${s.name}」：改名、解散`} data-member-group-menu aria-haspopup="menu" className="text-faint" onClick={(e) => ctx.open(e, groupEntries(own))}>
                      <Ellipsis size={14} />
                    </IconButton>
                  )}
                </>
              )}
            </div>
            {!s.collapsed && s.members.map(memberRow)}
            {!s.collapsed && s.members.length === 0 && <div className="mx-1.5 py-1 pr-2 pl-7 text-[11px] text-faint">还没有成员。点成员右边的按钮移进来</div>}
          </div>
        )
      })}
      {ctx.menu}
      <div className="mt-3">
        <PanelHeader title="职位">
          <IconButton title="新建职位" onClick={() => onSelect({ kind: 'new-role' })}>
            <Plus size={14} />
          </IconButton>
        </PanelHeader>
      </div>
      {state.roles.map((r) => {
        const n = state.agents.filter((a) => a.roleId === r.id).length
        return (
          <div
            key={r.id}
            onClick={() => onSelect({ kind: 'role', id: r.id })}
            className={cx('mx-1.5 flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-hover', isSel('role', r.id) && 'bg-accent/15')}
          >
            <Briefcase size={14} className="text-faint" />
            <span className="flex-1 truncate text-[13px]" title={r.name}>{r.name}</span>
            {n > 0 && <span className="text-[11px] text-faint">{n}</span>}
          </div>
        )
      })}
    </div>
  )
}

function RoleSelect({ state, value, onChange }: { state: BridgeState; value?: string; onChange: (id: string) => void }) {
  return (
    <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} className="h-8 w-full rounded-md border border-line bg-canvas px-2 text-[13px] outline-none focus:border-accent">
      <option value="">无职位</option>
      {state.roles.map((r) => (
        <option key={r.id} value={r.id}>
          {r.name}
        </option>
      ))}
    </select>
  )
}

// ========== 默认项目、进群值守 ==========

/** 「默认项目」旁边 ⓘ 里的话 */
const DEFAULT_WS_INFO: ReactNode = (
  <>
    <p>工具没写 workspace 时用哪个项目。改了不用重连。</p>
    <p>
      <b>大厅（不选项目）</b>：文件、命令、任务、项目记忆每次都要写明项目，没写就拒绝；群聊默认发到大厅。适合先来报到、等你分配的 AI。
    </p>
    <p>
      <b>选定一个项目</b>：固定用它，不随你在工作台里切换项目而变。以后它不再对这个 AI 开放或被移除，没写项目的调用会报错，不会改用别的项目。
    </p>
    <p>
      <b>跟工作台当前打开的项目</b>：连接那一刻你开着哪个就是哪个。这一栏出现以前建的 AI 都是这样。
    </p>
  </>
)

/** 「进群值守」旁边 ⓘ 里的话 */
const DUTY_INFO: ReactNode = (
  <>
    <p>新建身份时就勾选值守，且能确认它没在大厅公开发过言时，才提示它去大厅报到一次。已经发过言、记录不明或以前选过其他值守群的身份，不补报。</p>
    <p>报到只在大厅。之后等所有能参与的群，消息来自哪个群就在哪个群回。这个开关不会增加群权限，也不会叫醒已停下来的 AI。</p>
  </>
)

/** 「进群值守」勾选底下那句：先去哪报到、之后等什么。新建表单和成员详情用同一句 */
const DUTY_NOTE = '只有能确认还没在大厅发过言的新身份，才到大厅报到一次；无论是否报到，都等所有能参与的群。'

/**
 * 默认项目：大厅（不选项目）、对这个身份开放的某个项目，或者跟工作台当前打开的项目（legacy，这一栏出现以前建的身份都是这样）。
 * agentId 不给是正要新建的身份：只列对谁都开放的项目；offerRestricted（团队页新建表单，T-49）时把只对指定成员开放的也列出来，
 * 标「仅指定成员」，选它要点「创建并加入」才把新身份加进去。整台电脑不能当默认项目
 */
function DefaultWorkspaceSelect({
  state,
  agentId,
  value,
  onChange,
  legacy = true,
  offerRestricted = false
}: {
  state: BridgeState
  agentId?: string
  value: string | undefined
  onChange: (v: string) => void
  legacy?: boolean
  offerRestricted?: boolean
}) {
  const dirs = defaultWorkspaceChoices(state.workspaces, agentId, { offerRestricted })
  // 选定的项目后来被移除，或者不再对它开放：留一项标出来，不悄悄换成别的
  const gone = value !== undefined && value !== '' && value !== NO_DEFAULT_WORKSPACE && !dirs.some((w) => w.id === value)
  return (
    <select
      data-agent-default-ws
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 w-full rounded-md border border-line bg-canvas px-2 text-[13px] outline-none focus:border-accent"
    >
      <option value={NO_DEFAULT_WORKSPACE}>大厅（不选项目）</option>
      {dirs.map((w) => (
        <option key={w.id} value={w.id} data-needs-join={w.needsJoin ? '' : undefined} disabled={w.unavailable === true && w.id !== value}>
          {w.unavailable ? `${w.name} · 仅指定成员 · 目录找不到` : w.needsJoin ? `${w.name} · 仅指定成员` : w.name}
        </option>
      ))}
      {gone && <option value={value}>（现在用不了）{(state.workspaces ?? []).find((w) => w.id === value)?.name ?? '已移除的项目'}</option>}
      {legacy && <option value="">跟工作台当前打开的项目</option>}
    </select>
  )
}

/** 选定的默认项目现在用不了（被移除，或不再对这个身份开放） */
function defaultWorkspaceGone(state: BridgeState, agent: Pick<Agent, 'id' | 'defaultWorkspace'>): boolean {
  const v = agent.defaultWorkspace
  if (v === undefined || v === NO_DEFAULT_WORKSPACE) return false
  const w = (state.workspaces ?? []).find((x) => x.id === v)
  return !w || w.kind === 'machine' || w.exists === false || (!!w.members && !w.members.includes(agent.id))
}

/**
 * 接入后进群值守：只有一个勾选。报到地点固定是大厅，不提供「值守群」可选（T-51，用户定的「只留大厅」）。
 * 以前存过值守群的身份，这里不显示那个值，也不去改它。「只给文件和终端」那一档没有群聊工具，不起作用
 */
function DutySettings({ agent, tier, onChange }: { agent: Agent; tier: ToolTier; onChange: (patch: { duty: boolean }) => void }) {
  const on = agent.duty === true
  const noChat = tier === 'lite'
  return (
    <div className="space-y-2">
      <label data-agent-duty className={cx('flex items-center gap-2.5 rounded-md border border-line-soft bg-panel p-3', noChat ? 'opacity-60' : 'cursor-pointer')}>
        <input type="checkbox" checked={on} disabled={noChat} onChange={(e) => onChange({ duty: e.target.checked })} className="shrink-0 cursor-pointer accent-[#58a6ff]" />
        <span className="text-[13px]">接入后进群值守</span>
        {on && !noChat && <Badge color="#58a6ff">已开</Badge>}
      </label>
      {noChat ? (
        <div className="text-[11px] text-faint">「只给文件和终端工具」这一档没有群聊工具，值守不起作用</div>
      ) : (
        <div data-agent-duty-note className="text-[11px] text-faint">
          {DUTY_NOTE}
        </div>
      )}
    </div>
  )
}

// ========== 整台电脑 ==========

/**
 * 每个 AI 唯一的权限开关：能不能用「整台电脑」。
 * 你添加的工作区所有 AI 都能用，不用设置；整台电脑默认关，要用的自己打开
 */
function MachineSwitch({ state, on, onChange, disabled }: { state: BridgeState; on: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  const machine = (state.workspaces ?? []).find((w) => w.kind === 'machine')
  const dirs = (state.workspaces ?? []).filter((w) => w.kind !== 'machine')
  return (
    <div className="space-y-2">
      <label data-agent-machine className={cx('flex items-start gap-2.5 rounded-md border bg-panel p-3', on ? 'border-warn/50' : 'border-line-soft', disabled ? 'opacity-60' : 'cursor-pointer')}>
        <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 shrink-0 cursor-pointer accent-[#d29922]" />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-[13px]">
            <HardDrive size={13} className={on ? 'text-warn' : 'text-faint'} /> 允许用整台电脑
            <InfoTip>
              <p>
                打开后它能按绝对路径（如 D:/xxx）读写本机任意盘的文件{machine ? `，相对路径从 ${machine.root} 算起` : ''}。
              </p>
              <p>不开也能用你添加的工作区{dirs.length ? `：${dirs.map((w) => w.name).join('、')}` : ''}。没写 workspace 时用哪个，看「默认项目」那一栏。</p>
              <p>开关立刻生效，不用重连。关掉时它正在跑的命令会被结束。</p>
            </InfoTip>
            {on && <Badge color="#d29922">已开</Badge>}
          </span>
          {/* 一句话风险留在外面 */}
          <span className="mt-0.5 block text-xs text-muted">打开后它能读写这台电脑上任意位置的文件。</span>
        </span>
      </label>
      {!dirs.length && (
        <div className="text-[11px] text-faint">
          还没有添加工作区，先到<PageLink to="settings">设置</PageLink>里添加。
        </div>
      )}
    </div>
  )
}

/** 团队列表里名字后面的小标：不是「全部工具」的才标出来 */
function ToolTierChip({ agent }: { agent: Pick<Agent, 'lite' | 'toolMode'> }) {
  const tier = toolTierOf(agent)
  const info = TOOL_TIERS.find((t) => t.id === tier)
  if (!info || !info.chip) return null
  return (
    <span data-agent-tier={tier} title={`工具范围：${info.title}`} className="shrink-0 rounded border border-line px-1 text-[10px] leading-4 text-muted">
      {info.chip}
    </span>
  )
}

/** 这个身份接的是什么客户端：选了一键套用那个客户端的工具档，之后还能在「工具范围」里单独改 */
function ClientPicker({ value, onChange }: { value: AgentClient; onChange: (c: AgentClient) => void }) {
  return (
    <select
      data-agent-client
      value={value}
      onChange={(e) => onChange(e.target.value as AgentClient)}
      className="h-8 rounded-md border border-line bg-canvas px-2 text-xs outline-none focus:border-accent"
    >
      <option value="">未指定</option>
      {CLIENT_PRESETS.map((p) => (
        <option key={p.id} value={p.id}>
          {p.label}
        </option>
      ))}
    </select>
  )
}

/** 这个身份拿哪一套工具：四选一。换一档会断开它的会话，重连后拿到新的工具清单 */
function ToolTierPicker({ name, value, onChange }: { name: string; value: ToolTier; onChange: (t: ToolTier) => void }) {
  return (
    <div role="radiogroup" aria-label="工具范围" className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-2">
      {TOOL_TIERS.map((t) => {
        const on = value === t.id
        return (
          <label key={t.id} data-agent-tools={t.id} className={cx('flex min-w-0 cursor-pointer items-start gap-2 rounded-lg border p-3 transition-colors focus-within:border-accent', on ? 'border-accent/50 bg-accent/10' : 'border-line bg-panel hover:bg-hover')}>
            <input
              type="radio"
              name={`agent-tools-${name}`}
              checked={on}
              onChange={() => {
                if (!on) onChange(t.id)
              }}
              className="mt-0.5 shrink-0 cursor-pointer accent-[#58a6ff]"
            />
            <span className="min-w-0">
              <span className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium">
                {t.title}
                <InfoTip>{t.more}</InfoTip>
                {on && <Badge color={t.color}>当前</Badge>}
              </span>
              <span className="mt-0.5 block text-xs text-muted">{t.text}</span>
            </span>
          </label>
        )
      })}
    </div>
  )
}

// ========== 新建 AI ==========

type AgentKind = 'external' | 'builtin'

const KIND_OPTIONS: { value: AgentKind; label: string; title: string }[] = [
  { value: 'external', label: '外部 AI（token 接入）', title: 'Claude、ChatGPT、Cursor 等客户端用 token 通过 MCP 接入' },
  { value: 'builtin', label: '内置 AI（用 API Key 的模型）', title: '本应用直接调模型，在「对话」里聊天、派活' }
]

/** 「类型」旁边 ⓘ 里的话：两种 AI 各是什么 */
const KIND_INFO: ReactNode = (
  <>
    <p>
      <b>外部 AI</b>：Claude、ChatGPT、Cursor 这些客户端用 token 通过 MCP 接进来。每个 AI 一个身份：独立的 token，活动记录里用颜色区分，可以单独吊销。
    </p>
    <p>
      <b>内置 AI</b>：本应用用你的 API Key 直接调模型，它用和外部 AI 一样的工具干活。建好后在<PageLink to="chat">「对话」</PageLink>里和它聊。
    </p>
  </>
)

export function NewAgent({ state, onCreated }: { state: BridgeState; onCreated: (id: string) => void }) {
  const [kind, setKind] = useState<AgentKind>('external')
  const [name, setName] = useState('')
  const [roleId, setRoleId] = useState('')
  // 整台电脑默认关，要用的自己打开
  const [machine, setMachine] = useState(false)
  // 外部身份：默认项目默认是大厅（不选项目）；进群值守默认不勾
  const [defaultWs, setDefaultWs] = useState<string>(NO_DEFAULT_WORKSPACE)
  const [duty, setDuty] = useState(false)
  const [model, setModel] = useState<AgentModel>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // 身份建好了但模型没绑上：重试时只绑模型，不再建一个同名身份
  const [createdId, setCreatedId] = useState<string>()
  const builtin = kind === 'builtin'
  const modelMissing = builtin && (!model?.providerId || !model.model?.trim())
  // 选中的默认项目只对指定成员开放：要点「创建并加入〈项目〉」才把这个新身份加进去（T-49）。内置 AI 的表单里没有默认项目。
  // 只在电脑本机的窗口里给：远端查看（手机 / 平板）不列受限项目，后台那头也拦着
  const canJoin = !window.bridge.isRemote
  const joinWs = builtin || !canJoin ? undefined : joinTargetOf(state.workspaces, defaultWs)

  async function create() {
    setBusy(true)
    setError('')
    try {
      // 内置 AI 不写默认项目：它的对话没有记是哪个项目的，照旧跟工作台当前打开的项目
      // joinWorkspace 只在按钮上写着「创建并加入〈项目〉」时带：后台只认这一项来改成员名单
      const extra = builtin ? undefined : { defaultWorkspace: defaultWs || NO_DEFAULT_WORKSPACE, ...(duty ? { duty: true } : {}), ...(joinWs ? { joinWorkspace: joinWs.id } : {}) }
      const id = createdId ?? (await window.bridge.createAgent(name.trim(), roleId || undefined, machine, extra)).id
      setCreatedId(id)
      if (builtin && model) {
        await window.bridge.setAgentModel(id, model)
        // 团队页先记住它，再切到对话
        onCreated(id)
        navigate({ section: 'chat', id })
      } else {
        onCreated(id)
      }
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-5 p-6">
      <div>
        <h2 className="text-base font-semibold">新建 AI</h2>
        {/* 一句话风险留在外面；两种类型各是什么，在「类型」旁边的 ⓘ 里 */}
        <p data-new-agent-risk className="mt-1 text-xs text-muted">
          建好就是完全权限：全部工具都能用，读写文件、执行命令都不用你批准。
        </p>
      </div>
      {!createdId && (
        <Field label="类型" info={KIND_INFO}>
          <Segmented value={kind} onChange={setKind} options={KIND_OPTIONS} />
        </Field>
      )}
      <Field label="名字">
        <Input
          autoFocus
          value={name}
          disabled={!!createdId}
          onChange={(e) => setName(e.target.value)}
          placeholder={builtin ? '如 DeepSeek 助手、代码审查员' : '如 Claude、ChatGPT、局域网笔记本'}
        />
      </Field>
      {!createdId && (
        <>
          <Field label="职位" info="可以不选。职位只是发给 AI 的一段职责说明，不限制它能做什么。">
            <RoleSelect state={state} value={roleId} onChange={setRoleId} />
          </Field>
          <Field label="整台电脑">
            <MachineSwitch state={state} on={machine} onChange={setMachine} />
          </Field>
          {!builtin && (
            <>
              <Field
                label="默认项目"
                info={DEFAULT_WS_INFO}
                hint={
                  joinWs ? (
                    <span data-new-agent-join={joinWs.id}>
                      「{joinWs.name}」只对指定成员开放。点下面的「创建并加入 {joinWs.name}」，会把这个新 AI 加为它的成员；原有成员和别的项目都不动。不点就什么都不改。
                    </span>
                  ) : undefined
                }
              >
                <DefaultWorkspaceSelect state={state} value={defaultWs} onChange={setDefaultWs} legacy={false} offerRestricted={canJoin} />
              </Field>
              <Field label="进群值守" info={DUTY_INFO}>
                <div className="space-y-2">
                  <label data-new-agent-duty className="flex cursor-pointer items-center gap-2.5 rounded-md border border-line-soft bg-panel p-3">
                    <input type="checkbox" checked={duty} onChange={(e) => setDuty(e.target.checked)} className="shrink-0 cursor-pointer accent-[#58a6ff]" />
                    <span className="text-[13px]">接入后进群值守</span>
                  </label>
                  <div data-new-agent-duty-note className="text-[11px] text-faint">
                    {DUTY_NOTE}
                  </div>
                </div>
              </Field>
            </>
          )}
        </>
      )}
      {builtin && (
        <Field label="模型">
          <AgentModelFields value={model} onChange={setModel} />
        </Field>
      )}
      {createdId && (
        <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs leading-relaxed text-warn">
          身份「{name.trim()}」已经建好，但模型没绑上。改好后点「绑定模型」重试，或先去详情页再绑。
        </div>
      )}
      {error && <div className="text-xs text-bad">{error}</div>}
      <div className="flex items-center gap-2">
        <Button data-new-agent-create variant="primary" disabled={busy || !name.trim() || modelMissing} onClick={() => void create()}>
          <Plus size={14} /> {busy ? '创建中…' : createdId ? '绑定模型' : joinWs ? `创建并加入 ${joinWs.name}` : '创建'}
        </Button>
        {createdId && (
          <Button variant="ghost" onClick={() => onCreated(createdId)}>
            去详情页
          </Button>
        )}
        {!busy && modelMissing && name.trim() && <span className="text-xs text-faint">先选好提供方和模型</span>}
      </div>
    </div>
  )
}

function mask(token: string): string {
  return token.slice(0, 6) + '•'.repeat(14) + token.slice(-4)
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-8 items-center gap-2 rounded-md border border-line-soft bg-canvas pr-1 pl-2.5 font-mono text-xs text-fg">
      <span className="w-12 shrink-0 font-sans text-faint">{label}</span>
      {children}
    </div>
  )
}


/** 授权码换 token（真正生成授权）时主进程不推送状态，详情页开着时定时刷新，顺便更新「最近使用」 */
const GRANTS_POLL_MS = 10_000

function fullTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

/** 这个 AI 当前的 MCP 连接：每个客户端会话一条，可以单条断开或全部断开（token 不变，客户端能重连） */
function AgentSessions({ agentId, sessions }: { agentId: string; sessions: number }) {
  const [list, setList] = useState<{ id: string; clientName?: string; createdAt: number; lastSeen: number; reader?: string; active?: boolean }[]>([])
  const [error, setError] = useState('')
  const reload = useCallback(() => {
    window.bridge
      .listAgentSessions(agentId)
      .then(setList)
      .catch((e) => setError(errText(e)))
  }, [agentId])
  // 在线会话数变了（BridgeState 推送）就重新拉；「在用」（3 分钟内调过工具）会随时间变，开着时每 30 秒再拉一次
  useEffect(reload, [reload, sessions])
  useEffect(() => {
    const t = setInterval(reload, 30_000)
    return () => clearInterval(t)
  }, [reload])
  if (list.length === 0) return null
  const activeCount = list.filter((s) => s.active).length
  const drop = async (sessionId?: string) => {
    setError('')
    try {
      await window.bridge.disconnectAgent(agentId, sessionId)
      reload()
    } catch (e) {
      setError(errText(e))
    }
  }
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2 text-xs font-medium text-muted">
        当前连接 <span className="text-faint">{list.length}</span>
        <InfoTip>断开只结束这次会话，token 不变，客户端下次调用会重新握手。要彻底拦住它，用下面的「更换 token」或「吊销」。</InfoTip>
        {list.length > 1 && (
          <button data-sessions-drop-all className="ml-auto cursor-pointer text-faint hover:text-bad" onClick={() => void drop()}>
            全部断开
          </button>
        )}
      </div>
      {/* 有的客户端（Gemini 网页版）每次同步、每个对话都新开会话，半小时没请求才清掉：列表限高，多了在框里滚 */}
      <div data-agent-sessions className="max-h-64 divide-y divide-line-soft overflow-y-auto rounded-md border border-line-soft bg-canvas">
        {list.map((s) => (
          <div key={s.id} data-agent-session className="flex items-center gap-2.5 py-1.5 pr-1.5 pl-2.5 text-xs">
            <Circle size={8} className="shrink-0 fill-ok text-ok" />
            <span data-session-name className="min-w-0 flex-1 truncate text-fg" title={`${s.clientName ?? '未知客户端'}${s.reader ? ` · 副连接 ${s.reader}` : ''}`}>
              {s.clientName ?? '未知客户端'}
              {s.reader && <span className="ml-1.5 text-faint">副连接 {s.reader}</span>}
            </span>
            {s.active && (
              <span data-session-active className="shrink-0 rounded bg-ok/15 px-1.5 text-ok" title="最近 3 分钟调过工具">
                在用
              </span>
            )}
            <span data-session-time className="text-faint">连上 {timeAgo(s.createdAt)} · 最近 {timeAgo(s.lastSeen)}</span>
            <Button size="sm" variant="ghost" onClick={() => void drop(s.id)}>
              断开
            </Button>
          </div>
        ))}
      </div>
      {activeCount >= 2 && (
        <div data-sessions-concurrent className="text-xs text-warn">
          有 {activeCount} 个连接在同时干活，可能是两个对话在用同一个身份
        </div>
      )}
      {error && <div className="text-xs text-bad">{error}</div>}
    </section>
  )
}

export function AgentDetail({ state, agent, onRemoved }: { state: BridgeState; agent: Agent; onRemoved: () => void }) {
  const tier = toolTierOf(agent)
  const [name, setName] = useState(agent.name)
  const [reveal, setReveal] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState<ConnectionInfo>()
  const [grants, setGrants] = useState<OAuthGrantInfo[]>()
  const [grantsError, setGrantsError] = useState('')
  useEffect(() => {
    setName(agent.name)
    setReveal(false)
    setError('')
    setGrantsError('')
  }, [agent.id, agent.name])
  const p = state.presence.find((x) => x.agentId === agent.id)
  const activity = memberStatusOf(state, agent.id)
  const status = state.paused && p ? 'paused' : activity?.status ?? (p ? 'idle' : 'offline')
  const meta = MEMBER_STATUS_META[status]
  const settings = useRef<HTMLElement>(null)
  const tierTitle = TOOL_TIERS.find((t) => t.id === tier)?.title

  // 地址、认证方式或 token 变了就重新取连接信息
  const urlsKey = [state.authMode, state.urls.local, ...(state.urls.lan ?? []), state.urls.public ?? ''].join('\n')
  useEffect(() => {
    let alive = true
    window.bridge.connectionInfo(agent.id).then(
      (i) => alive && setInfo(i),
      () => alive && setInfo(undefined)
    )
    return () => {
      alive = false
    }
  }, [agent.id, agent.token, urlsKey])
  // 切换 AI 或更换 token 后，旧结果不再显示
  const conn = info && info.token === agent.token ? info : undefined

  // 只用最后一次请求的结果，避免慢的旧请求覆盖新结果
  const grantsSeq = useRef(0)
  const reloadGrants = useCallback(async () => {
    const n = ++grantsSeq.current
    try {
      const list = await window.bridge.listOAuthGrants()
      if (n !== grantsSeq.current) return
      setGrants(list)
      setGrantsError('')
    } catch (e) {
      if (n === grantsSeq.current) setGrantsError(errText(e))
    }
  }, [])
  const pendingKey = (state.oauthPending ?? []).map((x) => x.id).join(',')
  const agentsKey = state.agents.map((a) => `${a.id}:${a.token}`).join(',')
  useEffect(() => {
    void reloadGrants()
  }, [reloadGrants, agent.id, pendingKey, agentsKey])
  useEffect(() => {
    const t = setInterval(() => void reloadGrants(), GRANTS_POLL_MS)
    return () => clearInterval(t)
  }, [reloadGrants])
  const myGrants = grants?.filter((g) => g.agentId === agent.id).sort((a, b) => b.createdAt - a.createdAt)
  const revokeGrant = (id: string) => async () => {
    setGrantsError('')
    try {
      await window.bridge.revokeOAuthGrant(id)
    } catch (e) {
      setGrantsError(errText(e))
    }
    await reloadGrants()
  }
  const run = (fn: () => Promise<unknown>) => async () => {
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errText(e))
    }
  }

  return (
    <div data-agent-detail className="mx-auto max-w-2xl space-y-5 p-4">
      <div className="space-y-3 rounded-xl border border-line bg-panel p-3 shadow-sm">
        <div className="flex items-center gap-3">
          <Avatar name={agent.name} color={agent.color} size={40} active={!state.paused && !!activity && isBusy(activity)} />
          <div className="min-w-0 flex-1">
            <Input
              aria-label="成员名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              title={name}
              onBlur={() => name.trim() && name !== agent.name && void run(() => window.bridge.updateAgent(agent.id, { name }))()}
              className="h-8 border-transparent bg-transparent px-0 text-base font-semibold hover:border-line focus:px-2.5"
            />
            <div className="truncate text-xs text-muted" title={p?.clientName}>
              {p ? `在线 · ${p.clientName ?? '未知客户端'} · ${p.sessions} 个会话 · ${timeAgo(p.lastSeen)}活动` : `创建于 ${timeAgo(agent.createdAt)}`}
            </div>
          </div>
          <span data-agent-status={status} className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-canvas px-2 py-1 text-xs font-medium text-muted"
            style={status === 'offline' ? undefined : { color: meta.color }} title={meta.hint}>
            <span className="h-1.5 w-1.5 rounded-full bg-current" />{meta.label}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-line-soft pt-3" data-agent-quick-actions>
          <CopyButton key={agent.id} size="md" primary label="复制接入说明" text={async () => (await window.bridge.connectionInfo(agent.id)).prompt} />
          <InfoTip>含地址、token 和不支持请求头时的写法，只发给可信的 AI 客户端。</InfoTip>
          <InstructionsPreviewButton agentId={agent.id} agentName={agent.name} />
          <button type="button" className="flex min-h-8 max-w-full cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-accent hover:bg-accent/10"
            onClick={() => {
              settings.current?.scrollIntoView({ block: 'start' })
              settings.current?.querySelector<HTMLSelectElement>('[data-agent-client]')?.focus({ preventScroll: true })
            }}>
            <span className="truncate">{presetOf(clientOf(agent))?.label ?? '客户端'} · {tierTitle}</span><ChevronRight size={13} className="shrink-0" />
          </button>
        </div>
        <p className="text-[11px] leading-relaxed text-muted">接入说明含密钥，只发给可信客户端。{tier === 'chat' ? '仅可群聊，不能操作本机文件。' : '此身份可直接改文件、执行命令。'}</p>
      </div>

      <section className="space-y-2">
        <div className="text-xs font-medium text-muted">接入</div>
        {/* 地址三选一、各客户端的配置片段、测试连接；地址行（含局域网、公网）在向导里 */}
        {conn ? (
          <ConnectGuide key={agent.id} agentId={agent.id} info={conn} reveal={reveal} />
        ) : (
          <Row label="本机">
            <span className="selectable flex-1 truncate">{state.mcpUrl}</span>
            <CopyButton text={state.mcpUrl} label="" />
          </Row>
        )}
        <Row label="Token">
          <span className="selectable flex-1 truncate">{reveal ? agent.token : mask(agent.token)}</span>
          <IconButton title={reveal ? '隐藏' : '显示'} onClick={() => setReveal(!reveal)}>
            {reveal ? <EyeOff size={13} /> : <Eye size={13} />}
          </IconButton>
          <CopyButton key={agent.id} text={agent.token} label="" title="复制 Token" />
        </Row>
      </section>

      <AgentSessions agentId={agent.id} sessions={p?.sessions ?? 0} />

      <section className="space-y-2">
        <div className="text-xs font-medium text-muted">
          网页连接（OAuth）
          <InfoTip className="ml-1">
            {state.authMode === 'link' ? (
              <>
                当前是「链接直连」，网页 AI 不走 OAuth：在 Sesame / ChatGPT / Claude.ai 添加时直接填
                {conn?.publicUrlWithToken ? '上面的「公网链接」' : '带 token 的公网链接（先在设置里开启公网隧道）'}即可。需要 OAuth 时到<PageLink to="settings">设置</PageLink> → 公网隧道里切换。
              </>
            ) : (
              <>
                在 ChatGPT / Claude.ai 添加连接器时，地址填
                {conn?.publicUrl ? '上面的公网地址' : '公网地址（先在设置里开启公网隧道）'}，认证选 OAuth；桌面上弹出确认框时，绑定身份选「{agent.name}」。
              </>
            )}
          </InfoTip>
        </div>
        {myGrants && myGrants.length > 0 && (
          <div className="divide-y divide-line-soft rounded-md border border-line-soft bg-canvas">
            {myGrants.map((g) => (
              <div key={g.id} className="flex items-center gap-2.5 py-1.5 pr-1.5 pl-2.5">
                <Link2 size={14} className="shrink-0 text-faint" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">{g.clientName}</div>
                  <div className="truncate text-[11px] text-faint">
                    授权于 {fullTime(g.createdAt)} · 最近使用 {timeAgo(g.lastUsedAt)}
                  </div>
                </div>
                <ConfirmButton confirmText="确认撤销？" onConfirm={revokeGrant(g.id)}>
                  撤销
                </ConfirmButton>
              </div>
            ))}
          </div>
        )}
        {myGrants && myGrants.length === 0 && (
          <div data-agent-oauth-empty className="rounded-md border border-dashed border-line-soft px-3 py-2.5 text-xs text-muted">
            {state.authMode === 'link' ? '当前是「链接直连」，网页 AI 不走 OAuth。' : '还没有网页 AI 通过 OAuth 连接到这个身份。'}
          </div>
        )}
        {grantsError && <div className="text-xs text-bad">{grantsError}</div>}
      </section>

      <section ref={settings} className="scroll-mt-3 space-y-4">
        <div data-agent-tier-summary={tier} className="rounded-md border border-line-soft bg-panel px-3 py-2.5 text-xs leading-relaxed text-muted">
          {tier === 'chat' ? (
            <>
              <span className="text-fg">只群聊</span>：它只能在群里收发消息，读不了也改不了这台电脑上的文件，不能执行命令。
            </>
          ) : tier === 'lite' ? (
            <>
              <span className="text-fg">只给文件和终端工具</span>：读写文件、执行命令都是直接做，不用你批准。
            </>
          ) : (
            <>
              <span className="text-fg">完全权限</span>：全部工具都能用，读写文件、执行命令、结束进程都是直接做，不用你批准。
            </>
          )}
          要拦住它，用顶栏的「全部停下」，或者下面的「更换 token」「吊销」。
        </div>
        <Field label="整台电脑" hint={tier === 'chat' ? '只群聊这一档没有文件工具，这个开关对它不起作用' : undefined}>
          <MachineSwitch state={state} on={agent.machineAccess === true} disabled={tier === 'chat'} onChange={(on) => void run(() => window.bridge.updateAgent(agent.id, { machineAccess: on }))()} />
        </Field>
        <Field
          label="客户端"
          info="它接的是哪个客户端。选了会一键套用那个客户端的工具范围，之后还能在下面单独改。选 Gemini 网页版时所有工具都标成只读（不弹授权框），设上或改掉都会断开重连一次；别的客户端只是标签，不断开。"
          hint={(() => {
            const p = presetOf(clientOf(agent))
            if (!p) return undefined
            return tier === p.tier ? p.note : `工具范围和「${p.label}」的预设不一样（预设是「${TOOL_TIERS.find((t) => t.id === p.tier)?.title ?? p.tier}」）。`
          })()}
        >
          <ClientPicker
            value={clientOf(agent)}
            onChange={(c) => {
              const p = presetOf(c)
              void run(() => window.bridge.updateAgent(agent.id, p ? { client: p.id, ...patchOfToolTier(p.tier) } : { client: '' }))()
            }}
          />
        </Field>
        <Field label="工具范围" info="换一档后这个 AI 会断开重连一次，重连后拿到新的工具清单。" hint="换到「只群聊」时，它正在跑的命令会被停掉。">
          <ToolTierPicker name={agent.id} value={tier} onChange={(t) => void run(() => window.bridge.updateAgent(agent.id, patchOfToolTier(t)))()} />
        </Field>
        <Field label="职位" info="职位只是发给 AI 的一段职责说明，不限制它能做什么。换职位不会断开连接。">
          <RoleSelect state={state} value={agent.roleId} onChange={(id) => void run(() => window.bridge.updateAgent(agent.id, { roleId: id }))()} />
        </Field>
        <Field
          label="默认项目"
          info={DEFAULT_WS_INFO}
          hint={
            defaultWorkspaceGone(state, agent) ? (
              <span data-agent-default-ws-gone className="text-warn">
                选定的项目现在用不了：它没写项目的调用都会报错，不会改用别的项目。重新选一个。
              </span>
            ) : undefined
          }
        >
          <DefaultWorkspaceSelect state={state} agentId={agent.id} value={agent.defaultWorkspace} onChange={(v) => void run(() => window.bridge.updateAgent(agent.id, { defaultWorkspace: v }))()} />
        </Field>
        <Field label="进群值守" info={DUTY_INFO}>
          <DutySettings agent={agent} tier={tier} onChange={(patch) => void run(() => window.bridge.updateAgent(agent.id, patch))()} />
        </Field>
      </section>

      <AgentModelCard state={state} agent={agent} />

      {error && <div className="text-xs text-bad">{error}</div>}

      <section data-agent-danger className="flex gap-2 border-t border-line-soft pt-4">
        <ConfirmButton size="md" confirmText="确认更换？旧 token 立刻失效" onConfirm={run(() => window.bridge.rotateToken(agent.id))}>
          <KeyRound size={13} /> 更换 token
        </ConfirmButton>
        <ConfirmButton
          size="md"
          confirmText="确认吊销？"
          onConfirm={run(async () => {
            await window.bridge.removeAgent(agent.id)
            onRemoved()
          })}
        >
          <Trash2 size={13} /> 吊销
        </ConfirmButton>
        {/* 会丢东西的那一句留在外面 */}
        <span data-agent-revoke-risk className="self-center text-xs text-faint">
          吊销后它的私有记忆一并删除，没做完的任务退回待认领。
          <InfoTip className="ml-1">吊销或更换 token 时，这个 AI 的 OAuth 授权会一并失效。更换 token 后旧的立刻不能用，要把新的发给它。</InfoTip>
        </span>
      </section>
    </div>
  )
}

export function RoleEditor({ state, role, onSaved, onRemoved }: { state: BridgeState; role?: Role; onSaved: (id: string) => void; onRemoved: () => void }) {
  const [name, setName] = useState('')
  const [desc, setDesc] = useState('')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    setName(role?.name ?? '')
    setDesc(role?.description ?? '')
    setError('')
  }, [role?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const holders = role ? state.agents.filter((a) => a.roleId === role.id) : []

  async function save() {
    setError('')
    try {
      const r = await window.bridge.saveRole({ id: role?.id, name, description: desc })
      setSaved(true)
      setTimeout(() => setSaved(false), 1500)
      onSaved(r.id)
    } catch (e) {
      setError(errText(e))
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-5 p-6">
      <div className="flex items-center gap-2">
        <Briefcase size={16} className="shrink-0 text-faint" />
        <h2 className="min-w-0 text-base font-semibold break-words">{role ? role.name : '新建职位'}</h2>
        {role?.builtin && <Badge>预设</Badge>}
        {holders.length > 0 && (
          <div className="flex shrink-0 -space-x-1">
            {holders.map((a) => (
              <Avatar key={a.id} name={a.name} color={a.color} size={18} />
            ))}
          </div>
        )}
        {role && (
          <div className="ml-auto shrink-0">
            <ConfirmButton confirmText="确认删除？" onConfirm={async () => (await window.bridge.removeRole(role.id), onRemoved())}>
              <Trash2 size={12} /> 删除
            </ConfirmButton>
          </div>
        )}
      </div>
      <Field label="名称">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="如 前端开发" />
      </Field>
      <Field
        label="职责说明"
        info={
          <>
            <p>AI 连接时随说明一起收到，写清楚它该做什么、不该做什么。这只是给 AI 的说明，不是限制：职位不影响它能用的工具和权限。</p>
            <p>保存后，担任这个职位的 AI 会收到一条通知，让它重新看职责说明；连接不断。</p>
          </>
        }
      >
        <TextArea rows={8} value={desc} onChange={(e) => setDesc(e.target.value)} />
      </Field>
      {error && <div className="text-xs text-bad">{error}</div>}
      <Button variant="primary" disabled={!name.trim()} onClick={save}>
        {saved ? <Check size={14} /> : null}
        {saved ? '已保存' : role ? '保存' : '创建'}
      </Button>
    </div>
  )
}

export function TeamEmpty() {
  return <EmptyState icon={<Users size={28} />} title="选择一个 AI 或职位" hint="左侧列出所有接入身份和职位" />
}

