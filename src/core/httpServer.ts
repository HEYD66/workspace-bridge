import http from 'node:http'
import crypto from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { OAuthServer } from './oauth'
import type { Agent } from './types'

const MAX_BODY_BYTES = 16 * 1024 * 1024
const SESSION_IDLE_MS = 30 * 60 * 1000
/** 握手后一个工具都没调过的空连接（AI 试连时留下的），这么久没有请求就关；调过工具的照旧按 SESSION_IDLE_MS */
const UNUSED_SESSION_IDLE_MS = 5 * 60 * 1000
/** 关会话之前，等它上面正在处理的请求把结果写回去，最多等这么久（被叫醒的 chat_wait 几毫秒就写完，别的不等它） */
const INFLIGHT_DRAIN_MS = 300
/** 工作台发出的会话 id 都是 crypto.randomUUID()；自动接上只认这个格式 */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SessionInfo {
  id: string
  agentId: string
  clientName?: string
  createdAt: number
  lastSeen: number
  /** 副连接握手时报的读者名（?reader= 或 X-WB-Reader）；没报的是主连接 */
  reader?: string
  /** 最近一次调工具的时间（tools/call 开始和结束时都记，长等待结束时也算刚用过）；没调过工具没有这项 */
  lastToolAt?: number
  /** 握手时请求头 X-WB-Tool-Budget 给的工具列表字节上限（本机代理 Antigravity 用） */
  toolBudget?: number
  /** 握手时带了 X-WB-Acp: 1：工作台在本机拉起的编程代理开的连接（一个代理每条任务线一个会话、一条连接） */
  acp?: boolean
}

/** 握手时的请求头 X-WB-Tool-Budget：整份工具列表最多多少字节，给工具定义总量有上限、超了会悄悄丢工具的客户端（Antigravity）用。不在 800–1000000 之间的不认 */
export function toolBudgetOf(req: http.IncomingMessage): number | undefined {
  const hdr = req.headers['x-wb-tool-budget']
  const n = Number(Array.isArray(hdr) ? hdr[0] : hdr)
  return Number.isInteger(n) && n >= 800 && n <= 1_000_000 ? n : undefined
}

/** 握手时带了请求头 X-WB-Acp: 1：工作台在本机拉起的编程代理（acp.ts）开的连接。只用来不把同一个代理的几条连接当成「别人也在用这个身份」，不改权限 */
export function isAcpClient(req: http.IncomingMessage): boolean {
  const hdr = req.headers['x-wb-acp']
  return (Array.isArray(hdr) ? hdr[0] : hdr) === '1'
}

/** 读者名：字母、数字、- 和 _，最长 24。和 chat.ts 的 CHAT_READER_RE 一致 */
const READER_RE = /^[A-Za-z0-9_-]{1,24}$/

interface Session extends SessionInfo {
  /** 开场说明的占位跟着这个连接对象；从连接表退役时就交出，而不是等传输层排空。used：这条连接调过工具（见 dutyCheckin.ts） */
  holder: { closed?: boolean; used?: boolean }
  transport: StreamableHTTPServerTransport
  server: McpServer
}

/** 关掉的会话留个底：谁的、为什么关、能不能自动接上 */
interface ClosedSession {
  agentId: string
  reason?: string
  clientName?: string
  toolBudget?: number
  acp?: boolean
  /** false：用户在工作台手动断开的，不自动接上 */
  revivable: boolean
}

/** SDK 内部的 Web 标准传输层：只用它的 handleRequest 在服务端补一次握手 */
interface WebTransportLike {
  handleRequest(req: Request, opts?: { parsedBody?: unknown }): Promise<Response>
}

export interface HttpServerOptions {
  host: string
  port: number
  agents: () => Agent[]
  /** 为某个 AI 新建一个 MCP 会话；session.reader 是副连接报的读者名 */
  /** session.id 握手完成后才填上（建服务端时会话 id 还没生成），用的时候现取 */
  createServer: (agentId: string, session?: { reader?: string; id?: string; http?: boolean; revived?: string; closed?: boolean; toolBudget?: number }) => McpServer
  onSessionsChanged?: () => void
  /** 除本机外额外允许的 Host 头（局域网 IP、隧道域名），不带端口 */
  extraAllowedHosts?: () => string[]
  /** 隧道域名：经 cloudflared 进来的请求对外是 https，元数据里的地址要用 https */
  publicHosts?: () => string[]
  /**
   * 公网隧道是否开着（启动中或运行中）。开着时 /mcp/<token> 路径令牌只接受本机地址直连，
   * 经隧道（隧道域名、带 Cloudflare 转发头）或局域网进来的一律 401，只能用 Bearer 头或 OAuth
   */
  tunnelActive?: () => boolean
  /** OAuth 授权服务；不给就只接受静态 token */
  oauth?: OAuthServer
  /**
   * 链接直连模式（和 ShunCode 一样「有链接就行」）：返回 true 时
   * - 不提供任何 OAuth 端点（/.well-known/* 返回 404），401 也不带 resource_metadata，
   *   客户端探测不到 OAuth，就不会弹登录卡片
   * - /mcp/<token> 路径令牌在本机、局域网、公网隧道都接受（token 是 192 位随机数，不可猜）
   * - 不接受 OAuth access token
   * 不给或返回 false 时保持原来的 OAuth 行为
   */
  linkMode?: () => boolean
  /** 测试用时钟：会话的 lastSeen / lastToolAt 和空闲清理都按它算，默认 Date.now */
  now?: () => number
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest()

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1']

export const PATH_TOKEN_REJECTED_MESSAGE =
  '公网隧道开着时不接受写在地址路径里的 token（/mcp/<token>），请改用 Authorization: Bearer 请求头或 OAuth；本机地址（127.0.0.1、localhost）直连不受影响'

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}

function rpcError(res: http.ServerResponse, status: number, message: string, headers?: Record<string, string>, data?: Record<string, unknown>) {
  sendJson(res, status, { jsonrpc: '2.0', error: { code: -32000, message, ...(data ? { data } : {}) }, id: null }, headers)
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** 这次 POST（可能是一批）里有没有调工具的请求 */
function callsTool(body: unknown): boolean {
  return (Array.isArray(body) ? body : [body]).some((m) => !!m && typeof m === 'object' && (m as { method?: unknown }).method === 'tools/call')
}

interface InflightRequest {
  res: http.ServerResponse
  /** 这次 POST 里带 id 的请求（一般就一个） */
  ids: (string | number)[]
}

export class McpHttpServer {
  private server: http.Server | null = null
  /** 停机排空期间不再接新调用，也不自动复活刚退役的会话。 */
  private stopping = false
  private sessions = new Map<string, Session>()
  /** 最近被工作台关掉的会话：手动断开的再用旧会话请求时告诉它为什么；其余的自动接上，并且不许别的身份接走 */
  private closedSessions = new Map<string, ClosedSession>()
  /** 正在自动接上的会话：同一个旧 id 并发来几个请求只重建一次 */
  private reviving = new Map<string, Promise<boolean>>()
  /**
   * 每个会话正在处理、结果还没写回去的请求（带 id 的才算，通知没有结果）。
   * 会话被工作台关掉以后，SDK 不会再给这些请求回任何东西，连接也不断：对方只能干等到自己超时（chat_wait 这种长等待尤其明显）。
   * 所以关会话时先等它们写完，写不完的当场给一个明确的报错（见 closeSessions）
   */
  // 同一个会话 id 可以原地续接；收尾只管旧实例，不能动继任实例上的等待。
  private inflight = new WeakMap<Session, Set<InflightRequest>>()
  /** 有请求结束了：叫等着「都写完」的人再看一眼 */
  private inflightWaiters = new Set<() => void>()
  private sweepTimer: NodeJS.Timeout | null = null

  constructor(private readonly opts: HttpServerOptions) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now()
  }

  get port(): number {
    return (this.server?.address() as AddressInfo | null)?.port ?? this.opts.port
  }

  listSessions(): SessionInfo[] {
    return [...this.sessions.values()].map(({ transport: _t, server: _s, holder: _h, ...info }) => info)
  }

  async start(): Promise<void> {
    this.stopping = false
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) rpcError(res, (err as { status?: number }).status ?? 500, (err as Error).message)
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.opts.port, this.opts.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    this.sweepTimer = setInterval(() => void this.sweepIdle(), 60_000)
    this.sweepTimer.unref()
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    await this.closeSessions(() => true)
    const s = this.server
    this.server = null
    if (s) {
      s.closeAllConnections()
      await new Promise<void>((r) => s.close(() => r()))
    }
  }

  /**
   * 吊销身份、增删工作区、空闲超时、用户断开时调用。
   * revivable（默认 true）的会话，客户端拿旧 id 再来请求时服务端原地用同一个 id 重建（见 revive），
   * 不会重新握手的客户端也接得上；revivable=false 的收到 404（带 reason 说明原因），只能重新握手
   */
  async closeSessions(filter: (s: SessionInfo) => boolean, reason?: string, opts: { revivable?: boolean } = {}): Promise<void> {
    const targets = [...this.sessions.values()].filter(filter)
    // 先同步退役整批旧实例。此刻起，新调用只走原有的重新鉴权/续接逻辑，而不是进旧实例。
    for (const s of targets) {
      s.holder.closed = true
      this.sessions.delete(s.id)
      this.closedSessions.delete(s.id)
      this.closedSessions.set(s.id, {
        agentId: s.agentId,
        ...(reason ? { reason } : {}),
        ...(s.clientName ? { clientName: s.clientName } : {}),
        ...(s.toolBudget ? { toolBudget: s.toolBudget } : {}),
        ...(s.acp ? { acp: true } : {}),
        revivable: opts.revivable !== false
      })
      // 只留最近 500 个
      while (this.closedSessions.size > 500) this.closedSessions.delete(this.closedSessions.keys().next().value!)
    }
    // 配置变动已叫醒主连接上的等待；给旧实例已受理的请求一小会儿把结果写完。
    await this.drainInflight(targets, INFLIGHT_DRAIN_MS)
    for (const s of targets) {
      await s.transport.close().catch(() => {})
      await s.server.close().catch(() => {})
      // 到这里还没结束的请求，结果已经送不出去了：当场回一个报错，不留悬着的请求
      this.failInflight(s, reason, opts.revivable !== false && !this.stopping)
    }
    if (targets.length) this.opts.onSessionsChanged?.()
  }

  /** 记下这个会话上一个正在处理的请求；它的回应写完（或连接断了）就划掉 */
  private trackInflight(session: Session, res: http.ServerResponse, body: unknown): void {
    const ids = (Array.isArray(body) ? body : [body])
      .map((m) => (m && typeof m === 'object' && 'method' in m ? (m as { id?: unknown }).id : undefined))
      .filter((x): x is string | number => typeof x === 'string' || typeof x === 'number')
    if (!ids.length) return
    const item: InflightRequest = { res, ids }
    let set = this.inflight.get(session)
    if (!set) {
      set = new Set()
      this.inflight.set(session, set)
    }
    set.add(item)
    const mine = set
    res.once('close', () => {
      mine.delete(item)
      if (!mine.size && this.inflight.get(session) === mine) this.inflight.delete(session)
      for (const w of [...this.inflightWaiters]) w()
    })
  }

  /** 等这些会话上正在处理的请求都写完，最多等 ms 毫秒 */
  private drainInflight(sessions: Session[], ms: number): Promise<void> {
    const busy = (): boolean => sessions.some((s) => (this.inflight.get(s)?.size ?? 0) > 0)
    if (!busy()) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.inflightWaiters.delete(check)
        resolve()
      }
      const check = (): void => {
        if (!busy()) done()
      }
      const timer = setTimeout(done, ms)
      this.inflightWaiters.add(check)
    })
  }

  /** 会话已经关了，它上面还没结束的请求一律回报错（JSON-RPC 错误，带原来的请求 id），回不了的直接断开连接 */
  private failInflight(session: Session, reason: string | undefined, revivable: boolean): void {
    const set = this.inflight.get(session)
    if (!set) return
    this.inflight.delete(session)
    const message =
      `这次调用被打断：${reason ?? '工作台关闭了这条会话'}。` +
      (revivable ? '可沿用原会话 id；读取或等待可直接重试。发消息、写文件、执行命令等可能已生效，先核对结果，不要自动重发。' : '请先确认上次调用是否已生效。')
    const errorOf = (id: string | number): unknown => ({ jsonrpc: '2.0', id, error: { code: -32000, message, data: { code: 'SESSION_RESET', ...(reason ? { reason } : {}) } } })
    for (const { res, ids } of set) {
      if (res.writableEnded || res.destroyed) continue
      try {
        if (res.headersSent) res.destroy()
        else sendJson(res, 200, ids.length === 1 ? errorOf(ids[0]) : ids.map(errorOf))
      } catch {
        try {
          res.destroy()
        } catch {
          // 连接已经没了
        }
      }
    }
  }

  /**
   * 定时清理（每分钟一次；测试直接调）：
   * - 握手后一个工具都没调过、5 分钟没有请求的空连接先关（AI 试连常留下只握手不关的连接，团队页上一个 AI 挂好几个会话）
   * - 其余的 30 分钟没有请求才关
   * 两种都能原地接上（revive）；关掉时 holder.closed 会设上，首次报到提示照常让出来
   */
  sweepIdle(): Promise<void> {
    const now = this.now()
    const unused = new Set([...this.sessions.values()].filter((s) => s.holder.used !== true && s.lastSeen < now - UNUSED_SESSION_IDLE_MS).map((s) => s.id))
    const first = unused.size ? this.closeSessions((s) => unused.has(s.id), `握手后一直没调用工具，${UNUSED_SESSION_IDLE_MS / 60_000} 分钟没有请求`) : Promise.resolve()
    const cutoff = now - SESSION_IDLE_MS
    const second = this.closeSessions((s) => !unused.has(s.id) && s.lastSeen < cutoff, `超过 ${SESSION_IDLE_MS / 60_000} 分钟没有请求`)
    return Promise.all([first, second]).then(() => {})
  }

  /** 返回不带端口的小写主机名；不在白名单里返回 undefined */
  private allowedHostname(hostHeader: string | undefined): string | undefined {
    if (!hostHeader) return undefined
    const host = hostHeader.trim().toLowerCase()
    const name = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.replace(/:\d+$/, '')
    if (LOOPBACK_HOSTS.includes(name)) return name
    return (this.opts.extraAllowedHosts?.() ?? []).some((h) => h.toLowerCase() === name) ? name : undefined
  }

  /**
   * 这个请求能不能用路径令牌：经隧道域名进来的永远不能；隧道开着时，带 Cloudflare 转发头的、
   * 或 Host 不是本机的（局域网）也不能。令牌写在 URL 里会进 Cloudflare 和各级代理的访问日志
   */
  private pathTokenBlocked(req: http.IncomingMessage, hostname: string): boolean {
    if (this.linkMode()) return false
    if ((this.opts.publicHosts?.() ?? []).some((h) => h.toLowerCase() === hostname)) return true
    if (!this.opts.tunnelActive?.()) return false
    if (req.headers['cf-connecting-ip'] || req.headers['cf-ray'] || req.headers['cf-visitor']) return true
    return !LOOPBACK_HOSTS.includes(hostname)
  }

  private linkMode(): boolean {
    return this.opts.linkMode?.() === true
  }

  /** 当前生效的 OAuth 服务：链接直连模式下视为没有 */
  private activeOAuth(): OAuthServer | undefined {
    return this.linkMode() ? undefined : this.opts.oauth
  }

  /** Bearer 头或 /mcp/<token> 路径。路径只接受静态 token：OAuth token 不该出现在 URL 和日志里 */
  private authenticate(req: http.IncomingMessage, pathToken: string | undefined): Agent | undefined {
    const auth = req.headers.authorization
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : undefined
    // 用哈希后定长比较，避免时序泄露
    const agents = this.opts.agents()
    const matchStatic = (t: string | undefined) => {
      if (!t) return undefined
      const digest = sha(t)
      return agents.find((a) => crypto.timingSafeEqual(sha(a.token), digest))
    }
    // 路径令牌优先：链接里的 token 才是这个连接的身份。有的客户端会顺手带一个无关的 Authorization 头
    // （比如之前 OAuth 留下的旧 token），不能因此把带对了 token 的链接判成 401
    const byStatic = matchStatic(pathToken) ?? matchStatic(bearer)
    const oauth = this.activeOAuth()
    if (byStatic || !bearer || !oauth) return byStatic
    const id = oauth.verifyAccessToken(bearer)
    return id ? agents.find((a) => a.id === id) : undefined
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 防 DNS rebinding：Host 必须是本机，或已开启的局域网地址、隧道域名
    const hostname = this.allowedHostname(req.headers.host)
    if (!hostname) return rpcError(res, 421, 'Host 不被允许')
    // 对外地址取自（已校验的）Host 头：本机、局域网、隧道进来的客户端各自拿到能访问的地址
    const scheme = (this.opts.publicHosts?.() ?? []).some((h) => h.toLowerCase() === hostname) ? 'https' : 'http'
    const baseUrl = `${scheme}://${req.headers.host!.trim().toLowerCase()}`

    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true, name: 'workspace-bridge' })

    // OAuth 路由要给浏览器用（授权页、CORS），放在 Origin 检查之前；安全靠 PKCE 和桌面批准
    // 链接直连模式下不挂 OAuth 路由：/.well-known/* 走到下面的 404，客户端就不会走 OAuth
    const oauth = this.activeOAuth()
    if (oauth && (await oauth.handle(req, res, url, baseUrl))) return

    // AI 客户端从服务端发请求，不带 Origin；带 Origin 说明是浏览器页面，一律拒绝防 CSRF
    if (req.headers.origin) return rpcError(res, 403, '不接受浏览器跨站请求')

    const m = url.pathname.match(/^\/mcp(?:\/([^/]+))?\/?$/)
    if (!m) return sendJson(res, 404, { error: 'not found' })

    const www = oauth
      ? `Bearer realm="workspace-bridge", resource_metadata="${oauth.resourceMetadataUrl(baseUrl)}"`
      : 'Bearer realm="workspace-bridge"'
    // 地址里带了令牌就拒，哪怕同时带了 Bearer 头：令牌已经出现在 URL 里了
    if (m[1] && this.pathTokenBlocked(req, hostname)) {
      return rpcError(res, 401, PATH_TOKEN_REJECTED_MESSAGE, { 'WWW-Authenticate': www })
    }

    const agent = this.authenticate(req, m[1])
    if (!agent) {
      return rpcError(res, 401, '缺少或无效的访问 token', { 'WWW-Authenticate': www })
    }

    // 不提供 SSE 推送流：Cloudflare Quick Tunnel 不支持 SSE，所有响应都走 JSON
    if (req.method === 'GET') return rpcError(res, 405, '不支持 SSE 推送流，请只用 POST', { Allow: 'POST, DELETE' })

    let body: unknown
    if (req.method === 'POST') {
      const raw = await readBody(req)
      try {
        body = JSON.parse(raw.toString('utf8'))
      } catch {
        return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'JSON 解析失败' }, id: null })
      }
    }

    if (this.stopping) return rpcError(res, 503, '工作台正在关闭')
    const sid = req.headers['mcp-session-id']
    const sessionId = Array.isArray(sid) ? sid[0] : sid
    if (sessionId) {
      let s = this.sessions.get(sessionId)
      if (!s) {
        const closed = this.closedSessions.get(sessionId)
        // 关掉的会话只能由原来的身份接上
        if (closed && closed.agentId !== agent.id) return rpcError(res, 403, '会话不属于这个 token')
        // 有的客户端（如 AWS Quick）收到 404 不会重新握手，之后每次调用都失败：能接上的就用同一个 id 原地重建
        if (req.method === 'POST' && !isInitializeRequest(body) && SESSION_ID_RE.test(sessionId) && (!closed || closed.revivable)) {
          const reader = this.readerOf(req, url)
          if (reader !== null && (await this.revive(sessionId, agent, reader, req, closed))) s = this.sessions.get(sessionId)
        }
      }
      if (!s) {
        // 404 是 MCP 规定的「会话没了，重新握手」；能说出原因时说清楚
        const why = this.closedSessions.get(sessionId)?.reason
        if (why) return rpcError(res, 404, `会话已被关闭：${why}。请重新 initialize`, undefined, { code: 'SESSION_CLOSED', reason: why })
        return rpcError(res, 404, '会话不存在或已过期，请重新 initialize', undefined, { code: 'SESSION_NOT_FOUND' })
      }
      // 会话绑定身份，拿别人的 session id 也用不了
      if (s.agentId !== agent.id) return rpcError(res, 403, '会话不属于这个 token')
      s.lastSeen = this.now()
      // 调过工具才算真在用：领着首次报到提示的连接，只握手不调工具、过了 3 秒就可以被新的主连接顶替（dutyCheckin.ts）。
      // 在交给传输层之前记，chat_wait 这种长调用进行中别的连接来握手也顶不走它
      if (req.method === 'POST' && callsTool(body)) {
        s.holder.used = true
        // 同一身份另一条主连接也在调工具时要提醒（bridge.concurrentSessions）：开始时记一次，结果写完再记一次（长等待刚结束也算在用）
        s.lastToolAt = this.now()
        const live = s
        res.once('close', () => {
          live.lastToolAt = this.now()
        })
      }
      if (req.method === 'POST') this.trackInflight(s, res, body)
      await s.transport.handleRequest(req, res, body)
      this.opts.onSessionsChanged?.()
      return
    }

    if (req.method !== 'POST' || !isInitializeRequest(body)) {
      return rpcError(res, 400, '缺少 Mcp-Session-Id，请先发送 initialize')
    }

    // 副连接（代理脚本之类）握手时在地址上加 ?reader=名字，或带请求头 X-WB-Reader：只把已读位置和通知分开，不改身份和权限。
    // 名字写错了直接报错，不当成主连接：否则代理会悄悄把本人的消息读走
    const reader = this.readerOf(req, url)
    if (reader === null) {
      return rpcError(res, 400, '读者名（?reader= 或 X-WB-Reader）只能用字母、数字、- 和 _，最长 24 个字符；不想分开已读位置就去掉它', undefined, { code: 'INVALID_READER' })
    }
    const clientName = (body as { params?: { clientInfo?: { name?: string } } }).params?.clientInfo?.name
    const { mcp, transport, session } = this.openSession(agent, reader, clientName, undefined, toolBudgetOf(req), isAcpClient(req))
    try {
      await mcp.connect(transport)
      await transport.handleRequest(req, res, body)
    } finally {
      // 握手没成（没拿到会话 id）：这条连接不存在，它领的首次报到提示要让出来
      if (!transport.sessionId) session.closed = true
    }
  }

  /** 读者名：没报返回 undefined，格式不对返回 null */
  private readerOf(req: http.IncomingMessage, url: URL): string | undefined | null {
    const hdr = req.headers['x-wb-reader']
    const readerRaw = url.searchParams.get('reader') ?? (Array.isArray(hdr) ? hdr[0] : hdr)
    const reader = readerRaw === undefined || readerRaw === null || readerRaw === '' ? undefined : String(readerRaw).trim()
    return reader !== undefined && !READER_RE.test(reader) ? null : reader
  }

  /** 新建一个会话的 MCP 服务端和传输层；fixedId 给了就用它当会话 id（自动接上时用原来的 id） */
  private openSession(agent: Agent, reader: string | undefined, clientName: string | undefined, fixedId?: string, toolBudget?: number, acp?: boolean): { mcp: McpServer; transport: StreamableHTTPServerTransport; session: { closed?: boolean; used?: boolean } } {
    // revived：用原来的 id 原地接上的（值是那个 id），客户端不会重新读开场说明；closed：这条连接关了（首次报到的提示只给一条还开着的主连接，见 dutyCheckin.ts）
    // used：这条连接调过工具（收到 tools/call 时记上）；没调过工具又领了超过 3 秒的，首次报到的提示可以让给新连接
    const session: { reader?: string; id?: string; http?: boolean; revived?: string; closed?: boolean; used?: boolean; toolBudget?: number } = { ...(reader ? { reader } : {}), http: true, ...(fixedId ? { revived: fixedId } : {}), ...(toolBudget ? { toolBudget } : {}) }
    const mcp = this.opts.createServer(agent.id, session)
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => fixedId ?? crypto.randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        session.id = id
        this.closedSessions.delete(id)
        const at = this.now()
        this.sessions.set(id, { id, agentId: agent.id, clientName, createdAt: at, lastSeen: at, ...(reader ? { reader } : {}), ...(toolBudget ? { toolBudget } : {}), ...(acp ? { acp: true } : {}), holder: session, transport, server: mcp })
        this.opts.onSessionsChanged?.()
      }
    })
    transport.onclose = () => {
      session.closed = true
      const id = transport.sessionId
      // 只删自己那条：同一个 id 可能已经被自动接上的新会话占了。
      // 走到这里还在表里的，是客户端自己发 DELETE 结束的（closeSessions 会先移出表）：按协议不该再接上
      if (id && this.sessions.get(id)?.transport === transport && this.sessions.delete(id)) {
        this.closedSessions.set(id, { agentId: agent.id, revivable: false })
        while (this.closedSessions.size > 500) this.closedSessions.delete(this.closedSessions.keys().next().value!)
        this.opts.onSessionsChanged?.()
      }
    }
    return { mcp, transport, session }
  }

  /** 用原来的会话 id 原地重建会话：并发的同 id 请求共用一次 */
  private revive(id: string, agent: Agent, reader: string | undefined, req: http.IncomingMessage, closed?: ClosedSession): Promise<boolean> {
    const pending = this.reviving.get(id)
    if (pending) return pending
    const hdr = req.headers['mcp-protocol-version']
    const asked = Array.isArray(hdr) ? hdr[0] : hdr
    const version = asked && SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION
    // 请求头这次也带了就用这次的，没带就沿用原会话的（同一个客户端）
    const p = this.reviveNow(id, agent, reader, version, closed?.clientName, toolBudgetOf(req) ?? closed?.toolBudget, isAcpClient(req) || closed?.acp === true).finally(() => this.reviving.delete(id))
    this.reviving.set(id, p)
    return p
  }

  /** 在服务端替客户端补一次 initialize + initialized，之后这个 id 的请求照常处理 */
  private async reviveNow(id: string, agent: Agent, reader: string | undefined, version: string, clientName: string | undefined, toolBudget?: number, acp?: boolean): Promise<boolean> {
    const { mcp, transport } = this.openSession(agent, reader, clientName, id, toolBudget, acp)
    const web = (transport as unknown as { _webStandardTransport?: WebTransportLike })._webStandardTransport
    const post = async (msg: unknown, headers: Record<string, string> = {}): Promise<boolean> => {
      const r = await web!.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
          body: JSON.stringify(msg)
        }),
        { parsedBody: msg }
      )
      await r.text().catch(() => '')
      return r.ok
    }
    try {
      // SDK 升级改了内部结构就退回原来的 404，不硬撑
      if (typeof web?.handleRequest !== 'function') throw new Error('transport internals changed')
      await mcp.connect(transport)
      const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: clientName ?? 'revived', version: '0' } } }
      if (!(await post(init)) || transport.sessionId !== id) throw new Error('initialize failed')
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': id, 'mcp-protocol-version': version })
      return this.sessions.get(id)?.transport === transport
    } catch {
      await transport.close().catch(() => {})
      await mcp.close().catch(() => {})
      return false
    }
  }
}
