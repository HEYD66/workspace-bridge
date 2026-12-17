import { describe, expect, it } from 'vitest'
import { liteOfToolTier, patchOfToolTier, TOOL_TIERS, toolTierOf } from '../src/renderer/src/lib/toolTier'

describe('工具范围四档和 Agent.lite / toolMode 的对应', () => {
  it('不设或 false 是全部工具，true 是只给文件和终端，chat 是只群聊；全部工具加 toolMode=lazy 是按需加载', () => {
    expect(toolTierOf({})).toBe('full')
    expect(toolTierOf({ lite: false })).toBe('full')
    expect(toolTierOf({ lite: true })).toBe('lite')
    expect(toolTierOf({ lite: 'chat' })).toBe('chat')
    expect(toolTierOf({ toolMode: 'lazy' })).toBe('lazy')
    // 按需加载只对全部工具起作用
    expect(toolTierOf({ lite: true, toolMode: 'lazy' })).toBe('lite')
    expect(toolTierOf({ lite: 'chat', toolMode: 'lazy' })).toBe('chat')
    expect(toolTierOf({ toolMode: 'other' })).toBe('full')
  })

  it('认不得的值按只群聊显示，和后台实际生效的一致，不当成全部工具', () => {
    expect(toolTierOf({ lite: 'readonly' as never })).toBe('chat')
    expect(toolTierOf({ lite: 'true' as never })).toBe('chat')
    expect(toolTierOf({ lite: null as never })).toBe('chat')
    expect(toolTierOf({ lite: 1 as never })).toBe('chat')
  })

  it('界面选的档位写回去再读出来是同一档', () => {
    expect(liteOfToolTier('full')).toBe(false)
    expect(liteOfToolTier('lite')).toBe(true)
    expect(liteOfToolTier('chat')).toBe('chat')
    expect(liteOfToolTier('lazy')).toBe(false)
    for (const t of TOOL_TIERS) expect(toolTierOf(patchOfToolTier(t.id))).toBe(t.id)
    expect(patchOfToolTier('full')).toEqual({ lite: false, toolMode: '' })
    expect(patchOfToolTier('lazy')).toEqual({ lite: false, toolMode: 'lazy' })
  })

  it('四档按 全部 / 按需加载 / 文件和终端 / 只群聊 排，只有全部工具不带小标', () => {
    expect(TOOL_TIERS.map((t) => t.id)).toEqual(['full', 'lazy', 'lite', 'chat'])
    for (const t of TOOL_TIERS) {
      expect(t.title.length).toBeGreaterThan(0)
      expect(t.text.length).toBeGreaterThan(0)
      // 一直看得见的那一行要短（详细的在 ⓘ 里），而且不能丢了「拿到几个工具」
      expect(t.text.length).toBeLessThanOrEqual(48)
      expect(t.more.length).toBeGreaterThan(0)
      if (t.id !== 'full') expect(t.text).toMatch(/只拿到 \d+ 个工具/)
      expect(t.chip !== '').toBe(t.id !== 'full')
    }
  })
})
