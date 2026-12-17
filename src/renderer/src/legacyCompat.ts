// 老内核浏览器兜底（lead-dsh，12-04）：必须是 main.tsx 里第一个 import，在别的界面代码之前跑。
// 来由：真手机（Redmi Note 9 Pro 自带浏览器，Chrome 89 内核）打开远端查看整页没有样式——Tailwind 4 的样式都在 @layer 里，Chrome 99 以前整块不认。
// 1. 样式：不认 @layer 时，把页面上的样式文件都换成构建时生成的 *.compat.css（src/build/cssCompat.ts），之后按需加载的样式文件也一样换；
//    再在手机外壳出现时给 body 加 wb-phone-shell 类（compat 样式里用它代替 :has()）。
// 2. 脚本：补几个老内核没有、界面代码或依赖里会用到的方法（Array/String .at、findLast、Object.hasOwn、structuredClone），在 lib/jsCompat.ts，Monaco 的 worker 也用它。
// 电脑窗口（Electron 45）和新浏览器什么都不做。
import './lib/jsCompat'

function layersSupported(): boolean {
  try {
    const st = document.createElement('style')
    st.textContent = '@layer wbprobe{#wb-layer-probe{width:3px}}'
    const el = document.createElement('div')
    el.id = 'wb-layer-probe'
    el.style.position = 'absolute'
    el.style.visibility = 'hidden'
    document.head.appendChild(st)
    document.documentElement.appendChild(el)
    const ok = getComputedStyle(el).width === '3px'
    el.remove()
    st.remove()
    return ok
  } catch {
    return true
  }
}

const COMPAT = /\.compat\.css(\?|#|$)/

function toCompat(link: HTMLLinkElement): void {
  const href = link.getAttribute('href')
  if (!href || COMPAT.test(href) || !/\.css(\?|#|$)/.test(href) || !/assets\//.test(href)) return
  link.setAttribute('href', href.replace(/\.css(?=\?|#|$)/, '.compat.css'))
}

function installCssCompat(): void {
  document.documentElement.setAttribute('data-legacy-css', '1')
  for (const l of Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))) toCompat(l)
  let phoneQueued = false
  const syncPhone = (): void => {
    phoneQueued = false
    if (!document.body) return
    document.body.classList.toggle('wb-phone-shell', !!document.querySelector('[data-phone-shell]'))
  }
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of Array.from(r.addedNodes)) {
        if (n instanceof HTMLLinkElement && n.rel === 'stylesheet') toCompat(n)
      }
    }
    if (!phoneQueued) {
      phoneQueued = true
      setTimeout(syncPhone, 50)
    }
  }).observe(document.documentElement, { childList: true, subtree: true })
}

if (typeof document !== 'undefined' && !layersSupported()) installCssCompat()

export {}
