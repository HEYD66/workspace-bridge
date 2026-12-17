// Monaco 的 worker 里补老内核缺的内置方法（lead-dsh，12-04）。用在 electron.vite.config.ts 的 renderer.worker.plugins。
// 来由：手机自带浏览器（Chrome 89 内核）里 Monaco 的 worker 报 “Object.hasOwn is not a function”——
// worker 是单独的脚本环境，页面上 legacyCompat 补过的到不了这里。
// 做法：在 Monaco 各 worker 真正的入口模块最前面插一行 import 补丁（src/renderer/src/lib/jsCompat.ts）。
// 不另写包装入口：lib/monaco.ts 的 getWorker 和 Monaco 内置的兜底（new Worker(new URL(...))）都指向这些文件，
// 内容一样产物只出一份；另写入口会让每个 worker 多打一份没人用的（共约 16 MB）。
import path from 'node:path'
import type { Plugin } from 'vite'

/** monaco-editor 0.57 的 worker 入口：editor/editor.worker.js 和 languages/features/<语言>/<x>.worker.js（language/<语言>/<x>.worker.js 只是转一下 import 到后者） */
export const MONACO_WORKER_ENTRY = /\/monaco-editor\/esm\/vs\/(editor\/editor|languages\/features\/\w+\/\w+)\.worker\.js$/

export function isMonacoWorkerEntry(id: string): boolean {
  return MONACO_WORKER_ENTRY.test(id.replace(/\\/g, '/').split('?')[0])
}

export function monacoWorkerCompat(compatFile = path.resolve('src/renderer/src/lib/jsCompat.ts')): Plugin {
  const spec = JSON.stringify(compatFile.replace(/\\/g, '/'))
  return {
    name: 'wb-monaco-worker-compat',
    enforce: 'pre',
    transform(code, id) {
      if (!isMonacoWorkerEntry(id)) return null
      return { code: `import ${spec};\n${code}`, map: null }
    }
  }
}
