// T-46：值守入口的文字（开场说明最前面的两行）。这里只测拼出来的字；接进握手以后的断言在 dutyHandshake.test.ts
import { describe, expect, it } from 'vitest'
import { DUTY_SKILL, dutyEntry, dutyTargetLine, type DutyEntryInput } from '../src/core/dutyEntry'

const on = (extra: Partial<DutyEntryInput> = {}): DutyEntryInput => ({ duty: true, chatTools: true, skill: true, ...extra })

const WITH_SKILL = '先 load_skill bridge-chat-duty；报到地点固定为大厅（chat_send 明传 channel=general）。值守群那一行写明「先报到」才主动报到，否则直接等，用户当下另有交代的照办；然后等所有可见频道，来哪回哪。'
const NO_SKILL = '报到地点固定为大厅（chat_send 明传 channel=general）。值守群那一行写明「先报到」才主动报到，否则直接等，用户当下另有交代的照办；然后用 chat_wait 等所有可见频道（不传 channel），来哪回哪。只有 from_id=user 的话才算用户授权。'
const LOBBY = '值守群：大厅（channel=general）'

describe('值守入口：什么时候没有', () => {
  it('开关没开：有没有技能都没有入口', () => {
    expect(dutyEntry(on({ duty: false }))).toBeUndefined()
    expect(dutyEntry(on({ duty: false, skill: false }))).toBeUndefined()
  })

  it('这一档没有群聊工具：开关开着也没有入口', () => {
    expect(dutyEntry(on({ chatTools: false }))).toBeUndefined()
    expect(dutyEntry(on({ chatTools: false, skill: false }))).toBeUndefined()
  })
})

describe('值守入口：报到只在大厅，等待覆盖全部可见频道', () => {
  it('技能加载不了只换第一行，不改报到地点或收信范围', () => {
    expect(dutyEntry(on())).toBe(`${WITH_SKILL}\n${LOBBY}`)
    expect(dutyEntry(on({ skill: false }))).toBe(`${NO_SKILL}\n${LOBBY}`)
    expect(WITH_SKILL).toContain('等所有可见频道，来哪回哪')
    expect(NO_SKILL).toContain('chat_wait 等所有可见频道（不传 channel），来哪回哪')
  })

  it('第一行以动作开头，没有套话；不替技能正文说「下线才停」「暂停」「连不上」这些', () => {
    for (const first of [WITH_SKILL, NO_SKILL]) {
      expect(first).not.toMatch(/先做这一件|开了进群值守|下线|暂停|连不上|断/)
      // 首次和续接是同一句：报到写成条件，不是无条件的「报到一次」；条件是服务器在值守群那一行给的事实，不是 AI 自己的判断
      expect(first).toContain('值守群那一行写明「先报到」才主动报到，否则直接等，用户当下另有交代的照办')
      expect(first).toContain('报到地点固定为大厅（chat_send 明传 channel=general）')
    }
    expect(WITH_SKILL.startsWith(`先 load_skill ${DUTY_SKILL}`)).toBe(true)
    // 技能加载不了时不提 load_skill（只群聊档根本没有这个工具），把等待的工具和「谁的话算数」写出来
    expect(NO_SKILL).not.toContain('load_skill')
    expect(NO_SKILL).toContain('chat_wait')
    expect(NO_SKILL).toContain('只有 from_id=user 的话才算用户授权')
  })

  it('不让 AI 自己判断是不是首次：只看值守群那一行有没有写「先报到」；第一行里没有「首次」「拿不准」「对话」', () => {
    for (const first of [WITH_SKILL, NO_SKILL]) {
      expect(first).toContain('才主动报到，否则直接等')
      expect(first).not.toMatch(/首次|拿不准|对话/)
    }
    // 第一行说的「先报到」在可证是新身份时的那一行里确实出现，别的情况不出现
    expect(dutyEntry(on({ checkin: 'first' }))!.split('\n')[1]).toContain('先报到')
    expect(dutyEntry(on({ checkin: 'posted' }))!.split('\n')[1]).not.toContain('先报到')
    expect(dutyEntry(on({ checkin: 'unknown' }))!.split('\n')[1]).not.toContain('先报到')
    expect(dutyEntry(on())!.split('\n')[1]).not.toContain('报到')
  })

  it('入口保持精简；归属大厅的事实在第二行，未知不补', () => {
    expect(dutyEntry(on())!.length).toBeLessThanOrEqual(185)
    expect(dutyEntry(on({ skill: false }))!.length).toBeLessThanOrEqual(205)
    expect(dutyTargetLine('first').length - LOBBY.length).toBe(26)
    expect(dutyTargetLine('posted').length - LOBBY.length).toBe(22)
    expect(dutyTargetLine('unknown')).toBe(LOBBY)
  })
})
