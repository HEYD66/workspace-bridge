import { afterEach, describe, expect, it } from 'vitest'
import { installJsPolyfills } from '../src/renderer/src/lib/jsCompat'
import { isMonacoWorkerEntry, monacoWorkerCompat } from '../src/build/monacoWorkerCompat'
import config from '../electron.vite.config'

// 老内核（手机自带浏览器 Chrome 89 内核）兜底：缺的内置方法只在缺的时候补；Monaco 的 worker 也要补；渲染层语法降到 chrome89
const saved = { hasOwn: Object.hasOwn, at: Array.prototype.at, findLast: Array.prototype.findLast }
afterEach(() => {
  Object.defineProperty(Object, 'hasOwn', { value: saved.hasOwn, writable: true, configurable: true, enumerable: false })
  Object.defineProperty(Array.prototype, 'at', { value: saved.at, writable: true, configurable: true, enumerable: false })
  Object.defineProperty(Array.prototype, 'findLast', { value: saved.findLast, writable: true, configurable: true, enumerable: false })
})

describe('jsCompat：缺的内置方法', () => {
  it('缺的时候补上，行为和原生一致，不可枚举', () => {
    delete (Object as { hasOwn?: unknown }).hasOwn
    delete (Array.prototype as { at?: unknown }).at
    delete (Array.prototype as { findLast?: unknown }).findLast
    installJsPolyfills()
    expect(Object.hasOwn({ a: 1 }, 'a')).toBe(true)
    expect(Object.hasOwn(Object.create({ a: 1 }), 'a')).toBe(false)
    expect([1, 2, 3].at(-1)).toBe(3)
    expect([1, 2, 3].at(5)).toBeUndefined()
    expect([1, 2, 3, 4].findLast((x) => x % 2 === 1)).toBe(3)
    expect(Object.keys(Object)).not.toContain('hasOwn')
    for (const k in []) expect(k).toBe('never')
  })

  it('原生有的不覆盖', () => {
    const mine = () => true
    Object.defineProperty(Object, 'hasOwn', { value: mine, writable: true, configurable: true })
    installJsPolyfills()
    expect(Object.hasOwn).toBe(mine)
  })
})

describe('Monaco worker 补丁插件', () => {
  it('只认 Monaco 各 worker 真正的入口（Windows 路径、带查询串也认）', () => {
    for (const id of [
      'D:/AProgram/MCP/node_modules/monaco-editor/esm/vs/editor/editor.worker.js',
      'D:\\AProgram\\MCP\\node_modules\\monaco-editor\\esm\\vs\\languages\\features\\json\\json.worker.js',
      '/x/node_modules/monaco-editor/esm/vs/languages/features/typescript/ts.worker.js?worker_file&type=module',
      '/x/node_modules/monaco-editor/esm/vs/languages/features/css/css.worker.js',
      '/x/node_modules/monaco-editor/esm/vs/languages/features/html/html.worker.js'
    ]) expect(isMonacoWorkerEntry(id), id).toBe(true)
    for (const id of [
      '/x/node_modules/monaco-editor/esm/vs/editor/editor.worker.start.js',
      '/x/node_modules/monaco-editor/esm/vs/languages/features/json/workerManager.js',
      '/x/node_modules/monaco-editor/esm/vs/editor/editor.api.js',
      '/x/src/renderer/src/lib/monaco.ts'
    ]) expect(isMonacoWorkerEntry(id), id).toBe(false)
  })

  it('在入口最前面插一行 import 补丁，别的文件不动', () => {
    const p = monacoWorkerCompat('D:\\repo\\src\\renderer\\src\\lib\\jsCompat.ts')
    const transform = p.transform as (code: string, id: string) => { code: string } | null
    const out = transform('self.onmessage = () => {}', '/x/node_modules/monaco-editor/esm/vs/editor/editor.worker.js')
    expect(out?.code.split('\n')[0]).toBe('import "D:/repo/src/renderer/src/lib/jsCompat.ts";')
    expect(out?.code).toContain('self.onmessage')
    expect(transform('x', '/x/src/a.ts')).toBeNull()
  })
})

describe('构建配置', () => {
  it('渲染层降到 chrome89（Monaco 的 class 静态块等），worker 带补丁插件', () => {
    const renderer = (config as { renderer: { build?: { target?: unknown }; worker?: { plugins?: () => { name: string }[] } } }).renderer
    expect(renderer.build?.target).toBe('chrome89')
    expect(renderer.worker?.plugins?.().map((x) => x.name)).toContain('wb-monaco-worker-compat')
  })
})
