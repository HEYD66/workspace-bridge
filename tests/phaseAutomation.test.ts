import { expect, it, describe } from 'vitest'
import { extractVerifyIssues, isProjectCheck, projectCheck } from '../src/core/projectCheck'
import { buildContext } from '../src/core/llm/runner'
import type { ChatMessage } from '../src/core/types'
import type { FileTools } from '../src/core/fileTools'

function files(...names: string[]) {
  return {
    fileInfo: async (name: string) => ({ exists: names.includes(name), type: 'file' }),
    readFile: async (name: string) => ({ content: name === 'pyproject.toml' ? '[project]\nname = "test"' : '{"scripts":{"build":"custom-build","test":"custom-test"}}' })
  } as unknown as FileTools
}

describe('验证失败定位', () => {
  it.each([
    ['tsc', '\x1b[31mD:\\My Project\\app.ts(11,4): error TS2322: wrong type\x1b[0m', { file: 'D:\\My Project\\app.ts', line: 11, column: 4, code: 'TS2322', message: 'wrong type' }],
    ['tsc pretty', 'src/main.ts:3:1 - error TS2304: Cannot find name x', { file: 'src/main.ts', line: 3, column: 1, code: 'TS2304' }],
    ['npm ConPTY', '> node check.cjssrc/app.ts(3,7): error TS2304: Cannot find name x', { file: 'src/app.ts', line: 3, column: 7, code: 'TS2304' }],
    ['Vitest', ' FAIL  tests/sum.test.ts > adds\nAssertionError: expected 1 to be 2\nExpected: 2\nReceived: 1\n ❯ tests/sum.test.ts:45:11', { file: 'tests/sum.test.ts', line: 45, column: 11, message: 'AssertionError: expected 1 to be 2' }],
    ['Jest', 'FAIL test/foo.test.js\n ● sum\n expect(received).toBe(expected)\n at Object.fn (test/foo.test.js:20:16)\n at run (lib/a.js:2:3)', { file: 'test/foo.test.js', line: 20, column: 16, message: 'expect(received).toBe(expected)' }],
    ['ESLint', 'D:/work/app.vue\r\n  15:3  error  foo is unused  @typescript-eslint/no-unused-vars', { file: 'D:/work/app.vue', line: 15, column: 3, code: '@typescript-eslint/no-unused-vars', message: 'foo is unused' }],
    ['Vite', '[vite:esbuild] Transform failed with 1 error:\nD:/A Program/src/file.ts:8:9: ERROR: Expected ;', { file: 'D:/A Program/src/file.ts', line: 8, column: 9, message: 'ERROR: Expected ;' }],
    ['pytest', 'tests/test_base.py:42: AssertionError', { file: 'tests/test_base.py', line: 42, message: 'AssertionError' }],
    ['pytest summary', 'FAILED tests/test_base.py::test_x - AssertionError: foo', { file: 'tests/test_base.py', message: 'test_x - AssertionError: foo' }],
    ['go test', '--- FAIL: TestSum\n    foo_test.go:12: expected 1 got 2', { file: 'foo_test.go', line: 12, message: 'expected 1 got 2' }],
    ['go build', './main.go:23:5: wrong type', { file: './main.go', line: 23, column: 5, message: 'wrong type' }],
    ['cargo', 'error[E0308]: mismatched types\n --> src/main.rs:5:7\n', { file: 'src/main.rs', line: 5, column: 7, code: 'E0308', message: 'mismatched types' }]
  ] as const)('%s 提取文件、行列及关键信息', (_name, output, issue) => {
    const got = extractVerifyIssues(output)
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject(issue)
  })

  it('仅取前六处，去重、限长，忽略提示、无上下文的栈和空日志', () => {
    const messages = Array.from({ length: 10 }, (_, i) => `src/a.ts(${i + 1},1): error TS1000: ${'x'.repeat(4000)}`)
    const issues = extractVerifyIssues([messages[0], ...messages].join('\n'))
    expect(issues.map(i => i.line)).toEqual([1, 2, 3, 4, 5, 6])
    expect(issues.every(i => i.message.length <= 160)).toBe(true)
    expect(extractVerifyIssues('PASS tests/ok.ts\nfoo.ts:2:3: warning: info\n  at a (src/a.js:1:2)\nfoo.ts:1:2')).toEqual([])
    expect(extractVerifyIssues('')).toEqual([])
  })
})

describe('按项目类型执行检查', () => {
  it('只给常见的有限检查启用等待', () => {
    for (const cmd of ['npm test && npm run build', 'go test ./...', 'pytest -q', 'cargo check', 'npm  test', 'npm.cmd test', 'pnpm exec vitest run', 'pnpm.cmd run build', 'cargo test --workspace']) {
      expect(isProjectCheck(cmd)).toBe(true)
    }
    for (const cmd of ['npm run dev', 'npm test -- --watch', 'python -i', 'npm run build; npm run deploy', 'npm test && node server.js', 'npm test &&', 'npm test\nvitest run', 'pnpm exec vitest', 'npm build', Array(5).fill('npm test').join(' && ')]) {
      expect(isProjectCheck(cmd)).toBe(false)
    }
  })
  it.each([
    [['package.json'], 'npm run test && npm run build'],
    [['package.json','pnpm-lock.yaml'], 'pnpm run test && pnpm run build'],
    [['package.json','bun.lock','bun.lockb'], 'bun run test && bun run build'],
    [['package.json','yarn.lock'], 'yarn run test && yarn run build'],
    [['Cargo.toml'], 'cargo test && cargo build'],
    [['pyproject.toml'], 'python -m pytest && python -m build'],
    [['go.mod'], 'go test ./... && go build ./...']
  ] as [string[],string][])('识别 %j，失败停止', async (names, expected) => {
    expect(await projectCheck(files(...names), 'all')).toBe(expected)
    expect(await projectCheck(files(...names), 'test')).toBe(expected.split(' && ')[0])
    expect(await projectCheck(files(...names), 'build')).toBe(expected.split(' && ')[1])
    expect(isProjectCheck(expected)).toBe(true)
  })
  it('多种锁冲突需明确管理器；非字符串声明不强转', async () => {
    const project = files('package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock')
    await expect(projectCheck(project, 'test')).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    for (const packageManager of [null, 42, ['pnpm'], {}, '', 'pnpm@', 'custom@1']) {
      project.readFile = async () => ({ content: JSON.stringify({ packageManager, scripts: { test: 'custom' } }) }) as never
      await expect(projectCheck(project, 'test')).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    }
    project.readFile = async () => ({ content: JSON.stringify({ packageManager: 'pnpm@10.2.0+sha512.abc', scripts: { test: 'custom' } }) }) as never
    expect(await projectCheck(project, 'test')).toBe('pnpm run test')
  })
  it('目录标记、嵌套项目、工具配置不构成可执行项目，跨语言不按阶段猜选', async () => {
    const dir = files('Cargo.toml')
    dir.fileInfo = async name => ({ path: name, exists: name === 'Cargo.toml', type: 'dir' })
    const py = files('pyproject.toml')
    py.readFile = async () => ({ content: '[tool.ruff]\nline-length=120' }) as never
    const mixed = files('package.json', 'pyproject.toml')
    mixed.readFile = async name => ({ content: name === 'package.json' ? '{"scripts":{"test":"custom"}}' : '[tool.ruff]' }) as never
    expect(await projectCheck(mixed, 'test')).toBe('npm run test')
    for (const project of [dir, py, mixed, files('pnpm-workspace.yaml', 'packages/sub/package.json'), files('pytest.ini', 'Cargo.toml')]) {
      await expect(projectCheck(project, 'all')).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    }
    py.readFile = async () => ({ content: '[tool.pytest.ini_options]\n' }) as never
    expect(await projectCheck(py, 'test')).toBe('python -m pytest')
    await expect(projectCheck(py, 'build')).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    py.readFile = async () => ({ content: '[project]', hasMore: true }) as never
    await expect(projectCheck(py, 'all')).rejects.toMatchObject({ code: 'TOO_LARGE' })
  })
  it('拒绝未知、缺少构建步骤、多个项目和任意包管理器字符串', async () => {
    for (const project of [files(), files('pytest.ini'), files('go.mod','package.json')]) {
      await expect(projectCheck(project,'all')).rejects.toMatchObject({code:'INVALID_ARGS'})
    }
    const project=files('package.json')
    project.readFile=async () => ({content:'{"packageManager":"npm; other","scripts":{"test":"x"}}'}) as never
    await expect(projectCheck(project,'test')).rejects.toMatchObject({code:'INVALID_ARGS'})
  })
})

it('仅复用相同身份快照，保留通知、时间及授权变化，不修改原记录', () => {
  const messages: ChatMessage[] = [{id:'m',ts:0,role:'user',content:'check'}]
  for (const [i,workspaces] of [['a'],['a'],[],[]].entries()) {
    const result = JSON.stringify({agentId:'x',workspaces,serverTime:String(i)})+'\n\n【通知】消息'+i
    messages.push({id:String(i),role:'assistant',content:'',ts:i,toolCalls:[{id:'t'+i,name:'whoami',args:{},status:'ok',result}]})
  }
  const tools = buildContext(messages).items.filter(t=>t.role==='tool')
  expect(tools.map(t=>t.text.includes('unchanged'))).toEqual([false,true,false,true])
  expect(tools[1].text).toContain('【通知】消息1')
  expect(tools[1].text).toContain('"serverTime":"1"')
  expect(messages[2].toolCalls![0].result).toContain('workspaces')
})
