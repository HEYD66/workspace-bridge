import { Check, ChevronRight, Search } from 'lucide-react'
import { useRef, useState, type KeyboardEvent, type Ref } from 'react'
import type { Agent } from '../../../shared/api'
import { useMemberGroups } from '../lib/memberGroups'
import { filterMembers, memberSections, selectMembers } from '../lib/memberGroupSections'
import { Avatar, Badge, cx } from './ui'

interface Props {
  mode: 'workspace' | 'new' | 'lead' | 'subs' | 'parts'
  agents: Agent[]
  sel: string[]
  onChange: (ids: string[]) => void
  online?: (id: string) => boolean
  listRef?: Ref<HTMLDivElement>
  empty?: string
}

export function MemberPicker({ mode, agents, sel, onChange, online, listRef, empty }: Props) {
  const single = mode === 'lead'
  const popup = single || mode === 'subs' || mode === 'parts'
  const mg = useMemberGroups()
  const [query, setQuery] = useState('')
  const [onlySelected, setOnlySelected] = useState(false)
  const [expanded, setExpanded] = useState(new Set<string | null>())
  const search = useRef<HTMLInputElement>(null)
  const selected = new Set(sel)
  const sections = memberSections(agents, mg.groups, mg.groupOf, false)
  const filtered = !!query.trim() || onlySelected
  const groups = (sections ?? [{ id: null, name: '', members: agents }]).map((s) => ({
    ...s, members: filterMembers(s.members, s.name, query).filter((a) => !onlySelected || selected.has(a.id))
  })).filter((s) => s.members.length)
  const visible = groups.flatMap((s) => s.members)
  const keyboardRows = single ? groups.filter((s) => !sections || filtered || expanded.has(s.id)).flatMap((s) => s.members) : []
  const [focusedId, setFocusedId] = useState<string>()
  const tabId = keyboardRows.find((a) => a.id === focusedId)?.id ?? keyboardRows.find((a) => selected.has(a.id))?.id ?? keyboardRows[0]?.id
  // 代理模式下换主脑立即生效：方向键只移动焦点，Enter / 空格才提交。
  const navigate = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const fromSearch = e.target === search.current
    if (!popup && fromSearch && e.key === 'Escape' && query) {
      e.preventDefault()
      e.stopPropagation()
      setQuery('')
      return
    }
    if (!single || !(e.target instanceof HTMLElement)) return
    if (fromSearch ? !['ArrowUp', 'ArrowDown'].includes(e.key) : !e.target.hasAttribute('data-lead-option')) return
    const options = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-lead-option]'))
    if (!options.length) {
      if (fromSearch) e.currentTarget.querySelector<HTMLButtonElement>('[data-group-toggle]:enabled')?.focus()
      return
    }
    const i = options.findIndex((button) => button === e.target)
    const n = options.length
    let next: number
    switch (e.key) {
      case 'ArrowDown': case 'ArrowRight': next = (i + 1) % n; break
      case 'ArrowUp': case 'ArrowLeft': next = (i <= 0 ? n : i) - 1; break
      case 'Home': next = 0; break
      case 'End': next = n - 1; break
      default: return
    }
    e.preventDefault()
    options[next].focus({ preventScroll: true })
    options[next].scrollIntoView({ block: 'nearest' })
  }
  const pick = (members: typeof agents, on: boolean) => onChange(selectMembers(sel, members, on))
  const row = (a: typeof agents[number]) => {
    const on = selected.has(a.id)
    return (
      <button
        type="button"
        key={a.id}
        title={a.name}
        role={single ? 'radio' : 'checkbox'}
        tabIndex={single && a.id !== tabId ? -1 : 0}
        onFocus={single ? () => setFocusedId(a.id) : undefined}
        aria-checked={on}
        data-member-option={mode === 'workspace' ? a.id : undefined}
        data-ngc-option={mode === 'new' ? a.id : undefined}
        data-sub-option={popup && !single ? a.id : undefined}
        data-lead-option={single ? a.id : undefined}
        onClick={() => single ? onChange([a.id]) : pick([a], !on)}
        className="flex w-full cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent aria-checked:bg-accent/10"
      >
        <span data-wm-check={mode === 'workspace' ? '' : undefined} data-ngc-check={mode === 'new' ? '' : undefined}
          className={cx('flex h-3.5 w-3.5 shrink-0 items-center justify-center border', single ? 'rounded-full' : 'rounded-sm', on ? 'border-accent bg-accent text-[#0d1117]' : 'border-line')}>
          {on && <Check size={10} strokeWidth={3} />}
        </span>
        <Avatar name={a.name} color={a.color} size={18} />
        <span className={cx('min-w-0 flex-1 truncate text-xs', !on && 'text-muted')}>{a.name}</span>
        {online && (online(a.id)
          ? <span className="shrink-0 text-[11px] text-ok">在线</span>
          : <span className="shrink-0 text-[11px] text-faint">{mode === 'new' ? '不在线' : '离线'}</span>)}
        {mode === 'workspace' && a.machineAccess && <Badge className="shrink-0">整台电脑</Badge>}
      </button>
    )
  }

  return (
    <div data-member-picker={mode} onKeyDown={navigate} className={mode === 'workspace' ? 'rounded-md border border-line-soft bg-canvas p-2' : ''}>
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search size={13} aria-hidden className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted" />
          <input ref={search} type="search" aria-label="搜索 AI 或分组" placeholder="搜索 AI 或分组" value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-8 w-full rounded-md border border-line bg-panel pr-2 pl-7 text-xs outline-none focus:border-accent" />
        </div>
        {!single && <button type="button" aria-pressed={onlySelected} onClick={() => setOnlySelected(!onlySelected)}
          className="shrink-0 cursor-pointer rounded px-1.5 py-1 text-xs text-muted hover:bg-hover aria-pressed:bg-accent/15 aria-pressed:text-accent">只看已选</button>}
      </div>
      {!single && <div className="flex items-center justify-between px-1 py-1.5 text-[11px] text-muted">
        <span data-ngc-count={mode === 'new' ? '' : undefined}>{mode === 'new' ? '参与的 AI' : '已选'} {sel.length}/{agents.length}</span>
        <span data-wm-pick={mode === 'workspace' ? '' : undefined} data-ngc-pick={mode === 'new' ? '' : undefined}
          data-sub-all={popup ? '' : undefined} className="flex gap-2">
          {!onlySelected && <button type="button" disabled={!visible.length} className="cursor-pointer hover:text-fg" onClick={() => pick(visible, true)}>
            {filtered ? '全选结果' : '全选'}
          </button>}
          <button type="button" disabled={!visible.length} className="cursor-pointer hover:text-fg" onClick={() => pick(visible, false)}>
            {filtered ? '清除结果勾选' : '全不选'}
          </button>
        </span>
      </div>}
      <div ref={listRef} data-sub-options={popup ? '' : undefined} role={single ? 'radiogroup' : undefined} aria-label={single ? '主脑，方向键浏览，回车确认' : undefined}
        className={cx('max-h-60 overflow-y-auto overscroll-contain', single && 'mt-1')}>
        {!visible.length && <div role="status" className="space-y-1 p-3 text-center text-xs text-muted">
          <div>{!agents.length ? empty ?? '还没有 AI，先在团队页新建。' : onlySelected && !sel.length ? '尚未选择成员' : '没有匹配的 AI'}</div>
          {agents.length > 0 && filtered && <button type="button" className="cursor-pointer rounded px-2 py-1 text-accent hover:bg-accent/10"
            onClick={() => { setQuery(''); setOnlySelected(false); search.current?.focus() }}>显示全部成员</button>}
        </div>}
        {groups.map(({ id, name, members }) => {
          if (!sections) return members.map(row)
          const count = members.filter((a) => selected.has(a.id)).length
          const open = filtered || expanded.has(id)
          return (
            <div key={id ?? ''}>
              <div className="flex items-center gap-2 rounded px-1.5 text-xs hover:bg-hover">
                {!single && <button type="button" data-group-check={id ?? ''} role="checkbox" aria-label={filtered ? name + '的匹配成员' : name}
                  aria-checked={count === members.length ? true : count ? 'mixed' : false}
                  onClick={() => pick(members, count !== members.length)}
                  className="-mx-1 flex h-7 w-6 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-accent/10">
                  <span className={cx('flex h-3.5 w-3.5 items-center justify-center rounded-sm border', count ? 'border-accent bg-accent text-canvas' : 'border-line')}>
                    {count === members.length ? <Check size={10} strokeWidth={3} /> : count > 0 && <span className="h-0.5 w-2 bg-current" />}
                  </span>
                </button>}
                <button type="button" data-group-toggle={id ?? ''} className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 disabled:cursor-default"
                  aria-expanded={open} disabled={filtered} onClick={() => {
                    const next = new Set(expanded)
                    if (open) next.delete(id)
                    else next.add(id)
                    setExpanded(next)
                  }}>
                  <span className="truncate">{name}</span>
                  <span className={cx('ml-auto shrink-0', count ? 'text-accent' : 'text-muted')}>
                    {single ? (count ? '当前主脑' : members.length) : count + '/' + members.length}
                  </span>
                  {!filtered && <ChevronRight size={13} className={cx('text-muted', open && 'rotate-90')} />}
                </button>
              </div>
              {open && <div className="pl-4">{members.map(row)}</div>}
            </div>
          )
        })}
      </div>
    </div>
  )
}
