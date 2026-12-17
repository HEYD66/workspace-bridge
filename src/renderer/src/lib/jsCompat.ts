// 老内核（比如手机自带浏览器 Chrome 89）缺的几个内置方法，只在缺的时候补（lead-dsh，12-04）。
// 不碰 DOM：界面页面（经 legacyCompat.ts）和 Monaco 的 worker（经 lib/monacoWorkers/*）都先跑它——
// worker 是单独的脚本环境，页面上补过的到不了 worker 里。
// 语法层面的新写法（class 静态块等）不在这里：构建时降到 chrome89（electron.vite.config.ts 的 renderer.build.target）。

function define(target: object, name: string, value: unknown): void {
  if (!(name in target)) Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false })
}

function at(this: ArrayLike<unknown>, i: number): unknown {
  const n = Math.trunc(i) || 0
  const k = n < 0 ? this.length + n : n
  return k < 0 || k >= this.length ? undefined : this[k]
}

function clone(v: unknown, seen = new Map<unknown, unknown>()): unknown {
  if (v === null || typeof v !== 'object') return v
  if (seen.has(v)) return seen.get(v)
  if (v instanceof Date) return new Date(v.getTime())
  if (v instanceof RegExp) return new RegExp(v.source, v.flags)
  if (v instanceof Map) {
    const m = new Map()
    seen.set(v, m)
    v.forEach((val, key) => m.set(clone(key, seen), clone(val, seen)))
    return m
  }
  if (v instanceof Set) {
    const s = new Set()
    seen.set(v, s)
    v.forEach((val) => s.add(clone(val, seen)))
    return s
  }
  if (Array.isArray(v)) {
    const a: unknown[] = []
    seen.set(v, a)
    v.forEach((x, i) => (a[i] = clone(x, seen)))
    return a
  }
  const o: Record<string, unknown> = {}
  seen.set(v, o)
  for (const k of Object.keys(v as object)) o[k] = clone((v as Record<string, unknown>)[k], seen)
  return o
}

export function installJsPolyfills(): void {
  define(Array.prototype, 'at', at)
  define(String.prototype, 'at', at)
  define(Array.prototype, 'findLast', function (this: unknown[], fn: (v: unknown, i: number, a: unknown[]) => unknown, thisArg?: unknown) {
    for (let i = this.length - 1; i >= 0; i--) if (fn.call(thisArg, this[i], i, this)) return this[i]
    return undefined
  })
  define(Array.prototype, 'findLastIndex', function (this: unknown[], fn: (v: unknown, i: number, a: unknown[]) => unknown, thisArg?: unknown) {
    for (let i = this.length - 1; i >= 0; i--) if (fn.call(thisArg, this[i], i, this)) return i
    return -1
  })
  define(Object, 'hasOwn', (o: object, k: PropertyKey) => Object.prototype.hasOwnProperty.call(o, k))
  if (typeof (globalThis as { structuredClone?: unknown }).structuredClone !== 'function') {
    ;(globalThis as { structuredClone?: unknown }).structuredClone = (v: unknown) => clone(v)
  }
}

/** 正则的 `d` 标志（Chrome 90 起）。补不了：Monaco 小地图的「MARK:」分节标题要用，老内核上由 CodeEditor 关掉这一项 */
export const regexpIndicesSupported: boolean = (() => {
  try {
    new RegExp('', 'd')
    return true
  } catch {
    return false
  }
})()

installJsPolyfills()
