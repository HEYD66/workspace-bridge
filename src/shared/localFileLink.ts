// T-39：本机文件路径规范化、白名单分类、相对路径候选校验与远端通道守卫（零第三方依赖，主进程与渲染进程共用）

/** 只能在电脑本机窗口调用、远端查看（/rv-api/invoke）一律拦截的通道 */
export const LOCAL_ONLY_CHANNELS: readonly string[] = [
  'workspace:add',
  'workspace:choose',
  'workspace:open',
  'files:reveal',
  'files:openLocal',
  'skill:open',
  'skill:pickImport',
  'audit:export',
  'backup:export',
  'backup:pickImport',
  'diagnostics:save',
  'clipboard:write',
  'app:unsaved',
  'browser:prepare',
  'browser:setPrefs'
]

const LOCAL_ONLY_SET: ReadonlySet<string> = new Set(LOCAL_ONLY_CHANNELS)

export function isLocalOnlyChannel(channel: string): boolean {
  return LOCAL_ONLY_SET.has(channel)
}

/**
 * 通道本身远端能用、但这一次调用带的参数只能在电脑本机窗口里做：返回拒绝的理由，放行返回 undefined。
 * 现在只有一种（T-49）：agent:create 带 joinWorkspace，也就是「创建并加入〈项目〉」。它会改项目的成员名单，
 * 要由坐在电脑前的人点；远端普通的新建（不带 joinWorkspace）照常放行
 */
export function remoteCallRefusal(channel: string, args: readonly unknown[]): string | undefined {
  if (channel === 'agent:create') {
    const extra = args[3]
    if (extra && typeof extra === 'object') {
      const join = (extra as { joinWorkspace?: unknown }).joinWorkspace
      if (join !== undefined && join !== null && join !== '') return 'REMOTE_UNAVAILABLE：把新建的 AI 加进只对指定成员开放的项目，只能在电脑上的工作台里做'
    }
  }
  return undefined
}

/**
 * 「看的」文件后缀白名单（严格白名单，不靠危险后缀黑名单）：
 * 命中才用系统默认程序打开（如 .html 在默认浏览器打开）；其余一律只在资源管理器定位选中，绝不执行
 */
export const VIEWABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  // 网页与常见纯文本/数据预览
  'html',
  'htm',
  'pdf',
  'txt',
  'md',
  'markdown',
  'log',
  'json',
  'csv',
  'tsv',
  // 图片
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
  'avif',
  // 办公文档
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'rtf',
  'odt',
  'ods',
  'odp',
  // 音视频
  'mp3',
  'wav',
  'ogg',
  'flac',
  'm4a',
  'aac',
  'mp4',
  'webm',
  'mov',
  'mkv'
])

export function isViewableExtension(filePath: string): boolean {
  const clean = filePath.replace(/[\\/]+$/, '')
  const base = clean.slice(Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/')) + 1)
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return false
  return VIEWABLE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase())
}

export type LocalOpenResult =
  | { status: 'opened'; path: string }
  | { status: 'opened_dir'; path: string }
  | { status: 'revealed'; path: string }
  | { status: 'missing'; path: string; message: string }
  | { status: 'rejected'; reason: 'unc' | 'invalid' | 'open_failed'; message: string }

export type NormalizedLocalTarget =
  | { ok: true; path: string }
  | { ok: false; reason: 'unc' | 'invalid' }

/** 纯字符串 Windows 盘符路径规范化（折叠 . / .. 与重复分隔符，不依赖 node:path，渲染进程也能直接调） */
export function normalizeWinDrivePath(drivePath: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(drivePath)
  if (!m) return drivePath
  const drive = m[1].toUpperCase()
  const rest = m[2].replace(/\//g, '\\')
  const parts = rest.split('\\')
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      stack.pop()
    } else {
      stack.push(part)
    }
  }
  return `${drive}:\\${stack.join('\\')}`
}

/**
 * 把本机路径或 file:/// 地址规范化为盘符绝对路径（如 C:\Users\...）；
 * 明确拒绝 UNC（\\server\share、//server/share、file://server/share）、控制字符及非本机绝对路径
 */
export function normalizeLocalTarget(raw: string): NormalizedLocalTarget {
  let s = String(raw ?? '').trim()
  if (s.startsWith('<') && s.endsWith('>') && s.length > 2) s = s.slice(1, -1).trim()
  if (!s || /[\x00-\x1f]/.test(s)) return { ok: false, reason: 'invalid' }

  // 拒绝 UNC 网络共享路径与设备命名空间（\\server\share、\\?\...、\\.\...）
  if (/^(?:\\\\|\/\/)/.test(s)) return { ok: false, reason: 'unc' }

  if (/^file:/i.test(s)) {
    const rest = s.slice(5)
    if (!rest.startsWith('//')) return { ok: false, reason: 'invalid' }
    const withoutSlashes = rest.slice(2)
    const slashIdx = withoutSlashes.indexOf('/')
    if (slashIdx < 0) return { ok: false, reason: 'unc' }
    const host = withoutSlashes.slice(0, slashIdx)
    if (host && host.toLowerCase() !== 'localhost') {
      if (/^[A-Za-z]:$/.test(host)) {
        const tail = withoutSlashes.slice(slashIdx)
        let decodedTail = tail
        try {
          decodedTail = decodeURIComponent(tail)
        } catch {
          /* 保留原样 */
        }
        s = `${host}${decodedTail}`
      } else {
        return { ok: false, reason: 'unc' }
      }
    } else {
      let pathname = withoutSlashes.slice(slashIdx)
      try {
        pathname = decodeURIComponent(pathname)
      } catch {
        /* 百分号序列不合法时保留原样 */
      }
      if (/^\/+[A-Za-z]:[\\/]/.test(pathname)) {
        s = pathname.replace(/^\/+/, '')
      } else {
        return { ok: false, reason: 'invalid' }
      }
    }
    // file:/// 解码后再次检查控制字符（防止 %00、%0a 等解码出控制字符）
    if (/[\x00-\x1f]/.test(s)) return { ok: false, reason: 'invalid' }
  }

  if (!/^[A-Za-z]:[\\/]/.test(s)) return { ok: false, reason: 'invalid' }
  // 盘符后不允许 Windows 文件名非法字符（<>:"|?*，含 NTFS ADS 数据流冒号）
  const afterDrive = s.slice(3)
  if (/[<>:"|?*]/.test(afterDrive)) return { ok: false, reason: 'invalid' }

  const normalized = normalizeWinDrivePath(s)
  if (/^(?:\\\\|\/\/)/.test(normalized)) return { ok: false, reason: 'unc' }
  return { ok: true, path: normalized }
}

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/

/** 判断目标是不是工作台打不开的自定义/沙箱协议（如 sandbox:...、vscode:...、javascript:...） */
export function isUnopenableScheme(target: string): boolean {
  const s = target.trim().replace(/^<|>$/g, '').trim()
  if (!s || /^[A-Za-z]:[\\/]/.test(s) || /^(?:\\\\|\/\/)/.test(s)) return false
  const m = SCHEME_RE.exec(s)
  if (!m) return false
  const scheme = m[1].toLowerCase()
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'file') return false
  return true
}

/**
 * 判断反引号或 Markdown 链接目标是不是「像项目内相对路径」的写法：
 * - 带目录分隔符（如 src/core/chat.ts、docs/mockups/acp/v1.html）
 * - 或带非纯数字文件扩展名（如 pelican-bicycle-006.html、README.md）
 * 不含空格、命令符号、URL 协议或盘符/越界 ..
 */
export function normalizeRelativeCandidate(raw: string): string | null {
  const s = raw.trim()
  if (!s || s.length > 260 || /\s/.test(s) || /[\x00-\x1f<>:"|?*`;&$()]/.test(s)) return null
  if (/^[A-Za-z]:[\\/]/.test(s) || /^(?:\\\\|\/\/|\/|~)/.test(s)) return null
  if (SCHEME_RE.test(s)) return null
  if (/^[-@#{}]/.test(s)) return null

  const clean = s.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!clean || clean === '.' || clean === '..') return null
  const segs = clean.split('/')
  if (segs.some((seg) => !seg || seg === '..' || seg === '.')) return null

  const hasSlash = segs.length > 1
  const last = segs[segs.length - 1]
  const dot = last.lastIndexOf('.')
  const ext = dot > 0 && dot < last.length - 1 ? last.slice(dot + 1) : ''
  const hasFileExt = /^[A-Za-z0-9]{1,12}$/.test(ext) && !/^\d+$/.test(ext)

  if (!hasSlash && !hasFileExt) return null
  return clean
}

function countChar(s: string, ch: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) if (s[i] === ch) n++
  return n
}

/** 剥离裸路径末尾粘连的中英文句末标点，但保留路径内部配对的括号（如 AWS (3)） */
export function stripTrailingPathPunctuation(raw: string): { path: string; suffix: string } {
  let end = raw.length
  while (end > 3) {
    const ch = raw[end - 1]
    if (',.;:!?\'\"，。、；：！？…—～”’》】」』'.includes(ch)) {
      end--
      continue
    }
    if (ch === ')' && countChar(raw.slice(0, end), ')') > countChar(raw.slice(0, end), '(')) {
      end--
      continue
    }
    if (ch === '）' && countChar(raw.slice(0, end), '）') > countChar(raw.slice(0, end), '（')) {
      end--
      continue
    }
    if (ch === ']' && countChar(raw.slice(0, end), ']') > countChar(raw.slice(0, end), '[')) {
      end--
      continue
    }
    break
  }
  return { path: raw.slice(0, end), suffix: raw.slice(end) }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;')
}
