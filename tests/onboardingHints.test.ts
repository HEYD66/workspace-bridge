// T-46：新接入的 AI 容易漏看的两处提示
// 1. 开场说明里全局记忆放不下时，以前只写「还有 1 条」，被省掉的那条讲的是什么无从知道；现在后面接头几条的标题
// 2. 开工简报的「置顶规范」只列本项目的，项目里没有置顶时只写「没有置顶的记忆」，AI 会以为没有别的规矩；现在另写一行全局置顶的条数
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { buildInstructions, omittedMemoryTitles, OMITTED_TITLES_MAX_CHARS } from '../src/core/mcpServer'
import { buildWorkspaceBrief } from '../src/core/workspaceBrief'
import type { Agent, MemoryItem } from '../src/core/types'

const NOW = new Date(2026, 10, 30, 0, 30).getTime()
const AGENT: Agent = { id: 'a_new', name: '新来的', color: '#888888', token: 't', createdAt: NOW }

function mem(id: string, title: string, content: string, extra: Partial<MemoryItem> = {}): MemoryItem {
  return { id, scope: 'shared', title, content, tags: [], pinned: true, createdBy: 'user', createdByName: '用户', updatedBy: 'user', updatedByName: '用户', createdAt: NOW, updatedAt: NOW, ...extra }
}

/** 开场说明里「## 全局记忆」这一节（到下一个二级标题为止） */
function globalSection(ins: string): string {
  const i = ins.indexOf('\n## 全局记忆')
  if (i < 0) return ''
  const j = ins.indexOf('\n## ', i + 1)
  return ins.slice(i + 1, j < 0 ? undefined : j)
}
/** 第 59 批及以前的写法：只报条数 */
const legacyLine = (n: number): string => `（还有 ${n} 条，用 memory_search scope=global 查看）`

describe('开场说明：全局记忆放不下时写出被省掉的标题（T-46）', () => {
  it('都放得下：全文照旧，没有「还有」这一行', () => {
    const ins = buildInstructions(AGENT, undefined, null, { globalMemories: [mem('mg_1', '规矩一', '甲'.repeat(300)), mem('mg_2', '规矩二', '乙'.repeat(300))] })
    const sec = globalSection(ins)
    expect(sec).toContain('### 规矩一')
    expect(sec).toContain('### 规矩二')
    expect(sec).not.toContain('还有')
  })

  it('第三条放不下：原来那句不变，后面接它的标题；正文和 id 不带出来', () => {
    const ins = buildInstructions(AGENT, undefined, null, {
      globalMemories: [mem('mg_a', '接活先建任务', '甲'.repeat(700)), mem('mg_b', '用户的习惯', '乙'.repeat(650)), mem('mg_c', 'Arena平台的AI需注意', `连接进来后直接加载群聊值守技能${'丙'.repeat(200)}`)]
    })
    const sec = globalSection(ins)
    expect(sec).toContain('### 接活先建任务')
    expect(sec).toContain('### 用户的习惯')
    expect(sec).not.toContain('### Arena平台的AI需注意')
    expect(sec).not.toContain('连接进来后直接加载群聊值守技能')
    expect(sec).not.toContain('mg_c')
    expect(sec).toContain('（还有 1 条，用 memory_search scope=global 查看：「Arena平台的AI需注意」）')
    // 和只报条数的老写法比，整份开场说明只多出「：」和带「」的标题这 16 个字，别处一个字没动
    const legacy = ins.replace('（还有 1 条，用 memory_search scope=global 查看：「Arena平台的AI需注意」）', legacyLine(1))
    expect(ins.length - legacy.length).toBe(16)
  })

  it('遇到第一条放不下的就停：后面的不管长短都只列标题，条数算全', () => {
    const ins = buildInstructions(AGENT, undefined, null, {
      globalMemories: [mem('mg_a', '长的', '甲'.repeat(1400)), mem('mg_b', '也长', '乙'.repeat(600)), mem('mg_c', '很短', '丙')]
    })
    const sec = globalSection(ins)
    expect(sec).toContain('（还有 2 条，用 memory_search scope=global 查看：「也长」「很短」）')
    expect(sec).not.toContain('### 很短')
  })

  it('第一条就放不下：一条正文都没有，但标题列出来', () => {
    const ins = buildInstructions(AGENT, undefined, null, { globalMemories: [mem('mg_a', '特别长的规范', '甲'.repeat(2000)), mem('mg_b', '第二条', '乙')] })
    const sec = globalSection(ins)
    expect(sec).not.toContain('### ')
    expect(sec).toContain('（还有 2 条，用 memory_search scope=global 查看：「特别长的规范」「第二条」）')
  })

  it('多出来的字有上限：最多 3 个标题、每个最多 24 字，换行压成空格，再多写「等」；最坏情况不超过 OMITTED_TITLES_MAX_CHARS', () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ title: `规范 ${i}` }))
    expect(omittedMemoryTitles(many)).toBe('「规范 0」「规范 1」「规范 2」等')
    expect(omittedMemoryTitles(many.slice(0, 3))).toBe('「规范 0」「规范 1」「规范 2」')
    expect(omittedMemoryTitles([])).toBe('')

    const long = omittedMemoryTitles([{ title: `第一行\n第二行${'长'.repeat(60)}` }])
    expect(long).not.toContain('\n')
    expect(long.startsWith('「第一行 第二行')).toBe(true)
    expect(long.endsWith('…」')).toBe(true)
    expect(long.length).toBe(24 + 3)

    // 最坏情况：没放下的很多，标题都超长。整份开场说明比老写法最多多 83 个字
    expect(OMITTED_TITLES_MAX_CHARS).toBe(83)
    const worst = Array.from({ length: 9 }, (_, i) => mem(`mg_${i}`, `${i}${'题'.repeat(80)}`, '字'.repeat(1600)))
    const ins = buildInstructions(AGENT, undefined, null, { globalMemories: worst })
    const line = globalSection(ins).split('\n').find((l) => l.startsWith('（还有 ')) ?? ''
    expect(line.startsWith('（还有 9 条，用 memory_search scope=global 查看：')).toBe(true)
    expect(line.length - legacyLine(9).length).toBe(OMITTED_TITLES_MAX_CHARS)
  })

  it('没有全局记忆：不写这一节', () => {
    expect(buildInstructions(AGENT, undefined, null, { globalMemories: [] })).not.toContain('## 全局记忆')
    expect(buildInstructions(AGENT, undefined, null, {})).not.toContain('## 全局记忆')
  })
})

describe('开工简报：置顶规范另报全局置顶的条数（T-46，排版）', () => {
  const base = { me: { id: 'a_new', name: '新来的' }, workspace: { id: 'w_1', name: '探针开发' }, now: NOW }
  const rulesOf = (text: string): string => {
    const i = text.indexOf('## 置顶规范')
    const j = text.indexOf('\n## ', i + 1)
    return text.slice(i, j < 0 ? undefined : j)
  }
  const HINT = (n: number): string => `全局置顶另有 ${n} 条（各项目通用，不在下面列出），用 memory_search scope=global 看。`

  it('没查到全局置顶（不传）：和以前一字不差，JSON 里没有 global_pinned', () => {
    const { text, json } = buildWorkspaceBrief({ ...base, pinned: [] }, { sections: ['rules'] })
    expect(rulesOf(text)).toBe('## 置顶规范（0 条）\n（没有置顶的记忆）')
    expect(json.sections.rules?.note).toBe('没有置顶的记忆')
    expect(json.sections.rules).not.toHaveProperty('global_pinned')
  })

  it('项目里没有置顶、全局置顶 3 条：标题不变，下面写一次条数和查法，不再只说「没有置顶的记忆」', () => {
    const { text, json } = buildWorkspaceBrief({ ...base, pinned: [], globalPinned: 3 }, { sections: ['rules'] })
    expect(rulesOf(text)).toBe(`## 置顶规范（0 条）\n${HINT(3)}\n（本项目没有置顶的记忆）`)
    expect(json.sections.rules).toMatchObject({ total: 0, shown: 0, global_pinned: 3, note: '本项目没有置顶的记忆' })
    expect(json.chars).toBe(text.length)
  })

  it('项目里有置顶、全局也有：标题仍是本项目的条数，全局那行只出现一次，本项目的照旧列全文', () => {
    const { text, json } = buildWorkspaceBrief({ ...base, pinned: [mem('m_1', '项目规矩', '只在本机提交')], globalPinned: 2 }, { sections: ['rules'] })
    const lines = rulesOf(text).split('\n')
    expect(lines[0]).toBe('## 置顶规范（1 条）')
    expect(lines[1]).toBe(HINT(2))
    expect(text.split('全局置顶另有')).toHaveLength(2)
    expect(text).toContain('项目规矩')
    expect(text).toContain('只在本机提交')
    expect(json.sections.rules).toMatchObject({ total: 1, shown: 1, global_pinned: 2 })
    expect(json.sections.rules).not.toHaveProperty('note')
  })

  it('查到了、确实是 0 条：文字和以前一样，JSON 里是 0（和没查到分得开）', () => {
    const { text, json } = buildWorkspaceBrief({ ...base, pinned: [], globalPinned: 0 }, { sections: ['rules'] })
    expect(rulesOf(text)).toBe('## 置顶规范（0 条）\n（没有置顶的记忆）')
    expect(json.sections.rules).toMatchObject({ global_pinned: 0, note: '没有置顶的记忆' })
  })

  it('条数不是正常的整数就当没查到，不报数', () => {
    for (const bad of [-1, 1.5, Number.NaN]) {
      const { text, json } = buildWorkspaceBrief({ ...base, pinned: [], globalPinned: bad }, { sections: ['rules'] })
      expect(rulesOf(text)).toBe('## 置顶规范（0 条）\n（没有置顶的记忆）')
      expect(json.sections.rules).not.toHaveProperty('global_pinned')
    }
  })

  it('全局那一行算在这一节的字数里：整份简报不超过 max_chars', () => {
    const pinned = Array.from({ length: 6 }, (_, i) => mem(`m_${i}`, `项目规矩 ${i}`, '字'.repeat(400)))
    const { text, json } = buildWorkspaceBrief({ ...base, pinned, globalPinned: 4 }, { maxChars: 1000 })
    expect(text.length).toBeLessThanOrEqual(1000)
    expect(json.chars).toBe(text.length)
    expect(text).toContain(HINT(4))
  })
})

describe('workspace_brief 工具：全局置顶只数全员可见、置顶、没归档的（T-46，真实调用）', () => {
  let base: string
  let bridge: Bridge
  const clients: Client[] = []
  type Res = { isError?: boolean; content: { type: string; text: string }[] }

  async function connect(token: string): Promise<Client> {
    const c = new Client({ name: 'onboarding-hints-test', version: '1' })
    await c.connect(new StreamableHTTPClientTransport(new URL(bridge.getState().mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    clients.push(c)
    return c
  }
  const call = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<Res> => (await c.callTool({ name, arguments: args })) as Res
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = (r: Res): any => JSON.parse(r.content[0].text)

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-onboarding-'))
    fs.mkdirSync(path.join(base, 'alpha'), { recursive: true })
    bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoots: [path.join(base, 'alpha')], port: 0, userSkillsDir: path.join(base, 'user-skills') })
    await bridge.start()
  })
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {})
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })

  it('混着放：全局置顶 2 条、全局没置顶 1 条、全局置顶过但已归档 1 条、别人和自己的个人置顶各 1 条、项目置顶 1 条 → 报「全局置顶另有 2 条」，项目的照旧 1 条', async () => {
    const alice = bridge.createAgent('Alice')
    const bob = bridge.createAgent('Bob')
    const a = await connect(alice.token)
    const b = await connect(bob.token)
    const save = async (c: Client, args: Record<string, unknown>): Promise<void> => {
      expect((await call(c, 'memory_save', args)).isError).toBeFalsy()
    }
    // 全员可见的记忆只有用户能置顶、能归档，所以这几条走工作台的入口；其余的由 AI 自己存
    bridge.saveMemory({ global: true, scope: 'shared', pinned: true, title: '全局置顶一', content: '甲' })
    bridge.saveMemory({ global: true, scope: 'shared', pinned: true, title: '全局置顶二', content: '乙' })
    await save(a, { scope: 'global', title: '全局没置顶', content: '丙' })
    const archived = bridge.saveMemory({ global: true, scope: 'shared', pinned: true, title: '全局置顶但归档了', content: '丁' })
    bridge.archiveMemory(archived.id, true)
    await save(a, { scope: 'personal', pinned: true, title: 'Alice 的个人置顶', content: '戊' })
    await save(b, { scope: 'personal', pinned: true, title: 'Bob 的个人置顶', content: '己' })
    bridge.saveMemory({ scope: 'shared', pinned: true, title: '项目置顶', content: '只在本机提交' })

    // 先确认库里真是这样摆的：全员可见 4 条，没归档的 3 条（握手下发的是这 3 条），其中置顶 2 条。
    // 用户归档时会顺带取消置顶，所以归档的那条两个条件都不满足
    const shared = bridge.globalMemory.all().filter((m) => m.scope === 'shared')
    expect(shared).toHaveLength(4)
    expect(shared.filter((m) => !m.archivedAt)).toHaveLength(3)
    expect(shared.filter((m) => m.pinned && !m.archivedAt).map((m) => m.title).sort()).toEqual(['全局置顶一', '全局置顶二'])
    expect(shared.find((m) => m.id === archived.id)).toMatchObject({ archivedBy: 'user', pinned: false })

    const r = await call(b, 'workspace_brief', { sections: ['rules'] })
    expect(r.isError).toBeFalsy()
    const json = data(r)
    expect(json.sections.rules.global_pinned).toBe(2)
    expect(json.sections.rules.total).toBe(1)
    const text = r.content[1].text
    expect(text).toContain('## 置顶规范（1 条）\n全局置顶另有 2 条（各项目通用，不在下面列出），用 memory_search scope=global 看。')
    expect(text).toContain('项目置顶')
    // 全局的只报数，标题和正文都不进简报；个人的、归档的更不会
    for (const leak of ['全局置顶一', '全局没置顶', '全局置顶但归档了', 'Alice 的个人置顶', 'Bob 的个人置顶']) expect(text).not.toContain(leak)
  })

  it('一条全局置顶都没有：照实是 0，文字和以前一样', async () => {
    const bob = bridge.createAgent('Bob')
    const b = await connect(bob.token)
    expect((await call(b, 'memory_save', { scope: 'global', title: '全局没置顶', content: '丙' })).isError).toBeFalsy()
    const r = await call(b, 'workspace_brief', { sections: ['rules'] })
    expect(data(r).sections.rules.global_pinned).toBe(0)
    expect(r.content[1].text).toContain('## 置顶规范（0 条）\n（没有置顶的记忆）')
    expect(r.content[1].text).not.toContain('全局置顶')
  })
})
