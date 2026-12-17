// 给老内核浏览器用的样式（lead-dsh，12-04）。
// 来由：用户插上来的真手机（Redmi Note 9 Pro）自带浏览器内核是 Chrome 89，打开远端查看整页没有样式——
// Tailwind 4 生成的样式几乎全在 @layer 里，Chrome 99 以前不认 @layer，整块丢掉；页面只剩浏览器默认样式（实测主样式表只剩 146 条规则）。
// 这里在构建时给每个样式文件多生成一份 *.compat.css：把 @layer 拆开（顺序不变），再换掉老内核不认的几样写法。
// 页面上由 src/renderer/src/legacyCompat.ts 检测：浏览器不认 @layer 才换成这一份；电脑窗口（Electron 45）和新浏览器照旧用原文件。
//
// 换的东西（都按老内核能认的写法，效果尽量等同）：
// 1. @layer 名字 { … } → 里面的内容原样留在原位置；@layer a, b; 这种声明删掉。Tailwind 的各层本来就是按 theme → base → utilities 的顺序写的，
//    拆开后先后关系不变；层外的自定义样式本来写在最后，拆开后仍在最后，照样压得住工具类
// 2. Tailwind 给没有 @property 的浏览器准备的变量初始值，包在一个只认 Safari / Firefox 的 @supports 里（Chrome 老版本进不去）：拆掉这层 @supports，直接生效
// 3. translate / rotate / scale 这三个单独的变换属性（Chrome 104 才有）→ transform: translate(…) / rotate(…) / scale(…)
// 4. body:has([data-phone-shell])（:has 要 Chrome 105）→ body.wb-phone-shell，类名由 legacyCompat.ts 在手机外壳出现时加上
// 5. dvh / svh / lvh（Chrome 108）→ vh

/** 从 i 开始（s[i] === '{'）找到配对的 '}'，跳过字符串和注释；找不到返回 -1 */
function matchBrace(s: string, i: number): number {
  let depth = 0
  for (let k = i; k < s.length; k++) {
    const c = s[k]
    if (c === '"' || c === "'") {
      k = skipString(s, k)
      continue
    }
    if (c === '/' && s[k + 1] === '*') {
      const e = s.indexOf('*/', k + 2)
      if (e < 0) return -1
      k = e + 1
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return k
    }
  }
  return -1
}

function skipString(s: string, k: number): number {
  const q = s[k]
  for (let j = k + 1; j < s.length; j++) {
    if (s[j] === '\\') {
      j++
      continue
    }
    if (s[j] === q) return j
  }
  return s.length - 1
}

/**
 * 把 at-rule 的块拆开：pick 对 at 规则的前导部分（比如 "@layer base"、"@supports (…)"）返回 true 的，换成里面的内容；
 * 没有块、以分号结尾的同名声明（@layer a, b;）在 dropStatements 为 true 时删掉。任何深度都处理
 */
function unwrapAtRules(css: string, name: string, pick: (prelude: string) => boolean, dropStatements: boolean): string {
  let out = ''
  let i = 0
  const token = `@${name}`
  while (i < css.length) {
    const c = css[i]
    if (c === '"' || c === "'") {
      const e = skipString(css, i)
      out += css.slice(i, e + 1)
      i = e + 1
      continue
    }
    if (c === '/' && css[i + 1] === '*') {
      const e = css.indexOf('*/', i + 2)
      const end = e < 0 ? css.length : e + 2
      out += css.slice(i, end)
      i = end
      continue
    }
    if (c === '@' && css.startsWith(token, i) && !/[\w-]/.test(css[i + token.length] ?? '')) {
      // 前导到 { 或 ; 为止（前导里不会有字符串以外的 { ;）
      let j = i + token.length
      while (j < css.length && css[j] !== '{' && css[j] !== ';') {
        if (css[j] === '"' || css[j] === "'") j = skipString(css, j)
        j++
      }
      const prelude = css.slice(i, j).trim()
      if (css[j] === ';') {
        if (dropStatements && pick(prelude)) {
          i = j + 1
          continue
        }
        out += css.slice(i, j + 1)
        i = j + 1
        continue
      }
      const close = matchBrace(css, j)
      if (close < 0) {
        out += css.slice(i)
        break
      }
      const inner = css.slice(j + 1, close)
      if (pick(prelude)) out += unwrapAtRules(inner, name, pick, dropStatements)
      else out += css.slice(i, j + 1) + unwrapAtRules(inner, name, pick, dropStatements) + '}'
      i = close + 1
      continue
    }
    out += c
    i++
  }
  return out
}

/** 一个样式文件的老内核版本 */
export function legacyCss(css: string): string {
  let s = unwrapAtRules(css, 'layer', () => true, true)
  // Tailwind 给不支持 @property 的 Safari / Firefox 准备的变量初始值：老 Chrome 也不支持 @property，但进不了这个 @supports
  s = unwrapAtRules(s, 'supports', (p) => p.includes('-webkit-hyphens') && p.includes('margin-trim'), false)
  // 单独的变换属性 → transform（前面不能是 - 或字母，免得改到 --tw-hue-rotate 之类的变量名）
  s = s.replace(/(^|[^\w-])(translate|rotate|scale):\s*([^;{}]+?)\s*(;|(?=\}))/g, (_m, pre: string, prop: string, value: string, end: string) => {
    const v = value.trim()
    if (v === 'none' || v === 'initial' || v === 'unset' || v === 'inherit') return `${pre}${prop}: ${v}${end}`
    const parts = v.split(/\s+(?![^(]*\))/)
    return `${pre}transform: ${prop}(${parts.join(', ')})${end}`
  })
  s = s.replace(/body:has\(\[data-phone-shell\]\)/g, 'body.wb-phone-shell')
  s = s.replace(/(\d)(d|s|l)vh\b/g, '$1vh')
  return s
}
