// 终端的 xterm 界面本身（建实例、配色、按键、右键粘贴）。xterm 有 400 KB 左右，首屏用不到，
// 所以这个文件只由 lib/terminals.ts 在真要显示终端时用 import() 按需加载（T-31 拆包）
import '@xterm/xterm/css/xterm.css'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'

/** 和 index.css 的深色主题一致（GitHub Dark 的 ANSI 配色） */
const THEME: ITheme = {
  background: '#171717',
  foreground: '#e6edf3',
  cursor: '#58a6ff',
  cursorAccent: '#171717',
  selectionBackground: '#264f78',
  black: '#484f58',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#b1bac4',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#ffffff'
}

const IS_WINDOWS = navigator.userAgent.includes('Windows')

/** 读不了剪贴板（窗口没焦点等）就算了 */
async function pasteInto(term: Terminal): Promise<void> {
  try {
    const text = await navigator.clipboard.readText()
    if (text) term.paste(text)
  } catch {
    // 忽略
  }
  term.focus()
}

/** 返回 false 表示 xterm 不处理这个按键（不发给 shell） */
function handleKey(term: Terminal, ev: KeyboardEvent): boolean {
  if (ev.type !== 'keydown') return true
  const ctrl = ev.ctrlKey || ev.metaKey
  if (!ctrl || ev.altKey) return true
  const k = ev.key.toLowerCase()
  // 有选中时 Ctrl+C 是复制；没选中时照常发给 shell 中断程序
  if (k === 'c' && (ev.shiftKey || term.hasSelection())) {
    if (term.hasSelection()) {
      ev.preventDefault()
      void window.bridge.copy(term.getSelection())
      term.clearSelection()
    }
    return false
  }
  // 不拦默认动作：浏览器原生的 paste 事件会交给 xterm，它会处理括号粘贴模式
  if (k === 'v') return false
  // 应用自己的快捷键不发给 shell（和 VS Code 一样）
  if (ev.key === '`' || (!ev.shiftKey && (k === 'p' || k === 'b' || k === 'j')) || (ev.shiftKey && (k === 'f' || k === 'e'))) return false
  return true
}

/** 建一个终端 id 对应的 xterm 实例和它的外壳元素（先不挂到页面上，也不 open） */
export function createXterm(id: string): { term: Terminal; fit: FitAddon; el: HTMLDivElement } {
  const el = document.createElement('div')
  el.dataset.terminalView = id
  el.style.cssText = 'position:absolute;inset:0;padding:4px 0 0 8px'
  const term = new Terminal({
    fontFamily: "'Cascadia Code', 'Cascadia Mono', Consolas, 'Microsoft YaHei UI', monospace",
    fontSize: 13,
    cursorBlink: true,
    scrollback: 5000,
    theme: THEME,
    ...(IS_WINDOWS ? { windowsPty: { backend: 'conpty' as const } } : {})
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  // Ctrl+点击才打开，免得点终端获取焦点时误开浏览器；window.open 会被主进程转给系统浏览器
  term.loadAddon(
    new WebLinksAddon((e, uri) => {
      if ((e.ctrlKey || e.metaKey) && /^https?:\/\//i.test(uri)) window.open(uri, '_blank')
    })
  )
  term.onData((d) => window.bridge.terminalWrite(id, d))
  term.onBinary((d) => window.bridge.terminalWrite(id, d))
  term.attachCustomKeyEventHandler((ev) => handleKey(term, ev))
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    void pasteInto(term)
  })
  return { term, fit, el }
}
