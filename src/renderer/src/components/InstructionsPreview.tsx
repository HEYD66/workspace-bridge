// 团队页「看它连上时收到什么」：这个身份现在连上时，握手拿到的开场说明全文和工具清单（lead-dsh，12-04）。
// 用户在群里问过「AI 连接之后它会获取到什么信息」「自动收到的这个我能改吗」——这里直接给他看，并说清哪些能在界面上改。
// 数据来自 window.bridge.instructionsPreview：和真实握手同一条路拼出来，但不领首次报到提示、不改任何状态
import { ChevronDown, ChevronRight, FileText, Loader2, X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { errText } from '../lib/format'
import { Button, CopyButton, IconButton } from './ui'

type Preview = { instructions: string; tools: { name: string; description: string }[] }

/** 哪些内容能在界面上改：按开场说明里的段落对照（措辞和 TeamView、记忆页、项目成员一致） */
const EDITABLE: { what: string; where: string }[] = [
  { what: '名字、职位', where: '团队页这个 AI 的详情' },
  { what: '职位的职责说明', where: '团队页「职位」，原样发给担任这个职位的 AI' },
  { what: '能进哪些项目', where: '项目的成员名单（项目右键「成员」）和「整台电脑」开关' },
  { what: '默认项目、接入后进群值守', where: '团队页这个 AI 的详情' },
  { what: '全局记忆、置顶的个人记忆', where: '记忆页（置顶、归档、删除）' },
  { what: '可用技能', where: '技能页（停用、删除）' },
  { what: '使用规则那十几条、本机路径、「你上次停在这里」', where: '写在程序里，界面上改不了' }
]

export function InstructionsPreviewButton({ agentId, agentName }: { agentId: string; agentName: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="md" onClick={() => setOpen(true)} data-brief-preview-button>
        <FileText size={13} /> 看它连上时收到什么
      </Button>
      {open && <InstructionsPreviewDialog agentId={agentId} agentName={agentName} onClose={() => setOpen(false)} />}
    </>
  )
}

function InstructionsPreviewDialog({ agentId, agentName, onClose }: { agentId: string; agentName: string; onClose: () => void }) {
  const [data, setData] = useState<Preview | null>(null)
  const [error, setError] = useState('')
  const [showTools, setShowTools] = useState(false)
  const [showEditable, setShowEditable] = useState(false)

  useEffect(() => {
    let alive = true
    window.bridge
      .instructionsPreview(agentId)
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(errText(e)))
    return () => {
      alive = false
    }
  }, [agentId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" onMouseDown={onClose} data-brief-preview>
      <div
        role="dialog"
        aria-label={`${agentName} 连上时收到的开场说明`}
        className="flex max-h-full w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-line bg-panel shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line-soft px-4 py-3">
          <FileText size={15} className="text-muted" />
          <h2 className="min-w-0 truncate text-sm font-semibold">{agentName} 连上时收到什么</h2>
          <span className="flex-1" />
          {data && <CopyButton text={data.instructions} label="复制全文" />}
          <IconButton title="关闭（Esc）" onClick={onClose}>
            <X size={14} />
          </IconButton>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-3 text-[13px]">
          {!data && !error && (
            <div className="flex items-center gap-2 text-xs text-muted">
              <Loader2 size={13} className="animate-spin" /> 正在生成…
            </div>
          )}
          {error && <div className="text-xs text-bad">没拿到：{error}</div>}
          {data && (
            <>
              <div className="text-xs leading-relaxed text-muted" data-brief-stats>
                开场说明 {data.instructions.length} 字 · 工具 {data.tools.length} 个。这是<strong className="text-fg">现在</strong>连上会收到的版本；已经连着的 AI 拿到的是它连上那一刻的版本。预览不占用「先报到一次」的提示，也不改任何状态。
              </div>

              <pre className="selectable max-h-[50vh] overflow-auto rounded-md border border-line bg-canvas px-3 py-2 font-mono text-xs leading-5 break-words whitespace-pre-wrap" data-brief-text>
                {data.instructions || '（空）'}
              </pre>

              <Section open={showTools} onToggle={() => setShowTools((v) => !v)} title={`工具（${data.tools.length} 个）`}>
                <div className="divide-y divide-line-soft rounded-md border border-line-soft bg-canvas" data-brief-tools>
                  {data.tools.map((t) => (
                    <div key={t.name} className="flex gap-3 px-2.5 py-1.5 text-xs">
                      <span className="w-32 shrink-0 font-mono break-all text-fg sm:w-40">{t.name}</span>
                      <span className="min-w-0 text-muted">{t.description}</span>
                    </div>
                  ))}
                </div>
              </Section>

              <Section open={showEditable} onToggle={() => setShowEditable((v) => !v)} title="哪些能在界面上改">
                <div className="space-y-1 text-xs">
                  {EDITABLE.map((e) => (
                    <div key={e.what} className="flex gap-3">
                      <span className="w-28 shrink-0 text-fg sm:w-56">{e.what}</span>
                      <span className="min-w-0 text-muted">{e.where}</span>
                    </div>
                  ))}
                </div>
              </Section>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function Section({ open, onToggle, title, children }: { open: boolean; onToggle: () => void; title: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <button type="button" className="flex cursor-pointer items-center gap-1 text-xs font-medium text-muted hover:text-fg" onClick={onToggle}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />} {title}
      </button>
      {open && children}
    </div>
  )
}
