import { Check, Copy, Info } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { createPortal } from 'react-dom'
import { initials } from '../lib/format'
import { navigate, type Section } from '../lib/nav'
import { placeTip } from '../lib/tips'

export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(' ')
}

type Variant = 'primary' | 'default' | 'ghost' | 'danger'

export function Button({
  variant = 'default',
  size = 'md',
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md' }) {
  const styles: Record<Variant, string> = {
    primary: 'bg-[#238636] hover:bg-[#2ea043] text-white border border-[#2ea043]/60',
    default: 'bg-raised hover:bg-hover text-fg border border-line',
    ghost: 'text-muted hover:text-fg hover:bg-hover',
    danger: 'text-bad border border-line hover:bg-bad/15 hover:border-bad/50'
  }
  return (
    <button
      className={cx(
        'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md font-medium transition-colors disabled:pointer-events-none disabled:opacity-40',
        size === 'sm' ? 'h-6 px-2 text-xs' : 'h-8 px-3 text-[13px]',
        styles[variant],
        className
      )}
      {...props}
    />
  )
}

export function IconButton({ title, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { title: string }) {
  return (
    <button
      title={title}
      aria-label={title}
      className={cx('inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-fg', className)}
      {...props}
    />
  )
}

export function Avatar({ name, color, size = 20, active, title }: { name: string; color: string; size?: number; active?: boolean; title?: string }) {
  return (
    <span
      className="relative inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-[#0d1117]"
      style={{ width: size, height: size, background: color, fontSize: Math.round(size * 0.45) }}
      title={title ?? name}
    >
      {initials(name)}
      {active && <span className="pulse-dot absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full border border-canvas bg-ok" />}
    </span>
  )
}

/**
 * 胶囊开关：role=switch，开 = 绿色、圆点在右。放在 <label> 里时点文字也能切换。
 * disabled = 现在不能改（变淡）；locked = 这一项必须保持现状（点不动，但颜色不变，免得「开着」看起来像半开）。
 */
export function Switch({
  checked,
  onChange,
  className,
  disabled,
  locked,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'role' | 'type'> & { checked: boolean; onChange: (next: boolean) => void; locked?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled || locked}
      data-locked={locked ? '' : undefined}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed',
        disabled && 'opacity-50',
        checked ? 'border-[#2ea043]/60 bg-[#238636]' : 'border-line bg-hover',
        className
      )}
      {...props}
    >
      <span className={cx('pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full transition-all', checked ? 'left-[18px] bg-white' : 'left-0.5 bg-muted')} />
    </button>
  )
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('rounded-lg border border-line bg-panel', className)}>{children}</div>
}

export function Badge({ children, color, className }: { children: ReactNode; color?: string; className?: string }) {
  return (
    <span
      className={cx('inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-px text-[11px] font-medium', !color && 'bg-hover text-muted', className)}
      style={color ? { background: color + '26', color } : undefined}
    >
      {children}
    </span>
  )
}

export function Input({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cx(
        'h-8 w-full rounded-md border border-line bg-canvas px-2.5 text-[13px] text-fg outline-none placeholder:text-faint focus:border-accent',
        className
      )}
      {...props}
    />
  )
}

export function TextArea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cx(
        'w-full resize-y rounded-md border border-line bg-canvas px-2.5 py-2 text-[13px] leading-relaxed text-fg outline-none placeholder:text-faint focus:border-accent',
        className
      )}
      {...props}
    />
  )
}

/**
 * 分段选择器。scroll：放在可能很窄的地方（侧栏能拖到 170 宽、手机）时用：每一项的字不折行，放不下时整条在自己的框里横着滑
 * （鼠标滚轮也能滑），不会把一项挤成上下两截
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  scroll = false,
  ...rest
}: {
  value: T
  options: { value: T; label: string; title?: string }[]
  onChange: (v: T) => void
  scroll?: boolean
  [data: `data-${string}`]: string | boolean | undefined
}) {
  const bar = (
    <div className={cx('inline-flex rounded-md border border-line bg-canvas p-0.5', scroll && 'align-top')} {...(scroll ? {} : rest)}>
      {options.map((o) => (
        <button
          key={o.value}
          title={o.title}
          onClick={(e) => {
            onChange(o.value)
            if (scroll) e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          }}
          className={cx('h-6 cursor-pointer rounded text-xs transition-colors', scroll ? 'shrink-0 px-2 whitespace-nowrap' : 'px-2.5', value === o.value ? 'bg-hover text-fg' : 'text-muted hover:text-fg')}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
  if (!scroll) return bar
  return (
    <div
      data-hscroll
      className="hscroll-thin max-w-full overflow-x-auto overflow-y-hidden"
      onWheel={(e) => {
        // 竖着滚的滚轮拿来横着滑；本来就放得下时不动
        const el = e.currentTarget
        if (el.scrollWidth > el.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY
      }}
      {...rest}
    >
      {bar}
    </div>
  )
}

export function CopyButton({ text, label = '复制', size = 'sm', title, primary }: {
  text: string | (() => Promise<string>)
  label?: string
  size?: 'sm' | 'md'
  title?: string
  primary?: boolean
}) {
  const [result, setResult] = useState<'copying' | 'done' | 'failed'>()
  useEffect(() => {
    if (!result || result === 'copying') return
    const timer = setTimeout(() => setResult(undefined), result === 'done' ? 1800 : 3500)
    return () => clearTimeout(timer)
  }, [result])
  const feedback = result === 'done' ? '已复制' : result === 'failed' ? '复制失败，重试' : result === 'copying' ? '复制中…' : ''
  return (
    <Button
      type="button"
      size={size}
      variant={primary ? 'primary' : 'default'}
      title={feedback || title || label || '复制'}
      aria-label={feedback || label || title || '复制'}
      aria-live="polite"
      aria-busy={result === 'copying'}
      className={result === 'failed' ? 'text-bad' : undefined}
      onClick={async () => {
        if (result === 'copying') return
        setResult('copying')
        try {
          await window.bridge.copy(typeof text === 'string' ? text : await text())
          setResult('done')
        } catch {
          // 接入说明可能带凭据，失败时不要回显系统剪贴板异常的原文。
          setResult('failed')
        }
      }}
    >
      {result === 'done' ? <Check size={13} className={primary ? undefined : 'text-ok'} /> : <Copy size={13} />}
      {label && (feedback || label)}
    </Button>
  )
}

/** 危险操作：第一次点击变成"确认？"，3 秒内再点才执行 */
export function ConfirmButton({ children, confirmText, onConfirm, size = 'sm' }: { children: ReactNode; confirmText: string; onConfirm: () => void; size?: 'sm' | 'md' }) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(false), 3000)
    return () => clearTimeout(t)
  }, [armed])
  return (
    <Button size={size} variant="danger" className={cx(armed && 'bg-bad/20 border-bad/60')} onClick={() => (armed ? (setArmed(false), onConfirm()) : setArmed(true))}>
      {armed ? confirmText : children}
    </Button>
  )
}

export function EmptyState({ icon, title, hint, action }: { icon?: ReactNode; title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2.5 px-6 py-14 text-center">
      {icon && <div className="text-faint">{icon}</div>}
      <div className="text-[13px] text-fg">{title}</div>
      {hint && <div className="max-w-sm text-xs leading-relaxed text-muted">{hint}</div>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  )
}

/** 侧栏标题：大写小字 + 右侧操作按钮 */
/** 侧栏的标题行。info：讲这一页是什么、怎么用的话，收在标题旁边的 ⓘ 里 */
export function PanelHeader({ title, info, children }: { title: string; info?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-center justify-between px-3 text-[11px] font-semibold tracking-wider text-muted uppercase">
      <span className="flex items-center gap-1">
        {title}
        {info && <InfoTip label={`说明：${title}`}>{info}</InfoTip>}
      </span>
      <div className="flex items-center gap-0.5 normal-case">{children}</div>
    </div>
  )
}

/**
 * 表单里的一项。info：讲「这是什么、怎么填」的话，收在标题旁边的 ⓘ 里；
 * hint：一直要看得到的短话（现在的状态、填错会怎样），留在输入框下面
 */
export function Field({ label, hint, info, children }: { label: string; hint?: ReactNode; info?: ReactNode; children: ReactNode }) {
  return (
    // 不用 <label>：它会把点击转给里面第一个按钮，点标题文字就会误触
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-muted">
        {label}
        {info && <InfoTip className="ml-1">{info}</InfoTip>}
      </div>
      {children}
      {hint && <div className="text-[11px] leading-relaxed text-faint">{hint}</div>}
    </div>
  )
}

/** 说明里提到别的页面（「到团队页给它打开」）：做成能点的，点一下就过去。只带路，不改任何东西 */
export function PageLink({ to, id, children }: { to: Section; id?: string; children: ReactNode }) {
  return (
    <button type="button" data-page-link={to} onClick={() => navigate(id === undefined ? { section: to } : { section: to, id })} className="cursor-pointer text-accent hover:underline">
      {children}
    </button>
  )
}

// ========== 小说明键 ==========
// 标题或选项名旁边的 ⓘ。讲「这是什么、怎么用、有什么限制」的话平时收着，
// 鼠标移上去（或键盘聚焦）才显示；点一下固定住，再点一下、点别处或按 Esc 收起。手机上没有悬停，点一下展开。
// 浮层里有能点的东西（比如带路的「团队页」）时，键盘也要够得着：在图标上按 Tab 先进浮层，走完再接着走页面上的下一个；
// 焦点在浮层里的时候浮层不收。
// 浮层挂在 body 上、按窗口算位置（lib/tips 的 placeTip）：先放上面，上面放不下放下面，左右不出窗口，不会被卡片裁掉。
// 现在的状态、报错、关键风险不放进来，那些留在界面上。

/** 鼠标离开图标后等这么久再收：够把鼠标移进浮层（里面可能有能点、能复制的东西） */
const CLOSE_DELAY_MS = 160

export function InfoTip({ children, label = '说明', className, size = 13 }: { children: ReactNode; label?: string; className?: string; size?: number }) {
  /** 鼠标在图标或浮层上 */
  const [hover, setHover] = useState(false)
  /** 键盘走到了图标上，或者走进了浮层里 */
  const [focus, setFocus] = useState(false)
  /** 点过：固定住，鼠标移开也不收 */
  const [pinned, setPinned] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const btn = useRef<HTMLSpanElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const id = useId()
  const open = hover || focus || pinned

  const cancelClose = (): void => {
    if (timer.current === undefined) return
    window.clearTimeout(timer.current)
    timer.current = undefined
  }
  const closeSoon = (): void => {
    cancelClose()
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      setHover(false)
    }, CLOSE_DELAY_MS)
  }
  useEffect(() => cancelClose, [])

  // 先不可见地画出来量大小，再放到位置上；开着的时候窗口变了、页面滚了、里面的字变了，重新放
  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const place = (): void => {
      const a = btn.current?.getBoundingClientRect()
      const b = box.current?.getBoundingClientRect()
      if (!a || !b) return
      // 先放上面：它讲的那个控件一般就在标题下面，放下面会正好盖住
      const p = placeTip({ left: a.left, top: a.top, width: a.width, height: a.height }, { width: b.width, height: b.height }, { width: window.innerWidth, height: window.innerHeight }, 6, 6, 'above')
      setPos((cur) => (cur && cur.left === p.left && cur.top === p.top ? cur : { left: p.left, top: p.top }))
    }
    place()
    const ro = typeof ResizeObserver === 'undefined' || !box.current ? undefined : new ResizeObserver(place)
    if (ro && box.current) ro.observe(box.current)
    window.addEventListener('resize', place)
    document.addEventListener('scroll', place, true)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', place, true)
    }
  }, [open])

  // 开着的时候：点别处收起；按 Esc 收起。鼠标悬停着打开的也收：浮层可能正盖着下面一行，不该非得把鼠标移开。
  // 收了以后鼠标还停在图标上不会马上再弹出来：悬停只在鼠标「进来」那一下才算，要移开再回来。
  // 这个键不拦下来，外面有弹窗的话它照样收到 Esc。
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent): void => {
      const t = e.target instanceof Node ? e.target : null
      if (t && (btn.current?.contains(t) || box.current?.contains(t))) return
      cancelClose()
      setPinned(false)
      setHover(false)
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      // 焦点在浮层里：先还给图标，不然浮层一收焦点就丢了
      if (box.current?.contains(document.activeElement)) btn.current?.focus()
      cancelClose()
      setPinned(false)
      setHover(false)
      setFocus(false)
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('keydown', key, true)
    }
  }, [open])

  /** 在图标上或者在浮层里 */
  const within = (n: EventTarget | null): boolean => n instanceof Node && (btn.current?.contains(n) === true || box.current?.contains(n) === true)
  /** 浮层里键盘能走到的东西 */
  const stops = (): HTMLElement[] => [...(box.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [])]

  const toggle = (e: { preventDefault(): void; stopPropagation(): void }): void => {
    // 放在 <label> 里时，点它不能顺带把旁边的开关也切了
    e.preventDefault()
    e.stopPropagation()
    setPinned((v) => !v)
  }

  return (
    <>
      {/* 用 span 不用 button：<label> 会把点文字的动作转给里面第一个按钮，放个 button 在开关前面，点标题就变成点它了 */}
      <span
        ref={btn}
        role="button"
        tabIndex={0}
        data-info-tip={open ? 'open' : ''}
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'mouse') return
          cancelClose()
          setHover(true)
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') closeSoon()
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches(':focus-visible')) setFocus(true)
        }}
        onBlur={(e) => {
          if (!within(e.relatedTarget)) setFocus(false)
        }}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') toggle(e)
          // Tab：浮层里有能点的，先进去（浮层挂在 body 末尾，不接这一下就永远走不到）
          if (e.key === 'Tab' && !e.shiftKey && open) {
            const first = stops()[0]
            if (first) {
              e.preventDefault()
              first.focus()
            }
          }
        }}
        className={cx(
          'inline-flex h-4 w-4 shrink-0 cursor-help items-center justify-center rounded-full align-[-3px] hover:text-fg focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent',
          open ? 'text-fg' : 'text-faint',
          className
        )}
      >
        <Info size={size} strokeWidth={1.8} />
      </span>
      {open &&
        createPortal(
          <div
            ref={box}
            id={id}
            role="tooltip"
            data-info-tip-panel
            onPointerEnter={(e) => {
              if (e.pointerType === 'mouse') cancelClose()
            }}
            onPointerLeave={(e) => {
              if (e.pointerType === 'mouse') closeSoon()
            }}
            onFocus={() => setFocus(true)}
            onBlur={(e) => {
              if (!within(e.relatedTarget)) setFocus(false)
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Tab') return
              const all = stops()
              const at = all.indexOf(e.target as HTMLElement)
              if (e.shiftKey && at === 0) {
                // 往回走：回到图标上
                e.preventDefault()
                btn.current?.focus()
              } else if (!e.shiftKey && at === all.length - 1) {
                // 走完了：把焦点放回图标但不拦这一下 Tab，浏览器就从图标接着走到页面上的下一个
                btn.current?.focus()
              }
            }}
            className="selectable fixed z-[210] w-max max-w-[min(340px,calc(100vw-16px))] space-y-1.5 rounded-lg border border-line bg-raised px-3 py-2 text-left text-xs leading-relaxed font-normal break-words whitespace-normal text-fg shadow-xl"
            style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}
          >
            {children}
          </div>,
          document.body
        )}
    </>
  )
}
