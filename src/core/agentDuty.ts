import { CHAT_CHANNEL } from './chat'

/** T-51：是否开值守决定有没有报到目标；默认项目、群名单和历史预设不决定报到地点。 */
export function dutyTarget(agent: { duty?: boolean } | undefined): typeof CHAT_CHANNEL | undefined {
  return agent?.duty === true ? CHAT_CHANNEL : undefined
}

/** 只识别旧配置的标记；不取旧群的信息，也不把它作为报到地点。 */
export function hasLegacyDutyPreset(agent: { dutyChannel?: string } | undefined): boolean {
  const old = agent?.dutyChannel?.trim()
  return !!old && old !== CHAT_CHANNEL
}
