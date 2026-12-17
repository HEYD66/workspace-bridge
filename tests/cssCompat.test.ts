import { describe, expect, it } from 'vitest'
import { legacyCss } from '../src/build/cssCompat'

describe('老内核浏览器用的样式（legacyCss）', () => {
  it('拆开 @layer，顺序不变；删掉 @layer 声明；层外的样式留在最后', () => {
    const css = '@layer theme, base;\n@layer theme { :root { --a: 1 } }\n@layer base { body { margin: 0 } }\n@layer utilities { .p-1 { padding: 4px } @media (min-width: 40rem) { .sm\\:p-2 { padding: 8px } } }\n.custom { color: red }'
    const out = legacyCss(css)
    expect(out).not.toContain('@layer')
    const order = ['--a: 1', 'margin: 0', 'padding: 4px', '@media (min-width: 40rem)', 'color: red'].map((s) => out.indexOf(s))
    expect(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1]))).toBe(true)
  })

  it('字符串和注释里的花括号、@layer 不算', () => {
    const css = '@layer base { .a::before { content: "@layer x { }"; } /* } @layer */ .b { color: blue } }'
    const out = legacyCss(css)
    expect(out).toContain('content: "@layer x { }"')
    expect(out).toContain('/* } @layer */')
    expect(out).toContain('.b { color: blue }')
    expect(out.trim().startsWith('.a::before')).toBe(true)
  })

  it('Tailwind 给没有 @property 的浏览器准备的变量初始值：拆掉那层只认 Safari / Firefox 的 @supports', () => {
    const css = '@layer properties { @supports ((-webkit-hyphens: none) and (not (margin-trim: inline))) or ((-moz-orient: inline) and (not (color: rgb(from red r g b)))) { *, ::before { --tw-translate-x: 0; } } }\n@supports (color: color-mix(in lab, red, red)) { .x { color: red } }'
    const out = legacyCss(css)
    expect(out).not.toContain('-webkit-hyphens')
    expect(out).toContain('--tw-translate-x: 0;')
    // 别的 @supports 照留
    expect(out).toContain('@supports (color: color-mix(in lab, red, red))')
  })

  it('translate / rotate / scale 单独属性 → transform；变量名不动', () => {
    const out = legacyCss('.t { --tw-translate-y: 1px; translate: var(--tw-translate-x) var(--tw-translate-y); } .r { rotate: 90deg } .n { rotate: none; } .v { --tw-hue-rotate: initial; }')
    expect(out).toContain('transform: translate(var(--tw-translate-x), var(--tw-translate-y));')
    expect(out).toContain('transform: rotate(90deg)')
    expect(out).toContain('rotate: none;')
    expect(out).toContain('--tw-hue-rotate: initial;')
    expect(out).toContain('--tw-translate-y: 1px;')
  })

  it(':has([data-phone-shell]) 换成类名；dvh → vh', () => {
    const out = legacyCss('body:has([data-phone-shell]) .m { height: 100dvh }')
    expect(out).toBe('body.wb-phone-shell .m { height: 100vh }')
  })
})
