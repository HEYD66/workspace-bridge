import { stripVTControlCharacters } from 'node:util'
import { ToolError, type FileTools } from './fileTools'

type Stage = 'test' | 'build'
export type Verification = Stage | 'all'

export interface VerifyIssue {
  file?: string
  line?: number
  column?: number
  code?: string
  message: string
}

/** 仅解析日志文本，不访问日志里的路径。限制输入、单行、字段和条数，忽略重复诊断与依赖栈。 */
export function extractVerifyIssues(output: string): VerifyIssue[] {
  const issues: VerifyIssue[] = []
  let lintFile: string | undefined
  let pending: VerifyIssue | undefined
  let fallback: VerifyIssue | undefined
  const add = (issue: VerifyIssue) => {
    if (issue.file && /(?:^|[/\\])node_modules[/\\]/.test(issue.file)) return
    const message = issue.message.replace(/\s+/g, ' ').trim().slice(0, 160)
    const file = issue.file?.slice(-220)
    pending = undefined
    if (issues.some(i => i.file === file && i.line === issue.line && i.column === issue.column && i.code === issue.code && i.message === message)) return
    issues.push({ ...issue, ...(file ? { file } : {}), message })
  }
  const lines = stripVTControlCharacters(output.slice(0, 128 * 1024)).split(/\r\n?|\n/)
  for (const raw of lines) {
    if (issues.length === 6) break
    // Windows ConPTY 有时会把 npm 的 Node 脚本回显和首个诊断粘在同一行。
    const text = raw.slice(0, 1024).trim().replace(/^>\s+node(?:\.exe)?\s+\S+?\.[cm]?js(?=\S)/i, '')
    if (!text) continue

    // tsc 默认格式；带颜色的 tsc、Vite、Go、pytest 和测试栈使用下方的冒号格式。
    const ts = /^(.+?)\((\d{1,9}),(\d{1,9})\):\s*error (TS\d{1,8}):\s*(.*)$/i.exec(text)
    if (ts) {
      add({ file: ts[1], line: +ts[2], column: +ts[3], code: ts[4], message: ts[5] })
      continue
    }
    // ESLint stylish：文件标题后可以连续跟多条诊断。不要把 warning 算作失败。
    const lint = /^(\d{1,9}):(\d{1,9})\s+error\s+(.+?)(?:\s{2,}([@\w./-]+))?$/i.exec(text)
    if (lint && lintFile) {
      add({ file: lintFile, line: +lint[1], column: +lint[2], message: lint[3], ...(lint[4] ? { code: lint[4].slice(0, 64) } : {}) })
      continue
    }
    if (/^(?!FAIL\b|PASS\b|❯|at )(?:[a-z]:)?[^:]+\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(text)) {
      lintFile = text
      continue
    }
    // Rust 的诊断在 --> 位置上一行；Vitest/Jest 的断言通常在栈之前。
    const error = /^(?:E\s+)?(error(?:\[([A-Z]\d{1,8})\])?|[\w.]+Error|panic|fatal)(?::|\s+-)\s*(.+)$/i.exec(text)
    if (error) {
      pending = { message: error[2] ? error[3] : text, ...(error[2] ? { code: error[2] } : {}) }
      fallback ??= pending
      continue
    }
    const failed = /^(?:FAIL(?:ED)?|❯)\s+(.+?\.[\w]+)(?:::|\s+|$)(.*)$/.exec(text)
    if (failed) {
      pending = { file: failed[1], message: failed[2] || 'FAIL' }
      fallback ??= pending
      continue
    }
    if (pending && /^(?:expect\(|● )/.test(text)) {
      pending.message = text
      continue
    }
    const source = text.replace(/^(?:-->\s*|❯\s*|file:\s*|at\s+(?:[^()]*\()?)/, '').replace(/\)$/, '')
    const loc = /^(.+?\.\w+):(\d{1,9})(?::(\d{1,9}))?(?:\s*[:-]\s*|\s+|$)(.*)$/.exec(source)
    if (!loc || /^(?:warning|note)\b/i.test(loc[4])) continue
    // 没有错误上下文时，普通栈帧不是独立问题。
    if (!pending && (!loc[4] || /^(?:at\s|❯\s|-->)/.test(text))) continue
    const message = loc[4] || pending?.message || 'error'
    const code = /^error (TS\d{1,8}):/i.exec(message)?.[1] ?? pending?.code
    add({ file: loc[1], line: +loc[2], ...(loc[3] ? { column: +loc[3] } : {}), ...(code ? { code } : {}), message })
  }
  if (!issues.length && fallback) add(fallback)
  return issues
}

/** 仅决定读输出时是否默认等退出；不是执行许可，也不改写实际命令。 */
export function isProjectCheck(command: string): boolean {
  const steps = command.trim().split('&&', 5)
  return steps.length <= 4 && steps.every((part) => {
    const step = part.trim().replace(/[ \t]+/g, ' ').replace(/^(npm|pnpm|npx|yarn)\.cmd /, '$1 ')
    return /^(?:npm (?:test(?: -- --run)?|run (?:build|check|typecheck|lint|test(?: -- --run)?))|(?:pnpm|yarn|bun) (?:run )?(?:build|check|typecheck|lint|test(?: -- --run)?))$/.test(step) ||
      /^(?:(?:npx |pnpm exec |yarn exec |bunx )?vitest run|(?:python3? -m )?pytest(?: -q)?|python3? -m build|go (?:test|build) \.\/\.\.\.|cargo (?:test|build|check)(?: --workspace)?|dotnet (?:test|build))$/.test(step)
  })
}

const locks = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb']
}

async function nodeManager(value: unknown, exists: (file: string) => Promise<boolean>) {
  if (value !== undefined) {
    const match = typeof value === 'string' && /^(npm|pnpm|yarn|bun)(?:@[\w.+-]+)?$/.exec(value)
    if (!match) throw new ToolError('INVALID_ARGS', 'packageManager 未指定受支持的包管理器，请用 command 指定命令')
    return match[1]
  }
  const found = new Set<string>()
  for (const [manager, names] of Object.entries(locks)) {
    for (const name of names) if (await exists(name)) found.add(manager)
  }
  if (found.size > 1) throw new ToolError('INVALID_ARGS', '项目根存在多种包管理器锁文件，请用 command 指定命令')
  return [...found][0] ?? 'npm'
}

/** 只使用固定命令。项目脚本本身仍按 run_command 的执行权限运行。 */
export async function projectCheck(files: Pick<FileTools, 'fileInfo' | 'readFile'>, verify: Verification) {
  const exists = async (file: string) => {
    const info = await files.fileInfo(file)
    return info.exists === true && info.type === 'file'
  }
  const read = async (file: string) => {
    const text = await files.readFile(file, 1, 100000, { raw: true })
    if (text.hasMore) throw new ToolError('TOO_LARGE', `${file} 太大，请自行指定命令`)
    return text.content
  }
  const plans: Partial<Record<Stage, string>>[] = []
  if (await exists('package.json')) {
    const pkg = await read('package.json')
    let manifest
    try {
      manifest = JSON.parse(pkg)
    } catch {
      throw new ToolError('INVALID_ARGS', 'package.json 格式错误')
    }
    const manager = await nodeManager(manifest?.packageManager, exists)
    const scripts = manifest?.scripts
    const node: Partial<Record<Stage, string>> = {}
    for (const stage of ['test', 'build'] as const) {
      if (typeof scripts?.[stage] === 'string' && scripts[stage].trim()) node[stage] = manager + ' run ' + stage
    }
    plans.push(node)
  }
  if (await exists('go.mod')) plans.push({ test: 'go test ./...', build: 'go build ./...' })
  if (await exists('Cargo.toml')) plans.push({ test: 'cargo test', build: 'cargo build' })
  const py = await exists('pyproject.toml') ? await read('pyproject.toml') : ''
  const packaged = /^[ \t]*\[\s*(?:project|build-system|tool\.poetry)\s*\][ \t]*(?:#.*)?$/m.test(py)
  if (packaged || /^\s*\[tool\.pytest(?:\.ini_options)?\]\s*(?:#.*)?$/m.test(py) || await exists('pytest.ini')) {
    plans.push({ test: 'python -m pytest', ...(packaged ? { build: 'python -m build' } : {}) })
  }
  const stages: Stage[] = verify === 'all' ? ['test', 'build'] : [verify]
  if (plans.length !== 1 || !stages.every((s) => plans[0][s])) {
    throw new ToolError('INVALID_ARGS', '项目根未找到唯一完整的检查流程；多项目或子包请用 command 和 cwd 指定')
  }
  return stages.map((s) => plans[0][s]).join(' && ')
}
