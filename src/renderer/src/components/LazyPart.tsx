// 按需加载的重模块（T-31 拆包）：Monaco 编辑器、画布这些首屏用不到，第一次显示时才去下载。
// 加载中先给一行「正在加载…」占位（占满原来的格子，布局不跳）；
// 下载失败（手机网断了一下之类）不白屏，给一行原因和「重试」，点了重新下载
import { Component, lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react'

class LoadBoundary extends Component<{ label: string; onRetry: () => void; children: ReactNode }, { error?: string }> {
  state: { error?: string } = {}
  static getDerivedStateFromError(e: unknown): { error: string } {
    return { error: e instanceof Error ? e.message : String(e) }
  }
  render(): ReactNode {
    if (this.state.error === undefined) return this.props.children
    return (
      <div data-lazy-error className="flex h-full w-full flex-col items-center justify-center gap-1.5 p-3 text-center text-xs text-muted">
        <span>{this.props.label}加载失败：{this.state.error}</span>
        <button className="cursor-pointer text-accent hover:underline" onClick={() => this.props.onRetry()}>
          重试
        </button>
      </div>
    )
  }
}

/**
 * 把 load 给出的组件包成按需加载的组件。label 是占位和出错时说的名字（「编辑器」「画布」）。
 * ref 照常往里传（React 19 里 ref 就是普通 prop）
 */
export function lazyPart<P extends object>(label: string, load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const make = (): ComponentType<P> => lazy(() => load().then((c) => ({ default: c }))) as unknown as ComponentType<P>
  // 所有用到它的地方共用一份：加载失败重试时换一个新的 lazy（React 会记住失败的那个）
  let Inner = make()
  function LazyPart(props: P) {
    const [, setTry] = useState(0)
    const retry = (): void => {
      Inner = make()
      setTry((n) => n + 1)
    }
    return (
      <LoadBoundary key={tries(Inner)} label={label} onRetry={retry}>
        <Suspense fallback={<div data-lazy-loading className="flex h-full w-full items-center justify-center text-xs text-faint">正在加载{label}…</div>}>
          <Inner {...props} />
        </Suspense>
      </LoadBoundary>
    )
  }
  LazyPart.displayName = `Lazy(${label})`
  return LazyPart
}

// 每换一个 lazy 给它一个新号，LoadBoundary 换 key 后才会丢掉出错状态
const ids = new WeakMap<object, number>()
let nextId = 0
function tries(c: object): number {
  let id = ids.get(c)
  if (id === undefined) ids.set(c, (id = ++nextId))
  return id
}
