import { Check, MessageSquarePlus, Split } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Agent, BridgeState } from '../../../core/types'
import { errText } from '../lib/format'
import { canAccess, channelInfo, channelLabel, leadOf, newThread, partsOf, subsOf, wsChannel } from '../lib/groupChat'
import { autoGroupTitle, nextGroupTitle, onNewGroupChat, type NewGroupChatRequest } from '../lib/groupChatDialog'
import { MemberPicker } from './MemberPicker'
import { Button, cx, Input, TextArea } from './ui'

/** 能进这个项目的 AI：新群只能从这些里挑 */
function candidatesOf(state: BridgeState, workspaceId: string): Agent[] {
  return state.agents.filter((a) => canAccess(a, wsChannel(workspaceId), state.workspaces ?? []))
}

/**
 * 打开时默认勾谁：照 base 那个群现在的人来。
 * 「灵感激荡」是参与讨论的 AI，「代理模式」是主脑加子代理，任务的线是线里的 AI；找不到那个群就全勾
 */
export function defaultPicked(state: BridgeState, base: string, candidates: Agent[]): string[] {
  const ids = candidates.map((a) => a.id)
  const info = channelInfo(state, base)
  if (!info) return ids
  if (info.task) {
    const inTask = new Set(info.task.memberIds)
    return ids.filter((id) => inTask.has(id))
  }
  const lead = leadOf(state, base)
  if (lead) {
    const subs = new Set(subsOf(state, base, candidates)?.ids ?? [])
    return ids.filter((id) => id === lead.id || subs.has(id))
  }
  return partsOf(state, base, candidates)?.ids ?? ids
}

/**
 * 新建群聊 / 另起一个群。挂在 App 上，由 lib/groupChatDialog 叫出来。
 * 群名、参与的 AI、（另起时）第一条消息和要不要归档旧群一次交给主进程：校验不过就不建，旧群不动
 */
export function NewGroupChatDialog({ state }: { state: BridgeState }) {
  const [req, setReq] = useState<NewGroupChatRequest | null>(null)
  const [title, setTitle] = useState('')
  const [sel, setSel] = useState<string[]>([])
  /** 打开那一刻默认勾的人：「和当前群一样」点回去用，列表里也排在前面 */
  const [initial, setInitial] = useState<string[]>([])
  const [first, setFirst] = useState('')
  const [archive, setArchive] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /** 弹窗本体：打开时从里面找到群名输入框聚焦（ui 的 Input 不转发 ref） */
  const boxRef = useRef<HTMLDivElement>(null)
  const requestId = useRef(0)
  // 登记一次就够：打开时要读最新的 state，用 ref 带进去
  const stateRef = useRef(state)
  stateRef.current = state

  useEffect(
    () =>
      onNewGroupChat((r) => {
        requestId.current++
        const s = stateRef.current
        const base = r.from ?? r.base ?? wsChannel(r.workspaceId)
        const picked = defaultPicked(s, base, candidatesOf(s, r.workspaceId))
        const fromInfo = r.from ? channelInfo(s, r.from) : undefined
        setTitle(fromInfo ? nextGroupTitle(channelLabel(fromInfo)) : '')
        setSel(picked)
        setInitial(picked)
        setFirst('')
        setArchive(false)
        setBusy(false)
        setError('')
        setReq(r)
      }),
    []
  )

  useEffect(() => {
    if (!req) return
    const frame = requestAnimationFrame(() => {
      const input = boxRef.current?.querySelector<HTMLInputElement>('[data-ngc-title]')
      input?.focus()
      input?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [req])

  useEffect(() => {
    if (!req || busy) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229 && !e.defaultPrevented) setReq(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [req, busy])

  if (!req) return null
  const ws = (state.workspaces ?? []).find((w) => w.id === req.workspaceId)
  if (!ws) return null
  const fromInfo = req.from ? channelInfo(state, req.from) : undefined
  const starting = !!req.from
  const fromName = fromInfo ? channelLabel(fromInfo) : '这个群'
  // 另开的群才能归档；项目的主群聊常驻，任务的线跟着任务走
  const canArchive = !!fromInfo?.thread && !fromInfo.task && !fromInfo.thread.archived
  const candidates = candidatesOf(state, req.workspaceId)
  const first3 = new Set(initial)
  // 默认勾的排前面，其余按原来的顺序；勾选时不重排，免得行在鼠标底下跳
  const ordered = [...candidates.filter((a) => first3.has(a.id)), ...candidates.filter((a) => !first3.has(a.id))]
  const picked = candidates.map((a) => a.id).filter((id) => sel.includes(id))
  const sameAsInitial = picked.length === initial.length && picked.every((id) => first3.has(id))
  const heading = starting ? '另起一个群' : '新建群聊'
  const online = (id: string): boolean => state.presence.some((p) => p.agentId === id && p.sessions > 0)

  const submit = async () => {
    if (busy || picked.length === 0) return
    const submitting = requestId.current
    setBusy(true)
    setError('')
    try {
      const id = await newThread(req.workspaceId, {
        title: title.trim() || autoGroupTitle(),
        // 全部勾上就是「不挑人」（老规矩：能进这个项目的 AI 都参与，以后加进项目的也算），不传名单
        ...(picked.length === candidates.length ? {} : { participants: picked }),
        ...(starting && first.trim() ? { firstMessage: first.trim() } : {}),
        ...(starting && archive && canArchive && req.from ? { archiveChannel: req.from } : {})
      })
      if (requestId.current !== submitting) return
      setReq(null)
      req.onCreated?.(id)
    } catch (e) {
      if (requestId.current === submitting) setError(errText(e))
    } finally {
      if (requestId.current === submitting) setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" data-new-group-chat={starting ? 'start-over' : 'new'}>
      <div ref={boxRef} role="dialog" aria-modal="true" aria-label={heading} className="max-h-full w-full max-w-md overflow-auto rounded-lg border border-line bg-panel shadow-2xl">
        <div className="border-b border-line-soft px-5 py-4">
          <div className="flex items-center gap-2 text-[13px] font-medium">
            {starting ? <Split size={15} className="text-accent" /> : <MessageSquarePlus size={15} className="text-accent" />}
            <span className="truncate">{heading}</span>
          </div>
          <div className="mt-1 truncate text-[11px] text-faint">{starting ? `接着「${fromName}」往下聊 · 在「${ws.name}」里` : `在「${ws.name}」里`}</div>
        </div>

        <div className="space-y-3 px-5 py-4">
          <div>
            <div className="mb-1 text-[11px] text-muted">群名</div>
            <Input
              data-ngc-title
              value={title}
              maxLength={60}
              placeholder={`不填就叫「${autoGroupTitle()}」，以后能改`}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void submit()
              }}
            />
          </div>

          <div className="rounded-md border border-line-soft bg-canvas p-1.5">
            <MemberPicker key={requestId.current} mode="new" agents={ordered} sel={picked} onChange={setSel} online={online}
              empty="这个项目还没有能用的 AI。先在侧栏右键项目，「成员」里加。" />
            {!sameAsInitial && initial.length > 0 && (
              <button type="button" className="mt-1 cursor-pointer px-1.5 text-[11px] text-muted hover:text-fg" onClick={() => setSel(initial)}>
                和当前群一样
              </button>
            )}
          </div>
          <div className="text-[11px] leading-relaxed text-faint">
            没勾的 AI 收不到这个群的消息；你点名它的那一句照样送到。默认勾的是{starting ? `「${fromName}」` : '当前群'}的那几个，不是项目里的全部 AI。
            {picked.length === 0 && <span className="text-warn"> 至少勾一个。</span>}
            {picked.length > 0 && picked.length === candidates.length && ' 全部勾上就是不挑人：以后加进这个项目的 AI 也会参与。'}
          </div>

          {starting && (
            <>
              <div>
                <div className="mb-1 text-[11px] text-muted">第一条消息（可选，你来写；不会自动搬聊天记录）</div>
                <TextArea
                  data-ngc-first
                  rows={4}
                  value={first}
                  maxLength={8000}
                  placeholder={'写给新群的开场：上一个群的结论、还没做完的事。\nCtrl + Enter 直接建群'}
                  onChange={(e) => setFirst(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && e.keyCode !== 229) void submit()
                  }}
                />
              </div>
              <button
                type="button"
                role="checkbox"
                aria-checked={canArchive && archive}
                aria-disabled={!canArchive}
                data-ngc-archive
                disabled={!canArchive}
                onClick={() => setArchive((v) => !v)}
                className={cx('flex w-full items-start gap-2 rounded px-1.5 py-1 text-left', canArchive ? 'cursor-pointer hover:bg-hover' : 'cursor-default opacity-60')}
              >
                <span
                  data-ngc-check
                  className={cx(
                    'mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border',
                    canArchive && archive ? 'border-accent bg-accent text-[#0d1117]' : 'border-line'
                  )}
                >
                  {canArchive && archive && <Check size={10} strokeWidth={3} />}
                </span>
                <span className="min-w-0 text-xs">
                  建好后把「{fromName}」归档
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-faint">
                    {canArchive
                      ? '可以恢复。归档后新来的 AI 不再读它的旧记录；先建新群，建成了才归档。'
                      : fromInfo?.task
                        ? '任务的线跟着任务走，不能单独归档。'
                        : `「${fromName}」是这个项目常驻的群，不能归档。想清掉它的旧记录，在侧栏右键它，选「清空消息」。`}
                  </span>
                </span>
              </button>
            </>
          )}
          {error && (
            <div className="text-xs text-bad" data-ngc-error>
              {error}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-1.5 border-t border-line-soft px-5 py-3">
          <Button variant="ghost" data-ngc-cancel disabled={busy} onClick={() => setReq(null)}>
            取消
          </Button>
          <Button variant="primary" data-ngc-submit disabled={busy || picked.length === 0} onClick={() => void submit()}>
            {busy ? '处理中…' : starting ? '另起' : '建群'}
          </Button>
        </div>
      </div>
    </div>
  )
}
