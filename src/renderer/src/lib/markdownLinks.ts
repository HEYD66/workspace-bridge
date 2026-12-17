// T-39：把 Markdown 渲染成带本机文件标记（data-local-path / data-rel-path / title / 打不开提示）的 HTML（界面侧，主进程不加载 marked）
import { Marked } from 'marked'
import {
  escapeAttr,
  escapeHtml,
  isUnopenableScheme,
  normalizeLocalTarget,
  normalizeRelativeCandidate,
  stripTrailingPathPunctuation
} from '../../../shared/localFileLink'

const marked = new Marked({ gfm: true, breaks: true })

type TokenEntry =
  | { kind: 'pass'; raw: string }
  | { kind: 'local'; localPath: string; display: string; code: boolean }
  | { kind: 'rel'; relPath: string; display: string; code: boolean }
  | { kind: 'unopenable'; display: string }

/** 在文本里扫描 Markdown 图片 ![alt](url) 与链接 [label](target)（整块保护图片，防止 alt 里的盘符路径被拆出破损标签） */
function replaceMarkdownLinks(input: string, put: (entry: TokenEntry) => string): string {
  let out = ''
  let i = 0
  while (i < input.length) {
    const openBracket = input.indexOf('[', i)
    if (openBracket < 0) {
      out += input.slice(i)
      break
    }
    const isImage = openBracket > 0 && input[openBracket - 1] === '!'
    out += input.slice(i, isImage ? openBracket - 1 : openBracket)

    let depth = 1
    let j = openBracket + 1
    while (j < input.length && depth > 0 && input[j] !== '\n') {
      if (input[j] === '\\' && j + 1 < input.length) {
        j += 2
        continue
      }
      if (input[j] === '[') depth++
      else if (input[j] === ']') depth--
      j++
    }
    if (depth !== 0 || j >= input.length || input[j] !== '(') {
      out += isImage ? '![' : '['
      i = openBracket + 1
      continue
    }
    const label = input.slice(openBracket + 1, j - 1)

    let k = j + 1
    while (k < input.length && (input[k] === ' ' || input[k] === '\t')) k++
    let target = ''
    let afterClose = -1
    if (input[k] === '<') {
      const closeAngle = input.indexOf('>', k + 1)
      if (closeAngle > k && !input.slice(k + 1, closeAngle).includes('\n')) {
        let p = closeAngle + 1
        while (p < input.length && (input[p] === ' ' || input[p] === '\t')) p++
        if (input[p] === ')') {
          target = input.slice(k + 1, closeAngle).trim()
          afterClose = p + 1
        }
      }
    } else {
      let pDepth = 1
      let p = k
      while (p < input.length && pDepth > 0 && input[p] !== '\n') {
        if (input[p] === '(') pDepth++
        else if (input[p] === ')') pDepth--
        p++
      }
      if (pDepth === 0) {
        target = input.slice(k, p - 1).trim()
        afterClose = p
      }
    }

    if (afterClose < 0) {
      out += isImage ? '![' : '['
      i = openBracket + 1
      continue
    }

    // 图片语法 ![alt](target) 整段原样交给 marked（后续 DOMPurify 禁掉 img，也不会因为 alt 含盘符而多出 ">）
    if (isImage) {
      out += put({ kind: 'pass', raw: input.slice(openBracket - 1, afterClose) })
      i = afterClose
      continue
    }

    if (!label.trim() || !target) {
      out += '['
      i = openBracket + 1
      continue
    }

    const fullMatch = input.slice(openBracket, afterClose)
    // 1) UNC 路径：做成可点外观，桌面上点的时候由主进程统一拦截提示不支持 UNC，手机提示在电脑上
    if (/^(?:\\\\|\/\/)/.test(target) || /^file:\/\/(?![/]|localhost\/)/i.test(target)) {
      out += put({ kind: 'local', localPath: target, display: label, code: false })
      i = afterClose
      continue
    }
    // 2) 本机绝对路径或 file:///
    const local = normalizeLocalTarget(target)
    if (local.ok) {
      out += put({ kind: 'local', localPath: local.path, display: label, code: false })
      i = afterClose
      continue
    }
    // 3) 不认识/打不开的协议（如 sandbox:...、vscode:...）
    if (isUnopenableScheme(target)) {
      out += put({ kind: 'unopenable', display: label })
      i = afterClose
      continue
    }
    // 4) 常规外部链接（http/https/mailto/#）：保护起来避免后续裸路径扫描拆坏查询参数
    if (/^(?:https?:|mailto:|#)/i.test(target)) {
      out += put({ kind: 'pass', raw: fullMatch })
      i = afterClose
      continue
    }
    // 5) 项目相对路径候选（如 [源码](src/core/chat.ts)）
    const rel = normalizeRelativeCandidate(target)
    if (rel) {
      out += put({ kind: 'rel', relPath: rel, display: label, code: false })
      i = afterClose
      continue
    }

    out += put({ kind: 'pass', raw: fullMatch })
    i = afterClose
  }
  return out
}

const QUOTE_PAIRS: readonly [string, string][] = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』']
]

/** 扫描普通文本里的引号包裹路径、file:/// 链接与盘符路径（支持中文与带空格目录段） */
function replaceBareLocalPaths(input: string, put: (entry: TokenEntry) => string): string {
  let s = input
  for (const [openQ, closeQ] of QUOTE_PAIRS) {
    const escOpen = openQ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const escClose = closeQ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`${escOpen}((?:file:\\/\\/\\/|[A-Za-z]:[\\\\/])[^\\n${escClose}\x00]+?)${escClose}`, 'g')
    s = s.replace(re, (full, inner: string) => {
      const norm = normalizeLocalTarget(inner.trim())
      if (!norm.ok) return full
      return `${openQ}${put({ kind: 'local', localPath: norm.path, display: inner.trim(), code: false })}${closeQ}`
    })
  }

  s = s.replace(/file:\/\/\/[^\s<>"'`\x00，。、；：！？）》】」』]+/gi, (raw) => {
    const { path: clean, suffix } = stripTrailingPathPunctuation(raw)
    const norm = normalizeLocalTarget(clean)
    if (!norm.ok) return raw
    return `${put({ kind: 'local', localPath: norm.path, display: clean, code: false })}${suffix}`
  })

  const driveRe = /(^|[^A-Za-z0-9_/\-\x00])([A-Za-z]:[\\/][^\s<>"'`:|?*\x00，。、；：！？）》】」』]+(?: [^\s<>"'`:|?*\x00，。、；：！？）》】」』]*(?:[\\/][^\s<>"'`:|?*\x00，。、；：！？）》】」』]*|\.[A-Za-z0-9]{1,10}(?=$|[\s,.;:!?'"，。、；：！？）》】」』)\]])))*)/g
  s = s.replace(driveRe, (full, prefix: string, candidate: string) => {
    const { path: clean, suffix } = stripTrailingPathPunctuation(candidate)
    const norm = normalizeLocalTarget(clean)
    if (!norm.ok) return full
    return `${prefix}${put({ kind: 'local', localPath: norm.path, display: clean, code: false })}${suffix}`
  })

  return s
}

function renderTokenHtml(entry: TokenEntry): string {
  if (entry.kind === 'local') {
    const inner = entry.code ? `<code>${escapeHtml(entry.display)}</code>` : escapeHtml(entry.display)
    const attrPath = escapeAttr(entry.localPath)
    return `<a href="#local-file" data-local-path="${attrPath}" title="${attrPath}" class="wb-local-link">${inner}</a>`
  }
  if (entry.kind === 'rel') {
    const inner = entry.code ? `<code>${escapeHtml(entry.display)}</code>` : escapeHtml(entry.display)
    return `<span data-rel-path="${escapeAttr(entry.relPath)}" class="wb-rel-candidate">${inner}</span>`
  }
  if (entry.kind === 'unopenable') {
    return `<span class="wb-unopenable-link">${escapeHtml(entry.display)} <span class="wb-unopenable-hint">（这个链接在这里打不开）</span></span>`
  }
  return entry.raw
}

/**
 * 把 Markdown 渲染成带本机文件标记的 HTML（浏览器里由 markdown.ts 再走一次 DOMPurify；单测可直接检验输出结构）
 */
export function parseMarkdownWithLocalLinks(src: string): string {
  if (!src) return ''
  const tokens: TokenEntry[] = []
  const put = (entry: TokenEntry): string => {
    const idx = tokens.push(entry) - 1
    return `\x00WBTOK_${idx}_\x00`
  }

  let work = src

  // 1. 保护围栏代码块 ```...``` / ~~~...~~~ 不被当成本机链接改写
  work = work.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|$)/gm, (m) => put({ kind: 'pass', raw: m }))

  // 2. 处理 Markdown 图片 ![alt](...) 与链接 [标题](目标)
  work = replaceMarkdownLinks(work, put)

  // 3. 处理行内反引号 `...`
  work = work.replace(/(`+)([^`\n]+?)\1/g, (full, _ticks: string, body: string) => {
    if (body.includes('\x00WBTOK_')) return full
    const trimmed = body.trim()
    if (/^(?:\\\\|\/\/)/.test(trimmed)) {
      return put({ kind: 'local', localPath: trimmed, display: trimmed, code: true })
    }
    const local = normalizeLocalTarget(trimmed)
    if (local.ok) {
      return put({ kind: 'local', localPath: local.path, display: trimmed, code: true })
    }
    const rel = normalizeRelativeCandidate(trimmed)
    if (rel) {
      return put({ kind: 'rel', relPath: rel, display: trimmed, code: true })
    }
    return put({ kind: 'pass', raw: full })
  })

  // 4. 保护尖括号链接与裸 http(s) 链接，同时识别 <sandbox:...>
  work = work.replace(/<([a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]+)>/g, (full, inner: string) => {
    if (isUnopenableScheme(inner)) return put({ kind: 'unopenable', display: inner })
    const local = normalizeLocalTarget(inner)
    if (local.ok) return put({ kind: 'local', localPath: local.path, display: inner, code: false })
    return put({ kind: 'pass', raw: full })
  })
  work = work.replace(/https?:\/\/[^\s<\x00]+/gi, (m) => put({ kind: 'pass', raw: m }))

  // 5. 处理正文里的引号/裸本机绝对路径
  work = replaceBareLocalPaths(work, put)

  // 每次调用生成正文里绝对没出现过的随机字母数字串做占位符，杜绝正文碰巧含固定占位符被误替换
  let nonce = (Math.random().toString(36).slice(2, 10) + Date.now().toString(36)).replace(/[^a-z0-9]/gi, 'x')
  while (src.includes(nonce) || work.includes(nonce)) {
    nonce += Math.random().toString(36).slice(2, 6).replace(/[^a-z0-9]/gi, 'y')
  }

  const safePlaceholders = new Map<string, TokenEntry>()
  work = work.replace(/\x00WBTOK_(\d+)_\x00/g, (_, idxStr: string) => {
    const entry = tokens[Number(idxStr)]
    if (!entry || entry.kind === 'pass') return entry ? entry.raw : ''
    const key = `WBLOCAL${nonce}IDX${idxStr}END`
    safePlaceholders.set(key, entry)
    return key
  })

  let html: string
  try {
    html = marked.parse(work, { async: false })
  } catch {
    html = `<pre><code>${escapeHtml(src)}</code></pre>`
  }

  if (safePlaceholders.size > 0) {
    const restoreRe = new RegExp(`WBLOCAL${nonce}IDX(\\d+)END`, 'g')
    html = html.replace(restoreRe, (key) => {
      const entry = safePlaceholders.get(key)
      return entry ? renderTokenHtml(entry) : key
    })
  }
  return html
}
