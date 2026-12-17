// 首次报到的依据（T-46）：握手时服务器只说它确实知道的事，不替 AI 猜，也不翻群聊记录。
//
// 为什么要有：光靠文字，AI 分不出两种情况——全新的身份，和老身份换了一个网页对话。让它自己判断「是不是首次」，
// 要么老身份每换一个对话报到一次，要么真正新的身份也不报到。所以入口第一行不让它判断，只让它看值守群那一行：
// 服务器在那一行给一句事实，三种：
//   first    可证是新的：这个身份从建的那一刻起就在记，在值守群还没有成功的公开发言，而且首次提示还没给过别的连接
//   posted   有可靠记录：这个身份在值守群成功公开发过言（换了对话、丢了回执都一样）
//   unknown  其余：老身份、记录不全、恢复时确定不了、别的连接已经领了首次提示
// 只有 first 那一句里有「先报到」；posted 和 unknown 时 AI 直接等，不报到。
//
// 这个文件只管两件事：怎么把「存储知道的事实」变成「这条连接该看到哪一句」，以及同一个身份的两条主连接同时来时只让一条领到首次提示。
// 事实本身（PostFact）由聊天存储给，不在这里算；这里没有持久状态
//
// 首次提示被谁占着（CheckinClaims）：调过工具的连接一直占着，不设时限；从领到起一个工具都没调过、而且已经领了超过 3 秒的，
// 当它是被扔下的探测连接，新的主连接可以把提示领过去。
// 为什么：实测里新 AI 先用脚本试连了两次（只 initialize / tools/list，不调工具，也不发 DELETE 关会话），第一条空连接把提示领走、
// 一直挂着不关，真正干活的那条握手里就没有「先报到」，新 AI 照规矩没报到。3 秒内同时来的两条照旧只给一条
/**
 * 聊天存储对「这个身份在这个频道公开发过言吗」的回答：
 *   posted   有：至少一条这个身份发的、已经成功写下来的公开消息（不是私聊、不是回执、不是任务线里自动记的事件；从副连接发的也算）
 *   none     可证没有：这个身份从创建起就在记，这个频道从那时到现在都在记录范围里，一条都没有
 *   unknown  不知道：老身份、中途有一段没记（回退过旧版）、写到一半断过还没核对完……凡是不能证明的都归这里
 * 存储必须保证：消息写成功了而记录没跟上时，回答不能是 none
 */
export type PostFact = 'posted' | 'none' | 'unknown'

/** 握手里说哪一句 */
export type CheckinState = 'first' | 'posted' | 'unknown'

/** 聊天存储要给的那一个方法（由拥有聊天存储的人实现）；只查现成的记录，不扫消息 */
export interface PostFactSource {
  publicPostFact(memberId: string, channel: string): PostFact
}

/** x 上有 publicPostFact 方法就当成事实来源用；没有（存储还没接上）返回 undefined，握手按 unknown 走 */
export function asPostFactSource(x: unknown): PostFactSource | undefined {
  return x && typeof (x as Partial<PostFactSource>).publicPostFact === 'function' ? (x as PostFactSource) : undefined
}

/**
 * 一条连接（HTTP 会话对象本身）。
 * closed：这条连接已经关了，它领的首次提示可以让给后来的连接。
 * id：握手完成后的会话 id。revived：这条连接是用原来的会话 id 原地接上的（值就是那个 id）——还是原来那个对话，客户端不会重新读开场说明
 * used：这条连接调过工具（收到过 tools/call，HTTP 层记）。调过工具的才算真在用，领着的提示一直归它
 */
export interface CheckinHolder {
  closed?: boolean
  id?: string
  revived?: string
  used?: boolean
}

/** 领了提示、一个工具都没调过的连接，过了这么久就当是被扔下的探测连接，提示可以让给新来的主连接 */
export const CHECKIN_IDLE_MS = 3_000

interface Claim {
  holder: CheckinHolder
  /** 领到的时间 */
  at: number
  /** 原地接上的连接从原来那个对话接过来的：原来那个对话调过工具 */
  used: boolean
}

/**
 * 首次提示给了谁，只在内存里。同一个身份、同一个群，同时只有一条还开着、真在用的主连接领着。
 * 调过工具的连接不设时限：领了的连接一直不说话，不代表它没发；能不能再给别人只看领的那条关了没有，和存储里的事实。
 * 一个工具都没调过、领到已经超过 3 秒的连接可以被新的主连接顶替：实测里新 AI 先拿脚本试连、只握手不调工具也不关会话，
 * 这条空连接要是一直占着，后来真正干活的对话就看不到「先报到」。3 秒内同时来的两条握手照旧只给一条。
 * 工作台重启后这里是空的：存储说没发过就重新提示，说发过就不提示，说不知道就不提示
 */
export class CheckinClaims {
  private readonly held = new Map<string, Claim>()

  /** now：取当前时间（毫秒），测试可以换成假的钟 */
  constructor(private readonly now: () => number = Date.now) {}

  private static key(agentId: string, channel: string): string {
    return `${agentId}\n${channel}`
  }

  /** 领着的这一项能不能让给新连接：那条关了，或者它一个工具都没调过、领了超过 3 秒 */
  private free(c: Claim): boolean {
    if (c.holder.closed === true) return true
    return c.holder.used !== true && !c.used && this.now() - c.at > CHECKIN_IDLE_MS
  }

  /**
   * holder 来领。新连接：没人领着、领的那条已经关了、领的那条没调过工具且领了超过 3 秒、或者本来就是它领的，返回 true。
   * 原地接上的连接看不到开场说明，不给它新的提示；它只能把自己关掉前领的那一项接着拿住（这期间没被别的连接领走的话），
   * 这样同一个对话空闲断开又回来，后来的连接不会再领到一次；原来那个对话调过工具的，接上后也照样算调过
   */
  take(agentId: string, channel: string, holder: CheckinHolder): boolean {
    const k = CheckinClaims.key(agentId, channel)
    const cur = this.held.get(k)
    if (cur?.holder === holder) return true
    if (holder.revived !== undefined) {
      const h = cur?.holder
      if (!cur || !h || h.closed !== true || h.id === undefined || (h.id !== holder.revived && h.revived !== holder.revived)) return false
      this.held.set(k, { holder, at: this.now(), used: cur.used || h.used === true })
      return true
    }
    if (cur && !this.free(cur)) return false
    this.held.set(k, { holder, at: this.now(), used: false })
    return true
  }

  /**
   * 只看不领：一条新的主连接现在来领，能不能领到。团队页「看它连上时收到什么」的预览用，
   * 不改任何占位（预览不能把真正新人的「先报到」提示领走）
   */
  peek(agentId: string, channel: string): boolean {
    const cur = this.held.get(CheckinClaims.key(agentId, channel))
    return !cur || this.free(cur)
  }

  /** 存储里已经有发言记录了：不用再占着 */
  settle(agentId: string, channel: string): void {
    this.held.delete(CheckinClaims.key(agentId, channel))
  }

  /** 吊销身份时清掉它的 */
  forget(agentId: string): void {
    for (const k of [...this.held.keys()]) if (k.startsWith(`${agentId}\n`)) this.held.delete(k)
  }

  /** 测试和排查用：现在占着几项 */
  size(): number {
    return this.held.size
  }
}

export interface ResolveCheckinInput {
  /** 取事实；抛错按 unknown */
  fact: () => PostFact
  /** 副连接（握手时报了读者名的）：从不领首次提示 */
  reader: boolean
  /** 去领首次提示；返回 false 表示别的连接领着（或者这是一条原地接上的连接，原来没领过） */
  take: () => boolean
  /** 已有发言记录时放掉占位 */
  settle?: () => void
}

/** 这条连接该看到哪一句。任何一步出错都是 unknown：握手不能因为这个失败，也不能因为出错就催着报到 */
export function resolveCheckin(input: ResolveCheckinInput): CheckinState {
  try {
    const fact = input.fact()
    if (fact === 'posted') {
      input.settle?.()
      return 'posted'
    }
    if (fact !== 'none' || input.reader) return 'unknown'
    return input.take() ? 'first' : 'unknown'
  } catch (e) {
    console.warn(`[duty] 取首次报到的依据失败：${(e as Error).message}`)
    return 'unknown'
  }
}
