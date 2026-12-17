// 按需加载的 Monaco 编辑器（T-31 拆包）。Monaco 有好几 MB，首屏不带，第一次打开文件时才下载。
// 用法和 CodeEditor.tsx 里的一样（props、ref 都一样）；加载完之前 ref.current 是 null，
// 调用方本来就按「模型还没建出来」处理（value() 给 undefined 时不存盘）
import type { Ref } from 'react'
import type { CodeEditorHandle, CodeEditorProps } from './CodeEditor'
import { lazyPart } from './LazyPart'

export type { CodeEditorHandle } from './CodeEditor'

export const CodeEditor = lazyPart<CodeEditorProps & { ref?: Ref<CodeEditorHandle | null> }>('编辑器', () => import('./CodeEditor').then((m) => m.CodeEditor))
