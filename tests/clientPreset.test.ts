// 身份的「客户端」选项（Agent.client）：预设套用的工具档、存取和清掉
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bridge } from '../src/core/bridge'
import { CLIENT_PRESETS, clientOf, presetOf } from '../src/renderer/src/lib/clientPreset'
import { patchOfToolTier, toolTierOf } from '../src/renderer/src/lib/toolTier'

describe('客户端预设', () => {
  it('Gemini 网页版和 Arena 都套用按需加载；认不得的值当未指定', () => {
    expect(CLIENT_PRESETS.map((p) => [p.id, p.tier])).toEqual([
      ['gemini-web', 'lazy'],
      ['arena', 'lazy']
    ])
    expect(clientOf({ client: 'gemini-web' })).toBe('gemini-web')
    expect(clientOf({ client: 'other' })).toBe('')
    expect(clientOf({})).toBe('')
    expect(presetOf('')).toBeUndefined()
    expect(toolTierOf(patchOfToolTier(presetOf('arena')!.tier))).toBe('lazy')
  })
})

describe('客户端存进配置', () => {
  let base: string
  let bridge: Bridge
  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-client-'))
    const ws = path.join(base, 'ws')
    fs.mkdirSync(ws, { recursive: true })
    bridge = new Bridge({ dataDir: path.join(base, 'data'), workspaceRoot: ws, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
  })
  afterEach(async () => {
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })

  it('选客户端连同工具档一起写；之后单独改工具档，客户端标签还在；清掉客户端不动工具档', async () => {
    const a = bridge.createAgent('G')
    const get = () => bridge.getState().agents.find((x) => x.id === a.id)!
    await bridge.updateAgent(a.id, { client: 'gemini-web', ...patchOfToolTier('lazy') })
    expect(get()).toMatchObject({ client: 'gemini-web', toolMode: 'lazy' })
    await bridge.updateAgent(a.id, patchOfToolTier('lite'))
    expect(get()).toMatchObject({ client: 'gemini-web', lite: true })
    expect(get().toolMode).toBeUndefined()
    await bridge.updateAgent(a.id, { client: '' })
    expect(get().client).toBeUndefined()
    expect(get().lite).toBe(true)
    // 重启后还在
    await bridge.updateAgent(a.id, { client: 'arena' })
    const raw = JSON.parse(fs.readFileSync(path.join(base, 'data', 'config.json'), 'utf8'))
    expect(raw.agents.find((x: { id: string }) => x.id === a.id).client).toBe('arena')
  })
})
