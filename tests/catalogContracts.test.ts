import { expect, it } from 'vitest'
import { TOOL_CATALOG, TOOL_GROUPS, TOOL_NAMES, CHECKPOINTED_TOOLS } from '../src/shared/tools'
import { LAZY_CORE_TOOLS, LAZY_META_TOOLS, lazyCatalog, lazyVisible, searchTools } from '../src/core/lazyTools'
import { LITE_TEXT, LITE_TOOLS } from '../src/core/liteTools'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { combinedTools, FULL_TOOL_NAMES, primaryToolName } from '../src/core/combinedTools'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'

it('目录无重名、无空分组，精简说明覆盖且只覆盖已开放的工具', () => {
  expect(new Set(TOOL_NAMES).size).toBe(TOOL_NAMES.length)
  expect(TOOL_GROUPS.map(g => g.id).sort()).toEqual([...new Set(TOOL_CATALOG.map(t => t.group))].sort())
  expect(Object.keys(LITE_TEXT).sort()).toEqual([...LITE_TOOLS].sort())
  for (const name of CHECKPOINTED_TOOLS) {
    expect(TOOL_CATALOG.find(t => t.name === name)?.group).toBe('file-write')
  }
})

it('按需目录仅列未常驻的规范入口，旧名由搜索反查，元工具不冒充业务工具', () => {
  const catalog = lazyCatalog(new Set(TOOL_NAMES))
  const hidden = [...catalog.matchAll(/[：；]([a-z_0-9]+)（/g)].map(m => m[1])
  expect(hidden.sort()).toEqual(FULL_TOOL_NAMES.filter(n => !lazyVisible(n)).sort())
  expect(hidden).toHaveLength(32) // 15 个常驻业务名中 list_workspaces 是保留的旧名
  expect(catalog).toContain('语义导航')
  expect(catalog).toContain('登记或释放文件占用')
  const tools = TOOL_NAMES.map(name => ({ name }))
  expect(searchTools(tools, '').map(t => t.name)).toEqual(FULL_TOOL_NAMES)
  const aliases = TOOL_NAMES.filter(name => !FULL_TOOL_NAMES.includes(name))
  expect(aliases).toHaveLength(24)
  for (const alias of aliases) {
    const main = primaryToolName(alias)
    expect(FULL_TOOL_NAMES).toContain(main)
    expect(searchTools(tools, alias, 1)).toEqual([expect.objectContaining({ name: main, listed: lazyVisible(main), matched_alias: alias, summary: expect.stringContaining(`兼容旧名 ${alias}`) })])
  }
  for (const name of TOOL_NAMES) {
    expect(lazyVisible(name)).toBe(LAZY_CORE_TOOLS.has(name))
  }
  for (const name of LAZY_META_TOOLS) expect(TOOL_NAMES).not.toContain(name)
  expect(lazyCatalog(new Set())).not.toContain('（')
})

it('共享目录可以在渲染端加载，不依赖主进程或 Node 内置模块', () => {
  const root = fileURLToPath(new URL('../src/shared/', import.meta.url))
  const seen = new Set<string>()
  function check(filename: string) {
    if (seen.has(filename)) return
    seen.add(filename)
    expect(path.relative(root, filename)).not.toMatch(/^\.\.|^[a-z]:/i)
    const source = readFileSync(filename, 'utf8')
    for (const dep of ts.preProcessFile(source, true, true).importedFiles) {
      expect(dep.fileName, filename).toMatch(/^\.\.?\//)
      const resolved = ts.resolveModuleName(dep.fileName, filename, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule
      expect(resolved, dep.fileName).toBeDefined()
      check(resolved!.resolvedFileName)
    }
  }
  check(path.join(root, 'tools.ts'))
})

it('全量目录保持 70 项，组合工具禁止跨注解分派', () => {
  expect(TOOL_NAMES).toHaveLength(70)
  expect(FULL_TOOL_NAMES).toHaveLength(46)
  const tool = (name: string, readOnlyHint: boolean): Tool => ({ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint } })
  expect(() => combinedTools([tool('list_dir', true), tool('file_info', false)])).toThrow(/readOnlyHint/)
  expect(() => combinedTools([tool('list_dir', true)])).toThrow(/file_info/)
})

it('Windows 启动脚本只含 ASCII，避免 cmd.exe 按系统代码页误读命令', () => {
  const batch = readFileSync(new URL('../start.bat', import.meta.url))
  expect(batch.every(byte => byte < 128)).toBe(true)
  const script = batch.toString('ascii')
  expect(script).not.toMatch(/^\s*pause\b/im)
  expect(script).not.toMatch(/Get-ChildItem[^\r\n]*-Recurse/i)
  expect(script.match(/powershell\.exe\b/gi)).toHaveLength(1)
  expect(script).toContain("$dirs.Push('src')")
  expect(script).toContain('out\\preload\\index.cjs')
  expect(script).toContain('out\\renderer\\index.html')
  expect(script).toContain('call npm run build')
})
