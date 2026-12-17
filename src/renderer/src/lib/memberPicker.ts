/** 有效候选项由调用方决定（工作区成员、活动缓存中的历史身份等）。 */
export function selectedMember<T extends { id: string }>(members: T[], id: string | null): T | undefined {
  return id === null ? undefined : members.find((member) => member.id === id)
}

/** 通过基线识别用户动过的选择；外部更新以成员 ID 为准，不因排序、改名或上下线产生冲突。 */
export interface MemberDraft {
  candidates: string[]
  base: string[]
  selected: string[]
  updated: boolean
}

export function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const ids = new Set(a)
  return b.every((id) => ids.has(id))
}

export function eligibleIds(candidates: string[], checked: string[]): string[] {
  const selected = new Set(checked)
  return candidates.filter((id) => selected.has(id))
}

export function syncMemberDraft(previous: MemberDraft | null, candidates: string[], checked: string[]): MemberDraft {
  const base = eligibleIds(candidates, checked)
  if (previous && sameIds(previous.candidates, candidates) && sameIds(previous.base, base)) return previous
  if (!previous || sameIds(previous.base, previous.selected)) return { candidates, base, selected: base, updated: false }

  const before = new Set(previous.base)
  const local = new Set(previous.selected)
  const latest = new Set(base)
  const selected = candidates.filter((id) => before.has(id) !== local.has(id) ? local.has(id) : latest.has(id))
  return { candidates, base, selected, updated: true }
}

/** 视口坐标，含软键盘或缩放导致的可见区偏移。优先右对齐，其次左对齐，最后平移。 */
export function placeMemberPicker(
  anchor: { left: number; right: number; bottom: number },
  viewport: { offsetLeft: number; offsetTop: number; width: number; height: number },
  width: number,
  fixedHeight: number
) {
  const x = viewport.offsetLeft + 8, y = viewport.offsetTop + 8
  const right = x + viewport.width - 16, bottom = y + viewport.height - 16
  const fitsRight = anchor.right - width >= x && anchor.right <= right
  const fitsLeft = anchor.left >= x && anchor.left + width <= right
  const side = fitsRight ? 'right' : fitsLeft ? 'left' : 'shift'
  const left = fitsRight ? anchor.right - width : fitsLeft ? anchor.left : Math.max(x, Math.min(anchor.right - width, right - width))
  const top = Math.max(y, Math.min(anchor.bottom + 4, bottom - fixedHeight - 96))
  return { side, left, top, maxHeight: Math.max(1, bottom - top), listHeight: Math.max(40, Math.min(256, bottom - top - fixedHeight)) }
}
