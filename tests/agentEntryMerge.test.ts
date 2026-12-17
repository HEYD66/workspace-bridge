// 合流（T-47 入场记录 × T-48 默认项目和值守）：建身份、改身份时入场记录写不成，这次动过的设置全部退回。
// 两边各自的用例在 chatEntry.test.ts 和 agentDefaultWorkspace.test.ts；这里只看两件事合在一起以后的那一处：
// createAgent 既带上默认项目、值守两项又初始化入场记录；updateAgent 失败回滚时把原来没有的字段也去掉。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bridge } from '../src/core/bridge'
import type { Agent } from '../src/core/types'

describe('合流：身份设置和入场记录一起成、一起退', () => {
  let base: string
  let dataDir: string
  let bridge: Bridge

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agent-rollback-'))
    dataDir = path.join(base, 'data')
    const wsRoot = path.join(base, 'ws-main')
    fs.mkdirSync(wsRoot, { recursive: true })
    bridge = new Bridge({ dataDir, workspaceRoot: wsRoot, port: 0, userSkillsDir: path.join(base, 'skills') })
    await bridge.start()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await bridge.stop()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })

  /** 入场记录（entries.json）落盘那一下失败 */
  const failEntries = (): { mockRestore(): void } => {
    const orig = fs.renameSync.bind(fs)
    return vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(newP).endsWith('entries.json')) throw new Error('EIO: simulated entries.json write failure')
      return orig(oldP, newP)
    })
  }
  const inState = (id: string): Agent | undefined => bridge.getState().agents.find((a) => a.id === id)
  const onDisk = (id: string): Record<string, unknown> | undefined => {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')) as { agents: Record<string, unknown>[] }
    return cfg.agents.find((a) => a.id === id)
  }
  const entries = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(dataDir, 'chat', 'entries.json'), 'utf8')) as Record<string, unknown>
  const SETTINGS = ['name', 'color', 'roleId', 'machineAccess', 'lite', 'defaultWorkspace', 'duty', 'dutyChannel'] as const
  const pick = (a: Record<string, unknown> | undefined): Record<string, unknown> => Object.fromEntries(SETTINGS.map((k) => [k, a?.[k]]))

  it('新建：带上默认项目和值守两项，同时有入场记录', () => {
    const a = bridge.createAgent('Both', undefined, false, { defaultWorkspace: 'none', duty: true })
    expect(a.defaultWorkspace).toBe('none')
    expect(a.duty).toBe(true)
    expect(onDisk(a.id)).toMatchObject({ defaultWorkspace: 'none', duty: true })
    // 入场记录按身份记：有它的一项，说明不是「没有记录的老身份」
    expect(Object.keys(entries())).toContain(a.id)
  })

  it('新建：默认项目没通过检查，什么都不建，入场记录也不动', () => {
    const before = fs.existsSync(path.join(dataDir, 'chat', 'entries.json')) ? fs.readFileSync(path.join(dataDir, 'chat', 'entries.json'), 'utf8') : ''
    const n = bridge.getState().agents.length
    expect(() => bridge.createAgent('Bad', undefined, false, { defaultWorkspace: 'no-such-workspace' })).toThrow(/默认项目/)
    expect(bridge.getState().agents.length).toBe(n)
    const after = fs.existsSync(path.join(dataDir, 'chat', 'entries.json')) ? fs.readFileSync(path.join(dataDir, 'chat', 'entries.json'), 'utf8') : ''
    expect(after).toBe(before)
  })

  it('新建：入场记录写不成，带着默认项目和值守的身份也不留', () => {
    const n = bridge.getState().agents.length
    const spy = failEntries()
    expect(() => bridge.createAgent('Half', undefined, false, { defaultWorkspace: 'none', duty: true })).toThrow(/entries\.json|EIO/)
    spy.mockRestore()
    expect(bridge.getState().agents.length).toBe(n)
    expect(bridge.getState().agents.some((a) => a.name === 'Half')).toBe(false)
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')) as { agents: { name: string }[] }
    expect(cfg.agents.some((a) => a.name === 'Half')).toBe(false)
  })

  it('改：开「整台电脑」时入场记录写不成，这次改的字段全部退回，原来没有的字段不留', async () => {
    // 原来：没开整台电脑、没职位、完整工具、没有默认项目设置（老身份的样子）、没开值守
    const a = bridge.createAgent('Plain')
    const was = pick(onDisk(a.id))
    expect(was.machineAccess).toBeUndefined()
    expect(was.defaultWorkspace).toBeUndefined()
    const spy = failEntries()
    await expect(bridge.updateAgent(a.id, { name: 'Renamed', machineAccess: true, lite: true, defaultWorkspace: 'none', duty: true })).rejects.toThrow(/entries\.json|EIO/)
    spy.mockRestore()
    expect(pick(inState(a.id) as unknown as Record<string, unknown>)).toEqual(was)
    expect(pick(onDisk(a.id))).toEqual(was)
    // 没有半套：磁盘上这几个键根本不存在，不是写成了 false 或空字符串
    const raw = onDisk(a.id) ?? {}
    for (const k of ['machineAccess', 'lite', 'defaultWorkspace', 'duty', 'dutyChannel']) expect(k in raw).toBe(false)
  })

  it('改：原来设了默认项目和值守的身份，失败后还是原来那几项', async () => {
    const a = bridge.createAgent('Set', undefined, false, { defaultWorkspace: 'none', duty: true })
    const was = pick(onDisk(a.id))
    const spy = failEntries()
    // 一次改里把默认项目去掉、值守关掉，同时开整台电脑
    await expect(bridge.updateAgent(a.id, { machineAccess: true, defaultWorkspace: '', duty: false })).rejects.toThrow(/entries\.json|EIO/)
    spy.mockRestore()
    expect(pick(onDisk(a.id))).toEqual(was)
    expect(onDisk(a.id)).toMatchObject({ defaultWorkspace: 'none', duty: true })
  })

  it('改：不出错时照常生效（开整台电脑、改默认项目一起改）', async () => {
    const a = bridge.createAgent('Ok')
    const r = await bridge.updateAgent(a.id, { machineAccess: true, defaultWorkspace: 'none', duty: true })
    expect(r).toMatchObject({ machineAccess: true, defaultWorkspace: 'none', duty: true })
    expect(onDisk(a.id)).toMatchObject({ machineAccess: true, defaultWorkspace: 'none', duty: true })
  })
})
