/// <reference types="vite/client" />
// 文件图标的数据（material-icon-theme 的映射表 + 1000 多个 SVG，合起来 1 MB 多）。
// 只由 FileIcon.tsx 用 import() 按需加载，不进首屏的包（T-31 拆包）

// 用 glob 导入：JSON 有 450 KB，直接 import 会让 tsc 推导一个巨大的字面量类型
export const manifest: unknown = Object.values(
  import.meta.glob('../../../../node_modules/material-icon-theme/dist/material-icons.json', { eager: true, import: 'default' })
)[0]
// 图标都在 4 KB 以下，构建时内联成 data URL（CSP 的 img-src 允许 data:）
export const svgUrls = import.meta.glob('../../../../node_modules/material-icon-theme/icons/*.svg', {
  eager: true,
  query: '?url',
  import: 'default'
}) as Record<string, string>
