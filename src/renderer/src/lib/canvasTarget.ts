// 点系统通知跳到画布上哪张卡片（T-19）。纯计算。入口在 App.tsx 的 onNavigateRequest：它把通知带来的 id 原样放进导航，
// 画布页（views/CanvasView.tsx）拿到后按下面的办法找卡片、飞过去，找不到就说一句原因。
//
// 通知带过来的是「事情所在的项目 + AI 的 id」。画布上每个 AI 只有一张卡，放在它归属的项目框里（canvasBoard 的 homeOf），
// 所以不能拿「AI@事情所在的项目」当卡片 key：AI 归 A、在 B 的任务里提问时，那张卡在 A 框里。要按 AI 的 id 在画着的图里找
import { buildBoard, type Board, type BoardInput } from './canvasBoard'

export type CardLookup =
  | { found: true; key: string; groupId?: string }
  /** revoked：这个身份已经不在成员里；archived：卡片被收纳了；hidden：离线，而画布设了不画离线的 */
  | { found: false; reason: 'revoked' | 'archived' | 'hidden'; name?: string }

/**
 * 这个 AI 现在画在画布上的那张卡片；没画就说为什么。
 * board 给画布正画着的那张图（画布页里是 boardRef.current），agents 给现在的成员列表（state.agents）
 */
export function pickAgentCard(board: Pick<Board, 'cards' | 'archived'>, agents: readonly { id: string; name: string }[], agentId: string): CardLookup {
  const agent = agents.find((a) => a.id === agentId)
  if (!agent) return { found: false, reason: 'revoked' }
  const card = board.cards.find((c) => c.kind === 'agent' && c.id === agentId)
  if (card) return { found: true, key: card.key, groupId: card.groupId }
  if (board.archived.some((a) => a.id === agentId)) return { found: false, reason: 'archived', name: agent.name }
  return { found: false, reason: 'hidden', name: agent.name }
}

/** 同上，从拼图的输入算起（测试和没有现成图的地方用） */
export function locateAgentCard(input: BoardInput, agentId: string): CardLookup {
  return pickAgentCard(buildBoard(input), input.agents, agentId)
}

/** 找不到卡片时给用户的一句话 */
export function missingCardText(miss: Extract<CardLookup, { found: false }>): string {
  if (miss.reason === 'revoked') return '发这条通知的 AI 已经不在成员里了（被吊销或删除），画布上没有它的卡片。'
  if (miss.reason === 'archived') return `「${miss.name ?? '这个 AI'}」的卡片现在收纳着，不在画布上；那件事可能已经处理过了。`
  return `「${miss.name ?? '这个 AI'}」现在离线，画布设了不画离线的 AI，所以没有它的卡片；那件事可能已经处理过了。`
}
