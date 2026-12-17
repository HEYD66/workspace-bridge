/**
 * 「新建群聊 / 另起一个群」的弹窗：侧栏的加号、项目菜单、群聊头上的按钮都从这里叫它出来。
 * 框本身是 App 里挂着的 NewGroupChatDialog，这里只负责叫它
 */
export interface NewGroupChatRequest {
  /** 建在哪个项目（工作区）里 */
  workspaceId: string
  /** 打开时默认勾谁：照这个群现在参与的 AI 来。不给就照项目的主群聊 */
  base?: string
  /**
   * 「另起一个群」：接着这个群往下聊（默认勾的也照它）。
   * 弹窗里多出「第一条消息」和「建好后归档这个群」
   */
  from?: string
  /** 建成之后调用，参数是新群的频道 id */
  onCreated?: (channel: string) => void
}

type Listener = (r: NewGroupChatRequest) => void
let listener: Listener | null = null

/** NewGroupChatDialog 挂上时登记；返回取消登记的函数 */
export function onNewGroupChat(l: Listener): () => void {
  listener = l
  return () => {
    if (listener === l) listener = null
  }
}

/** 打开弹窗。返回 false 是弹窗没挂上（远端页面的旧版本等），调用方自己兜底 */
export function openNewGroupChat(r: NewGroupChatRequest): boolean {
  if (!listener) return false
  listener(r)
  return true
}

/** 没填群名时用的名字：「群聊 月-日 时:分」 */
export function autoGroupTitle(now = new Date()): string {
  const p2 = (n: number): string => String(n).padStart(2, '0')
  return `群聊 ${now.getMonth() + 1}-${now.getDate()} ${p2(now.getHours())}:${p2(now.getMinutes())}`
}

/** 「另起」时给新群起的名字：原名后面接序号，「界面走查」→「界面走查 2」→「界面走查 3」 */
export function nextGroupTitle(title: string): string {
  const t = title.trim()
  const m = /^(.*?)\s*(\d{1,4})$/.exec(t)
  if (m && m[1]) return `${m[1]} ${Number(m[2]) + 1}`
  return `${t || '群聊'} 2`
}
