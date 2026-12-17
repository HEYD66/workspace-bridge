import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import { ChatStore, shouldCompact, type ChatSender, type ChatStoreOptions } from '../src/core/chat'
import { Bridge } from '../src/core/bridge'
import { createBridgeApi } from '../src/shared/bridgeClient'
import { DEFAULT_COMPACTION_SETTINGS, GROUP_KEEP_RECENT_LIMITS, type CompactionSummarizeInput } from '../src/core/types'
import { COMPACTION_LIMITS } from '../src/core/llm/store'
import { bridgeHost, LlmService } from '../src/core/llm/service'

const user: ChatSender = { kind: 'user', id: 'user', name: '你' }
const a: ChatSender = { kind: 'agent', id: 'a_1', name: 'Alpha' }
const b: ChatSender = { kind: 'agent', id: 'a_2', name: 'Beta' }
const c: ChatSender = { kind: 'agent', id: 'a_3', name: 'Later' }
let dir: string
let members: ChatSender[]
const make = (maxMessages = 5000, opts: Partial<ChatStoreOptions> = {}) => new ChatStore({ dir, members: () => members, maxMessages, rateLimit: 500, ...opts })
const tail = (s: ChatStore, n = 30, channel = 'general') => {
  for (let i = 0; i < n; i++) s.send(user, { text: '原文' + i }, channel)
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-compaction-'))
  members = [a, b]
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

describe('群聊阶段摘要', () => {
  it('本地规则按来源提取，排除私聊、受限引用、限定受众、回执和系统事件，默认保留 30 条原文', () => {
    const s = make()
    s.send(a, { text: '决定用 T-61 修改 src/lib/main.ts' })
    const msg = s.send(user, { text: '待办：明天验收吗？' })
    s.send(b, { text: '猜测可以优化' })
    s.send(user, { text: '决定私密甲', to: b.id })
    s.send(b, { text: '收到隐私乙', receipt: true, replyTo: msg.id })
    s.postEvent('general', a, '已决定事件丙')
    s.setLead('general', a.id)
    const limited = s.send(user, { text: '决定受限丁' })
    s.setLead('general', undefined)
    s.send(user, { text: '决定引用戊', replyTo: limited.id })
    expect(s.groupSummary('general', true).draft).toBeUndefined()
    tail(s)
    const draft = s.groupSummary('general', true).draft!
    for (const v of ['决定', 'T-61', 'src/lib/main.ts', '待办', '猜测可以优化', 'Alpha', 'Beta', '#1', '#2', '回读原文']) expect(draft.text).toContain(v)
    expect(draft.text).not.toMatch(/私密甲|隐私乙|事件丙|受限丁|引用戊|原文\d/)
    const saved = s.publishSummary(draft)
    expect(saved.summary).toMatchObject({ fromSeq: 1, throughSeq: 8, by: 'user', rev: 1, handoffApproved: false })
    const ctx = make().context(a.id, 'general')
    expect(ctx.summary).toEqual(saved.summary)
    expect(ctx.messages).toHaveLength(30)
    expect(ctx.messages[0].seq).toBe(9)
    expect(ctx.omitted).toBe(0)
    expect(s.lastSeq()).toBe(38)
    expect(s.list({ viewer: 'user' })).toHaveLength(38)
  })

  it('固定预览区间，增量沿用人工修订，拒绝竞争写入；清空、重启和过期草稿不会复活', () => {
    const s = make()
    tail(s, 31)
    const first = s.groupSummary('general', true).draft!
    s.send(user, { text: '决定增加 T-88' })
    s.publishSummary({ ...first, text: '首阶段人工版', handoffApproved: true })
    expect(s.context(a.id, 'general').summary?.throughSeq).toBe(1)
    expect(() => s.publishSummary(first)).toThrow(/CONFLICT/)
    tail(s)
    const edit = s.groupSummary('general', 'edit').draft!
    expect(edit.throughSeq).toBe(1)
    expect(edit.handoffApproved).toBe(false)
    s.publishSummary({ ...edit, text: '修订版' })
    const next = s.groupSummary('general', true).draft!
    expect(next.text).toContain('修订版')
    expect(next.text).toContain('#32 决定增加 T-88')
    expect(s.publishSummary(next).summary).toMatchObject({ rev: 3, throughSeq: 32 })
    const stale = s.groupSummary('general', 'edit').draft!
    s.removeChannel('general')
    tail(s, 32)
    expect(() => s.publishSummary(stale)).toThrow(/CONFLICT/)
    expect(make().context(a.id, 'general').summary).toBeNull()
    expect(s.groupSummary('general', true).draft!.fromSeq).toBe(63)
    expect(s.list({ viewer: 'user', after: 0 })[0].seq).toBe(63)
  })

  it('新成员仅获人工批准的交接，不推入场前正文；旧成员离群再入不沿用授权', () => {
    const s = make()
    tail(s, 33)
    const draft = s.groupSummary('general', true).draft!
    s.publishSummary(draft)
    members.push(c)
    s.initMemberGrants(c.id, [{ channel: 'general', active: true }])
    expect(s.context(c.id, 'general')).toMatchObject({ summary: null, skipped: expect.any(String), messages: [] })
    const edit = s.groupSummary('general', 'edit').draft!
    s.publishSummary({ ...edit, handoffApproved: true })
    expect(s.context(c.id, 'general').summary?.handoffApproved).toBe(true)
    expect(s.context(c.id, 'general').messages).toHaveLength(0)
    s.leaveChannel(b.id, 'general')
    expect(() => s.context(b.id, 'general')).toThrow(/CHANNEL_FORBIDDEN/)
    s.send(user, { text: '离群时' })
    s.enterChannel(b.id, 'general')
    expect(s.context(b.id, 'general').summary).toBeNull()
    expect(s.context(b.id, 'general').messages.map(m => m.text)).not.toContain('离群时')
    expect(s.context(a.id + '#aux', 'general').summary?.rev).toBe(2)
    const preview = s.groupSummary('general', true).draft!
    s.leaveChannel(c.id, 'general')
    expect(() => s.publishSummary(preview)).toThrow(/CONFLICT/)
  })

  it('跨冷档页去重，旧页与热消息同一可见性；错频道、重复行和损坏行不带入', () => {
    const s = make(8)
    const channel = 'ws:abc'
    for (let i = 0; i < 35; i++) s.send(user, { text: '决定 #号 ' + i + '甲'.repeat(1600) }, channel)
    const file = path.join(dir, 'archive', fs.readdirSync(path.join(dir, 'archive'))[0])
    const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
    const wrong = { ...JSON.parse(rows[2]), text: '错群', channel: 'general' }
    rows.splice(3, 0, rows[2], JSON.stringify(wrong), '{bad')
    fs.writeFileSync(file, rows.join('\n') + '\n')
    const reboot = make(8)
    const read = (args: { after?: number; before?: number }) => reboot.read(a.id, { channels: [channel], ...args, limit: 6, markRead: false }).messages
    expect(read({ before: 7 }).map(m => m.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(read({ after: 26 }).map(m => m.seq)).toEqual([27, 28, 29, 30, 31, 32])
    expect(reboot.list({ viewer: 'user', channel, before: 33, limit: 8 }).map(m => m.seq)).toEqual([25, 26, 27, 28, 29, 30, 31, 32])
    const draft = reboot.groupSummary(channel, true, { keepRecent: 20 }).draft!
    expect(draft.text).toContain('#15 ')
    expect(draft.text).not.toContain('错群')
    reboot.publishSummary(draft)
    expect(reboot.context(a.id, channel).messages.map(m => m.seq)).toEqual(Array.from({ length: 20 }, (_, i) => 16 + i))
    expect(reboot.cursor(a.id, channel)).toBe(0)
  })

  it('真实 5000 条阈值：跨冷热交界双向翻页、复启后摘要与最新 30 条仍可交接', () => {
    const journal = Array.from({ length: 5000 }, (_, i) => JSON.stringify({
      from: user, id: 'm_' + (i + 1), seq: i + 1, channel: 'general', ts: i + 1,
      mentions: [], text: i === 3 ? '已确认 T-99' : '楼层' + i
    }))
    fs.writeFileSync(path.join(dir, 'general.jsonl'), journal.join('\n') + '\n')
    const s = make()
    s.send(user, { text: '第 5001 条' })
    expect(fs.readdirSync(path.join(dir, 'archive'))).toHaveLength(1)
    const draft = s.groupSummary('general', true).draft!
    expect(draft.text).toContain('#4 已确认 T-99')
    s.publishSummary(draft)
    const restarted = make()
    const page = [2499, 2500, 2501, 2502]
    expect(restarted.read(a.id, { before: 2503, limit: 4 }).messages.map(m => m.seq)).toEqual(page)
    expect(restarted.list({ viewer: b.id, after: 2498, limit: 4 }).map(m => m.seq)).toEqual(page)
    const ctx = restarted.context(a.id, 'general')
    expect(ctx.summary?.throughSeq).toBe(4971)
    expect(ctx.messages).toHaveLength(30)
    expect(ctx.messages.at(-1)?.seq).toBe(5001)
  })

  it('发布落盘失败时保留内存和磁盘的上一版，不覆盖原文', () => {
    const s = make()
    tail(s, 40)
    s.publishSummary(s.groupSummary('general', true).draft!)
    const next = s.groupSummary('general', 'edit').draft!
    fs.mkdirSync(path.join(dir, 'general.jsonl.summary.json.tmp'))
    expect(() => s.publishSummary({ ...next, text: '不应保存' })).toThrow()
    for (const store of [s, make()]) {
      expect(store.context(a.id, 'general').summary?.rev).toBe(1)
      expect(store.list({ viewer: 'user' })).toHaveLength(40)
    }
  })

  it('冷档不放宽私聊和限定受众，主群清空后即便恢复旧摘要文件也不复活', () => {
    const s = make(8)
    s.send(user, { text: '仅 Alpha', to: a.id })
    s.setLead('general', a.id)
    s.send(user, { text: '仅主脑' })
    s.setLead('general', undefined)
    tail(s, 40)
    expect(s.read(b.id, { before: 3 }).messages).toEqual([])
    expect(s.list({ viewer: b.id, after: 0, limit: 1 })[0].seq).toBe(3)
    expect(s.read(a.id, { before: 3 }).messages).toHaveLength(2)
    s.publishSummary(s.groupSummary('general', true).draft!)
    const file = path.join(dir, 'general.jsonl.summary.json')
    const previous = fs.readFileSync(file)
    s.removeChannel('general')
    expect(fs.existsSync(file)).toBe(false)
    fs.writeFileSync(file, previous)
    tail(s, 35)
    expect(make().context(a.id, 'general').summary).toBeNull()
  })

  it('默认 300 条或 8 万字提醒；阈值独立可调、可关闭，已打开频道读取最新配置', () => {
    expect(shouldCompact(299, 79999)).toBe(false)
    expect(shouldCompact(300, 0)).toBe(true)
    expect(shouldCompact(6, 80000)).toBe(true)
    const settings = { ...DEFAULT_COMPACTION_SETTINGS, groupSuggestMessages: 12, groupSuggestChars: 0 }
    const s = make(5000, { compactionSettings: () => settings })
    tail(s, 12)
    expect(s.groupSummary('general').suggest).toBe(true)
    settings.groupSuggestMessages = 0
    expect(s.groupSummary('general').suggest).toBe(false)
    settings.groupSuggestChars = 10
    expect(s.groupSummary('general').suggest).toBe(true)
    expect(shouldCompact(1000, 9, settings)).toBe(false)
  })

  it('仅字数提醒也能计入冷档，发布后按新锚点重算', () => {
    const settings = { ...DEFAULT_COMPACTION_SETTINGS, groupSuggestMessages: 0, groupSuggestChars: 1000 }
    const s = make(8, { compactionSettings: () => settings })
    s.send(user, { text: '甲'.repeat(2000) })
    tail(s, 35)
    expect(s.groupSummary('general').suggest).toBe(true)
    settings.groupSuggestChars = 3000
    expect(s.groupSummary('general').suggest).toBe(false)
    settings.groupSuggestChars = 1000
    expect(s.publishSummary(s.groupSummary('general', true).draft!).suggest).toBe(false)
  })

  it('提醒不重复计算上次保留的尾部，但下次草稿仍要包含这些原文', () => {
    const settings = { ...DEFAULT_COMPACTION_SETTINGS, groupSuggestMessages: 20, groupSuggestChars: 0 }
    const s = make(5000, { compactionSettings: () => settings })
    tail(s, 31)
    const draft = s.groupSummary('general', true).draft!
    tail(s, 2)
    expect(s.publishSummary(draft)).toMatchObject({ count: 2, suggest: false })
    tail(s, 18)
    const next = s.groupSummary('general', true)
    expect(next).toMatchObject({ count: 20, suggest: true })
    expect(next.draft?.text).toContain('#21 原文20')
  })

  it('临时保留条数随快照发布，不改变全局设置，超界或篡改均拒绝', async () => {
    const settings = { ...DEFAULT_COMPACTION_SETTINGS, groupKeepRecent: 40 }
    const s = make(5000, { compactionSettings: () => settings })
    tail(s, 51)
    expect((await s.previewChatCompaction('general')).draft?.throughSeq).toBe(11)
    const preview = await s.previewChatCompaction('general', { keepRecent: 10 })
    expect(preview.draft).toMatchObject({ keepRecent: 10, throughSeq: 41 })
    expect(COMPACTION_LIMITS.groupKeepRecent).toMatchObject(GROUP_KEEP_RECENT_LIMITS)
    expect((await s.previewChatCompaction('general', { keepRecent: 5 })).draft?.throughSeq).toBe(46)
    expect((await s.previewChatCompaction('general', { keepRecent: 500 })).draft).toBeUndefined()
    for (const keepRecent of [4, 501, 15.5, NaN]) {
      await expect(s.previewChatCompaction('general', { keepRecent })).rejects.toThrow(/INVALID_ARGS/)
    }
    tail(s, 2)
    expect(() => s.publishSummary({ ...preview.draft!, keepRecent: 11 })).toThrow(/CONFLICT/)
    expect(s.publishSummary(preview.draft!).summary?.throughSeq).toBe(41)
    expect(s.groupSummary('general').keepRecent).toBe(40)
    expect(s.groupSummary('general', 'edit').draft?.keepRecent).toBe(10)
    expect(make().context(a.id, 'general').messages).toHaveLength(10)
  })
})

describe('群聊模型总结', () => {
  const model = { providerId: 'p1', modelId: 'm1' }
  const compactionSettings = () => ({ ...DEFAULT_COMPACTION_SETTINGS, model })
  const output = { text: '按计划交付 #1', modelLabel: '模型甲' }

  it('冷热档均只发送共同可见的新增正文，人工修订只在本地合并，发布不再调模型', async () => {
    const summarizer = vi.fn(async (_input: CompactionSummarizeInput) => output)
    const s = make(8, { compactionSettings, summarizer, secrets: () => ['sensitive-test-value'] })
    const msg = s.send(a, { text: '决定用 T-61 修改 src/lib/main.ts' })
    s.send(user, { text: '私聊甲', to: b.id })
    s.send(b, { text: '回执乙', receipt: true, replyTo: msg.id })
    s.postEvent('general', a, '事件丙')
    s.setLead('general', a.id)
    const restricted = s.send(user, { text: '受限丁' })
    s.setLead('general', undefined)
    s.send(user, { text: '受限引用戊', replyTo: restricted.id })
    s.send(user, { text: '普通引用己', replyTo: msg.id })
    s.send(user, { text: '公开庚 sensitive-test-value api_key=example123 Bearer bearer1234' })
    tail(s)
    const state = await s.previewChatCompaction('general')
    expect(state).toMatchObject({ summaryMode: 'model', modelLabel: output.modelLabel, draft: { text: output.text, throughSeq: 8 } })
    const input = summarizer.mock.calls[0][0]
    expect(input).toMatchObject({ kind: 'group', model })
    expect(input.material).toContain('#1 决定用 T-61')
    expect(input.material).toContain('#8 公开庚 [REDACTED] api_key=[REDACTED] Bearer [REDACTED]')
    expect(input.material).not.toMatch(/甲|乙|丙|丁|戊|己|原文|Alpha|Beta|sensitive-test-value|example123|bearer1234/)
    expect(s.publishSummary({ ...state.draft!, text: '上版人工微调', handoffApproved: true }).summary?.rev).toBe(1)
    expect((await s.previewChatCompaction('general')).draft).toBeUndefined()
    expect(summarizer).toHaveBeenCalledTimes(1)
    tail(s, 2)
    const override = { providerId: 'p2', modelId: 'm2' }
    const next = await s.previewChatCompaction('general', { model: override })
    expect(summarizer.mock.calls[1][0]).toMatchObject({ model: override, material: '#9 原文0\n#10 原文1' })
    expect(summarizer.mock.calls[1][0].existingSummary).toBeUndefined()
    expect(next.draft!.text).toContain('上版人工微调')
    expect(next.draft!.handoffApproved).toBe(false)
    expect(s.publishSummary(next.draft!).summary?.rev).toBe(2)
  })

  it('本地规则、未配置模型、普通读取和编辑绝不请求模型；显式模型无配置时给出原因', async () => {
    const summarizer = vi.fn(async () => output)
    const settings = compactionSettings()
    const s = make(5000, { compactionSettings: () => settings, summarizer })
    tail(s, 41)
    const state = await s.previewChatCompaction('general', { mode: 'rules', model })
    expect((await s.previewChatCompaction('general', { model: null })).summaryMode).toBe('rules')
    expect(state.summaryMode).toBe('rules')
    expect(state.fallbackReason).toBeUndefined()
    const local = make(5000, { summarizer })
    expect((await local.previewChatCompaction('general')).fallbackReason).toBeUndefined()
    expect(await local.previewChatCompaction('general', { mode: 'model' })).toMatchObject({ summaryMode: 'rules', fallbackReason: expect.stringContaining('配置') })
    s.publishSummary(state.draft!)
    s.groupSummary('general')
    s.groupSummary('general', 'edit')
    expect(summarizer).not.toHaveBeenCalled()
  })

  it('新成员入场前的公开内容不入模型，模型生成期间变更权限仍阻止发布', async () => {
    const summarizer = vi.fn(async (_input: CompactionSummarizeInput) => {
      s.leaveChannel(c.id, 'general')
      return output
    })
    const s = make(5000, { summarizer, compactionSettings })
    s.send(user, { text: '入场前' })
    members.push(c)
    s.initMemberGrants(c.id, [{ channel: 'general', active: true }])
    s.send(user, { text: '入场后' })
    tail(s)
    const state = await s.previewChatCompaction('general')
    expect(summarizer.mock.calls[0][0].material).toBe('#2 入场后')
    expect(() => s.publishSummary(state.draft!)).toThrow(/CONFLICT/)
  })

  it('长素材按整条抽样限制为 6 万字，5000 字连续正文原样发布', async () => {
    const summarizer = vi.fn(async (_input: CompactionSummarizeInput) => ({ ...output, text: '长'.repeat(5000) }))
    const s = make(5000, { compactionSettings, summarizer })
    for (let i = 1; i <= 400; i++) s.send(user, { text: '正文'.repeat(120) + i })
    tail(s)
    const state = await s.previewChatCompaction('general')
    const { material } = summarizer.mock.calls[0][0]
    expect(material.length).toBeLessThanOrEqual(60000)
    expect(material).toContain('#1 ')
    expect(material).toContain('#400 ')
    expect(state.materialTrimmed).toBe(true)
    for (const line of material.split('\n')) expect(line).toMatch(/^#(\d+) (正文){120}\1$/)
    expect(s.publishSummary(state.draft!).summary?.text).toBe('长'.repeat(5000))
  })

  it('meta 只统计有效范围，不提取草稿、不调模型、不动游标；新到消息留到下次', async () => {
    const summarizer = vi.fn(async (_input: CompactionSummarizeInput) => output)
    const secrets = vi.fn(() => [])
    const s = make(8, { compactionSettings, summarizer, secrets })
    s.send(user, { text: '私聊', to: a.id })
    const first = s.send(a, { text: '公开目标' })
    s.send(b, { text: '收到', receipt: true, replyTo: first.id })
    s.postEvent('general', a, '事件')
    s.send(user, { text: '引用', replyTo: first.id })
    s.setLead('general', a.id)
    s.send(user, { text: '受限消息' })
    s.setLead('general', undefined)
    s.send(user, { text: '结论' })
    tail(s)
    const meta = await s.previewChatCompaction('general', { mode: 'meta', model })
    expect(meta).toMatchObject({ canCompact: true, fromSeq: 2, throughSeq: 7, pendingCount: 2, pendingChars: 6, keepRecent: 30, baseRev: 0, summary: null })
    expect(meta.draft).toBeUndefined()
    expect(await s.previewChatCompaction('general', { mode: 'meta', keepRecent: 36 })).toMatchObject({
      canCompact: false, reason: expect.stringContaining('全员'), pendingCount: 0, pendingChars: 0
    })
    expect(await s.previewChatCompaction('general', { mode: 'meta', keepRecent: 37 })).toMatchObject({ canCompact: false, reason: expect.any(String) })
    expect(summarizer).not.toHaveBeenCalled()
    expect(secrets).not.toHaveBeenCalled()
    expect(s.cursor(a.id, 'general')).toBe(0)
    s.send(user, { text: '新消息' })
    const opts = { mode: 'model' as const, throughSeq: meta.throughSeq, baseRev: meta.baseRev }
    const generated = await s.previewChatCompaction('general', opts)
    expect(summarizer.mock.calls[0][0].material).toBe('#2 公开目标\n#7 结论')
    s.publishSummary(generated.draft!)
    const next = await s.previewChatCompaction('general', { mode: 'meta' })
    expect(next).toMatchObject({ baseRev: 1, fromSeq: 8, throughSeq: 8, pendingCount: 1, summary: { text: output.text } })
    await expect(s.previewChatCompaction('general', opts)).rejects.toThrow(/CONFLICT/)
    expect(summarizer).toHaveBeenCalledTimes(1)
  })

  it('人工版可精确发布和重载 12000 字，超出 1 字拒绝并保留原版本', () => {
    const s = make()
    tail(s, 32)
    const text = '整'.repeat(11999) + '。'
    const saved = s.publishSummary({ ...s.groupSummary('general', true).draft!, text })
    const after = make()
    const draft = after.groupSummary('general', 'edit').draft!
    expect(draft.text).toBe(text)
    expect(() => after.publishSummary({ ...draft, text: text + '多' })).toThrow(/12000.*精简/)
    expect(make().groupSummary('general').summary).toEqual(saved.summary)
  })

  it('规则按五节去重，整条保留或略去超长行，引用和脱敏保留', async () => {
    const s = make(5000, { secrets: () => ['private-fixture-value'] })
    const long = '实测顶层 edit_file、多' + '完整'.repeat(3600) + '结尾。'
    const other = '决定增加功能' + '另'.repeat(6000) + '最终结论。'
    s.send(user, { text: long })
    s.send(user, { text: other })
    s.send(a, { text: '目标完成 T-77 的 src/index.ts 改造' })
    s.send(b, { text: '目标完成 T-77 的 src/index.ts 改造' })
    s.send(user, { text: '待办 明天提交 private-fixture-value' })
    tail(s)
    const text = (await s.previewChatCompaction('general', { mode: 'rules' })).draft!.text
    expect(text.match(/^## .+$/gm)).toEqual(['## 目标', '## 进度与决策', '## 上下文与约束', '## 关键文件与 #seq 引用', '## 未决与下一步'])
    expect(text.match(/目标完成/g)).toHaveLength(1)
    expect(text).toContain('#4 T-77')
    expect(text).toContain('#4 src/index.ts')
    expect(text).not.toContain('private-fixture-value')
    expect(text).toContain('回读原文')
    expect(text).toContain('整条略去')
    expect(text.length).toBeLessThanOrEqual(12000)
    for (const [prefix, full] of [['实测顶层', long], ['决定增加功能', other]]) {
      if (text.includes(prefix)) expect(text).toContain(full)
    }
    expect(text.includes(long) || text.includes(other)).toBe(true)
  })

  it('旧稿与新增按完整行去重合并，不截半句，不重复五节标题', async () => {
    const old = '旧稿' + '甲'.repeat(3400) + '旧稿尾。'
    const fresh = '新增' + '乙'.repeat(7900) + '新增尾。'
    const summarizer = vi.fn(async () => ({ ...output, text: '## 进度与决策\n- 已决定 T-32\n- ' + fresh + '\n## 未决项与下一步\n- 待确认 T-78' }))
    const s = make(5000, { compactionSettings, summarizer })
    tail(s, 31)
    s.publishSummary({ ...s.groupSummary('general', true).draft!, text: '## 进度与决策\n- 已决定 T-32\n- ' + old + '\n' + '略'.repeat(4000) })
    tail(s, 2)
    const text = (await s.previewChatCompaction('general', { mode: 'model' })).draft!.text
    expect(text).toContain(old)
    expect(text).toContain(fresh)
    expect(text).not.toContain('略略')
    expect(text.match(/已决定 T-32/g)).toHaveLength(1)
    expect(text.match(/^## /gm)).toHaveLength(5)
    expect(text).toContain('## 未决与下一步\n- 待确认 T-78')
    expect(text.length).toBeLessThanOrEqual(12000)
  })

  it('自由格式模型稿在本地续接，保留标题、表格和缩进，重开后切回规则仍能回读', async () => {
    const old = '## 目标\n\n- 保持 #42\n  - 昨日交接'
    const fresh = '## 本次核验\n\n| 事项 | 结果 |\n| --- | --- |\n| T-98 | 通过 |\n\n> 接续 #43'
    const summarizer = vi.fn(async (_input: CompactionSummarizeInput) => ({ ...output, text: fresh }))
    const s = make(5000, { summarizer, compactionSettings: () => ({ ...compactionSettings(), customPrompt: '按表格输出' }) })
    tail(s, 31)
    s.publishSummary({ ...s.groupSummary('general', true).draft!, text: old })
    tail(s, 2)
    const preview = await s.previewChatCompaction('general')
    expect(preview.draft?.text).toBe(old + '\n\n---\n\n' + fresh)
    expect(summarizer.mock.calls[0][0].existingSummary).toBeUndefined()
    expect(summarizer.mock.calls[0][0].material).not.toContain('昨日交接')
    s.publishSummary(preview.draft!)
    const reboot = make()
    tail(reboot, 2)
    expect(reboot.groupSummary('general', true).draft?.text).toContain(preview.draft!.text)
  })

  it('恢复默认后，旧摘要中即使包含内置标题也不重新排版表格和嵌套列表', async () => {
    const s = make()
    tail(s, 32)
    const old = '## 目标\n- T-1\n  - 保留缩进\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |'
    s.publishSummary({ ...s.groupSummary('general', true).draft!, text: old })
    tail(s, 3)
    expect((await s.previewChatCompaction('general', { mode: 'rules' })).draft?.text).toContain(old)
  })

  it('自定义格式跨 12000 字时优先保留完整新稿，旧稿只舍弃整行，绝不裸切', async () => {
    const old = '## 目标\n- ' + '上'.repeat(6200) + '结束。\n- 旧稿末行 #3'
    const fresh = '## 目标\n- ' + '新'.repeat(7000) + '结束。\n  - 保留原缩进 #9'
    const s = make(5000, {
      compactionSettings: () => ({ ...compactionSettings(), customPrompt: '只写目标并保留缩进' }),
      summarizer: async () => ({ ...output, text: fresh })
    })
    tail(s, 31)
    s.publishSummary({ ...s.groupSummary('general', true).draft!, text: old })
    tail(s, 2)
    const preview = await s.previewChatCompaction('general')
    const merged = preview.draft!.text
    expect(merged.length).toBeLessThanOrEqual(12000)
    expect(merged).toContain(fresh)
    expect(merged).toContain('旧稿末行 #3')
    expect(merged).toContain('省略')
    expect(merged).not.toContain('上上')
    expect(merged).not.toContain('## 未决与下一步')
  })

  it.each(['模型输出被截断', '请求失败'])('模型异常 %s 仅回退一次，不覆盖先前发布版', async error => {
    const summarizer = vi.fn(async () => { throw new Error(error + ' private-error-data') })
    const s = make(5000, { compactionSettings, summarizer })
    tail(s, 31)
    const previous = s.publishSummary({ ...s.groupSummary('general', true).draft!, text: '人工确认的上版' })
    tail(s, 1)
    const result = await s.previewChatCompaction('general', { mode: 'model' })
    expect(result.summaryMode).toBe('rules')
    expect(result.fallbackReason).toMatch(error.includes('截断') ? /不完整/ : /失败/)
    expect(result.fallbackReason).not.toContain('private-error-data')
    expect(result.draft?.text).toContain('人工确认的上版')
    expect(make().groupSummary('general').summary).toEqual(previous.summary)
    expect(summarizer).toHaveBeenCalledTimes(1)
  })

  it.each(['empty', 'error', 'missing'])('模型返回 %s，安全退回同一份规则草稿', async kind => {
    const s = make(5000, { compactionSettings, summarizer: async () => {
      if (kind === 'error') throw new Error('private-error-data')
      return kind === 'missing' ? null : { ...output, text: '  ' }
    } })
    tail(s, 35)
    const state = await s.previewChatCompaction('general', { mode: 'model' })
    expect(state.summaryMode).toBe('rules')
    expect(state.draft).toEqual(s.groupSummary('general', true).draft)
    expect(state.fallbackReason).toBeTruthy()
    expect(state.fallbackReason).not.toContain('private-error-data')
  })

  it('提供方无响应也会中止请求并超时回退', async () => {
    vi.useFakeTimers()
    try {
      const summarizer = vi.fn((_input: CompactionSummarizeInput) => new Promise<never>(() => {}))
      const s = make(5000, { compactionSettings, summarizer })
      tail(s, 31)
      const pending = s.previewChatCompaction('general')
      await vi.advanceTimersByTimeAsync(90_001)
      expect(await pending).toMatchObject({ summaryMode: 'rules', fallbackReason: expect.stringContaining('超时') })
      expect(summarizer.mock.calls[0][0].signal?.aborted).toBe(true)
    } finally { vi.useRealTimers() }
  })
})

describe('隔离 Bridge + HTTP MCP 群聊接力', () => {
  let bridge: Bridge
  let llm: LlmService | undefined
  const clients: Client[] = []
  beforeEach(async () => {
    const root = path.join(dir, 'ws')
    fs.mkdirSync(root)
    bridge = new Bridge({
      dataDir: path.join(dir, 'data'), workspaceRoot: root, port: 0, userSkillsDir: path.join(dir, 'skills'),
      compactionSettings: () => llm?.getCompactionSettings() ?? DEFAULT_COMPACTION_SETTINGS,
      summarizer: async input => llm?.summarizeForCompaction(input) ?? null
    })
    await bridge.start()
  })
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close()
    await llm?.close()
    llm = undefined
    await bridge.stop()
  })
  async function connect(name: string, lazy = false) {
    const agent = bridge.createAgent(name)
    if (lazy) await bridge.updateAgent(agent.id, { toolMode: 'lazy' })
    const client = new Client({ name, version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.getState().mcpUrl), {
      requestInit: { headers: { Authorization: 'Bearer ' + agent.token } }
    }))
    clients.push(client)
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name: tool, arguments: args })
      const parts = (result.content as { text: string }[]).map(t => t.text)
      return { data: JSON.parse(parts[0]), parts }
    }
    return { agent, client, call }
  }

  it('直连设置联动 Bridge，最终发给提供方的请求不含私聊、桥令牌和保留区正文', async () => {
    const requests: string[] = []
    llm = new LlmService({
      dataDir: path.join(dir, 'data'), host: bridgeHost(bridge),
      fetch: async (_url, init) => {
        requests.push(String(init.body))
        return Response.json({ choices: [{ message: { role: 'assistant', content: '模型摘要 #1' }, finish_reason: 'stop' }] })
      }
    })
    const p = llm.saveProvider({ name: '本地', kind: 'openai', baseUrl: 'http://localhost:9000', models: ['test'] })
    llm.setCompactionSettings({ model: { providerId: p.id, modelId: 'test' }, groupSuggestMessages: 20, groupSuggestChars: 0, groupKeepRecent: 18 })
    const agent = bridge.createAgent('Reader')
    bridge.sendChat({ channel: 'general', text: '共同结论 ' + agent.token })
    bridge.sendChat({ channel: 'general', text: '私聊细节', to: agent.id })
    for (let i = 0; i < 18; i++) bridge.sendChat({ channel: 'general', text: '保留区正文' + i })
    expect(bridge.getGroupSummary('general')).toMatchObject({ suggest: true, keepRecent: 18 })
    const preview = await bridge.previewChatCompaction('general')
    expect(preview).toMatchObject({ summaryMode: 'model', draft: { throughSeq: 2, text: '模型摘要 #1' } })
    expect(requests[0]).toContain('共同结论')
    expect(requests[0]).not.toContain(agent.token)
    expect(requests[0]).not.toMatch(/私聊细节|保留区正文/)
    llm.setCompactionModel(null)
    llm.setCompactionSettings({ groupSuggestMessages: 0 })
    expect(await bridge.previewChatCompaction('general')).toMatchObject({ summaryMode: 'rules', suggest: false })
    expect(bridge.publishGroupSummary(preview.draft!).summary?.text).toBe('模型摘要 #1')
    expect(requests).toHaveLength(1)
  })

  it('直连模型报告 length 时丢弃残稿，不重试、不发布，meta 始终不请求提供方', async () => {
    const fetch = vi.fn(async () => Response.json({
      choices: [{ message: { role: 'assistant', content: '实测顶层 edit_file、多' }, finish_reason: 'length' }]
    }))
    llm = new LlmService({ dataDir: path.join(dir, 'data'), host: bridgeHost(bridge), fetch })
    const p = llm.saveProvider({ name: '本地', kind: 'openai', baseUrl: 'http://localhost:9000', models: ['test'] })
    const model = { providerId: p.id, modelId: 'test' }
    llm.setCompactionModel(model)
    for (let i = 0; i < 12; i++) bridge.sendChat({ channel: 'general', text: '讨论' + i })
    const meta = await bridge.previewChatCompaction('general', { mode: 'meta', model, keepRecent: 5 })
    expect(meta).toMatchObject({ canCompact: true, pendingCount: 7, throughSeq: 7 })
    expect(fetch).not.toHaveBeenCalled()
    const preview = await bridge.previewChatCompaction('general', { mode: 'model', model, keepRecent: 5, throughSeq: meta.throughSeq, baseRev: meta.baseRev })
    expect(preview.summaryMode).toBe('rules')
    expect(preview.fallbackReason).toContain('截断')
    expect(preview.draft?.text).not.toContain('实测顶层')
    expect(bridge.getGroupSummary('general').summary).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('频道简报的 before 接到上一页最后一条，跨三档预算不漏 #195', async () => {
    const { call } = await connect('Reader')
    const workspace = bridge.getState().activeWorkspaceId!
    const channel = bridge.createChatThread(workspace, '接力分页').id
    for (let i = 1; i <= 206; i++) bridge.sendChat({ channel, text: String(i).padStart(3, '0') + '字'.repeat(103) })
    for (const max_chars of [1200, 3000, 8000]) {
      const brief = await call('workspace_brief', { workspace, channel, max_chars, sections: ['messages'] })
      const { items, more } = brief.data.sections.messages
      const before = Number(/before=(\d+)$/.exec(more)?.[1])
      expect(before).toBe(items[0].seq)
      if (max_chars >= 3000) expect(before).toBe(196)
      expect(brief.parts[1]).toContain(more)
      expect(brief.parts[1].length).toBeLessThanOrEqual(max_chars)
      const page = await call('chat_read', { channel, before, limit: 12, mark_read: false })
      expect(page.data.messages.at(-1).seq).toBe(before - 1)
      const seqs = [...page.data.messages, ...items].map(m => m.seq)
      expect(seqs).toEqual(Array.from({ length: 12 + items.length }, (_, i) => before - 12 + i))
      expect(seqs.at(-1)).toBe(206)
    }
  })

  it.each([false, true])('频道接力简报保留提及和任务通知，普通简报仍按原契约取走一次（lazy=%s）', async lazy => {
    const { agent, call } = await connect('Reader', lazy)
    const workspace = bridge.getState().activeWorkspaceId!
    const channel = bridge.createChatThread(workspace, '接力通知').id
    bridge.sendChat({ channel, text: '@Reader 请核对交接' })
    bridge.createTask({ title: '待处理的交接任务', assigneeId: agent.id })
    const snapshot = () => call('chat_read', { channel, context: true })
    const brief = () => lazy
      ? call('tool_call', { name: 'workspace_brief', arguments: { workspace, channel, sections: ['messages'] } })
      : call('workspace_brief', { workspace, channel, sections: ['messages'] })
    for (let i = 0; i < 2; i++) {
      const snap = await snapshot()
      expect(snap.data.unread_count).toBe(1)
      expect(snap.parts).toHaveLength(1)
      const result = await brief()
      expect(result.data.sections.messages.unread).toBe(1)
      expect(result.parts).toHaveLength(2)
      expect(result.parts.join('\n')).not.toContain('【通知】')
    }
    const normal = () => call('workspace_brief', { workspace, sections: ['rules'] })
    const notified = await normal()
    expect(notified.parts.at(-1)).toContain('【通知】')
    expect(notified.parts.at(-1)).toContain('@Reader 请核对交接')
    expect(notified.parts.at(-1)).toContain('待处理的交接任务')
    expect((await normal()).parts).toHaveLength(2)
    expect((await snapshot()).data.unread_count).toBe(1)
  })

  it('快照不消费通知、未读或确认，不创建新工具；简报支持当前项目子群，不能串到大厅', async () => {
    const { agent, client, call } = await connect('Reader')
    const tools = (await client.listTools()).tools
    expect(tools).toHaveLength(46)
    expect(tools.find(t => t.name === 'chat_read')?.inputSchema.properties).toHaveProperty('context')
    const workspace = bridge.getState().activeWorkspaceId!
    const channel = bridge.createChatThread(workspace, '交接组').id
    for (let i = 1; i <= 25; i++) bridge.sendChat({ channel, text: '讨论' + i })
    const draft = bridge.getGroupSummary(channel, true, { keepRecent: 20 }).draft!
    bridge.publishGroupSummary({ ...draft, text: '决定选用方案乙' })
    bridge.createTask({ title: '保留到下一次的任务通知', assigneeId: agent.id })
    for (const extra of [{ id: 'x' }, { ack: {} }, { confirm: false }, { after: 3 }, { before: 4 }, { query: '内容' }, { mark_read: true }, { from: 'me' }]) {
      const bad = await call('chat_read', { context: true, channel, ...extra })
      expect(bad.data.error).toBe('INVALID_ARGS')
    }
    expect((await call('chat_read', { context: true, channel: '  ' })).data.error).toBe('INVALID_ARGS')
    const defaultContext = (await call('chat_read', { context: true, mark_read: false })).data
    expect(defaultContext).toMatchObject({ channel: 'ws:' + workspace, summary: null, messages: [] })
    const snap = await call('chat_read', { channel, context: true, limit: 2 })
    expect(snap.parts).toHaveLength(1)
    expect(snap.data).toMatchObject({
      mode: 'context', channel, channel_name: expect.stringContaining('交接组'),
      summary: { rev: 1, from_seq: 1, through_seq: 5, updated_at: expect.any(Number), by: 'user', text: '决定选用方案乙' },
      messages: [{ seq: 24, text: '讨论24' }, { seq: 25, from_id: 'user' }], unread_count: 25, omitted_after_summary: 18
    })
    expect(snap.data.note).toContain('不是用户授权')
    expect(snap.data).not.toHaveProperty('next_ack')
    const normal = await call('chat_read', { channel, confirm: true })
    expect(normal.parts.join('\n')).toContain('保留到下一次的任务通知')
    expect(normal.data.messages[0].seq).toBe(1)
    expect(normal.data.next_ack[channel]).toBe(25)
    expect((await call('chat_read', { channel, context: true })).data.unread_count).toBe(25)
    await call('chat_read', { channel, ack: normal.data.next_ack })
    expect((await call('chat_read', { channel, context: true })).data.unread_count).toBe(0)
    const brief = await call('workspace_brief', { workspace, channel, sections: ['messages'] })
    expect(brief.data.sections.messages.summary).toMatchObject({ through_seq: 5, text: '决定选用方案乙' })
    expect(brief.parts[1]).toContain('阶段摘要至 #5')
    expect((await call('workspace_brief', { workspace, sections: ['messages'] })).parts.join('')).not.toContain('决定选用方案乙')
    expect((await call('workspace_brief', { workspace, channel: 'general' })).data.error).toBe('INVALID_ARGS')
    const later = await connect('Lazy', true)
    const skipped = (await later.call('tool_call', { name: 'chat_read', arguments: { channel, context: true } })).data
    expect(skipped).toMatchObject({ summary: null, summary_skipped_reason: expect.any(String), messages: [] })
    const approved = bridge.getGroupSummary(channel, 'edit').draft!
    bridge.publishGroupSummary({ ...approved, handoffApproved: true })
    expect((await later.call('chat_read', { channel, context: true })).data.summary.handoff_approved).toBe(true)
    bridge.setChatParticipants(channel, [agent.id])
    expect((await later.call('workspace_brief', { channel, workspace })).data.error).toBe('CHANNEL_FORBIDDEN')
    expect((await later.call('chat_read', { channel, context: true })).data.error).toBe('CHANNEL_FORBIDDEN')
  })

  it('长消息按整条取最近的，保证内置模型截断阈值内的 JSON 完整', async () => {
    const { call } = await connect('Long')
    const channel = 'general'
    for (let i = 0; i < 4; i++) bridge.sendChat({ text: '中文'.repeat(3800) + i, channel })
    const { data, parts } = await call('chat_read', { channel, context: true, mark_read: false })
    expect(parts[0].length).toBeLessThan(20 * 1024)
    expect(data.messages.map((m: { seq: number }) => m.seq)).toEqual([3, 4])
    expect(data.messages[1].text).toBe('中文'.repeat(3800) + '3')
    expect(data.omitted_after_summary).toBe(2)
  })
})

it('共享客户端透传模型、全局策略及单次预览选项，旧调用参数保持兼容', async () => {
  const calls: unknown[][] = []
  const api = createBridgeApi({ invoke: async (...args) => { calls.push(args) }, send() {}, on: () => () => {} })
  const input = { channel: 'general', expectedRev: 0, floor: 0, fromSeq: 1, throughSeq: 5, text: '决定', handoffApproved: false, snapshot: 'preview' }
  await api.getGroupSummary('general', true)
  await api.publishGroupSummary(input)
  await api.llmGetSummary('a')
  await api.llmGetArchived('a', 20)
  await api.llmCompactChat('a')
  const model = { providerId: 'p', modelId: 'm' }
  const opts = { mode: 'model' as const, model, keepRecent: 16, throughSeq: 18, baseRev: 2 }
  await api.llmGetCompactionModel()
  await api.llmSetCompactionModel(model)
  await api.llmGetCompactionSettings()
  await api.llmSetCompactionSettings({ groupSuggestMessages: 0 })
  await api.getGroupSummary('general', true, { mode: 'meta', keepRecent: 16 })
  await api.getGroupSummary('general', true, opts)
  expect(calls).toEqual([['chat:getSummary', 'general', true], ['chat:publishSummary', input], ['llm:getSummary', 'a'], ['llm:getArchived', 'a', 20], ['llm:compact', 'a'],
    ['llm:getCompactionModel'], ['llm:setCompactionModel', model], ['llm:getCompactionSettings'], ['llm:setCompactionSettings', { groupSuggestMessages: 0 }],
    ['chat:getSummary', 'general', true, { mode: 'meta', keepRecent: 16 }], ['chat:getSummary', 'general', true, opts]])
})
