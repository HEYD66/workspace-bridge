// T-39：主进程打开/定位本机文件（严格白名单、拒绝 UNC、不拼 shell 命令）与工作区相对路径批量存在性检查
import fs from 'node:fs'
import path from 'node:path'
import { isViewableExtension, normalizeLocalTarget, normalizeRelativeCandidate, type LocalOpenResult } from '../shared/localFileLink'

export interface LocalFileOpenerDeps {
  /** Electron shell.openPath：成功返回 ''，失败返回错误原因字符串 */
  openPath: (absPath: string) => Promise<string> | string
  /** Electron shell.showItemInFolder：在资源管理器打开所在文件夹并选中该项 */
  showItemInFolder: (absPath: string) => void | Promise<void>
  /** 可选覆盖 stat（便于单测） */
  stat?: (absPath: string) => Promise<fs.Stats>
}

/** 判断目标路径是否严格位于根目录内部（Windows 下大小写不敏感，防止 .. 越界） */
export function isPathInsideRoot(root: string, candidateAbs: string): boolean {
  const normRoot = path.resolve(root)
  const normTarget = path.resolve(candidateAbs)
  const rel = process.platform === 'win32'
    ? path.win32.relative(normRoot.toLowerCase(), normTarget.toLowerCase())
    : path.relative(normRoot, normTarget)
  if (!rel) return false
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * 批量检查一组相对路径在指定项目根目录下是否存在（大厅和「整台电脑」不传 root，直接返回空数组）。
 * 一条消息里的所有候选一次查完，只返回真实存在的相对路径列表。
 */
export async function checkWorkspaceRelativePaths(
  workspaceRoot: string | undefined | null,
  candidates: readonly string[],
  statFn: (p: string) => Promise<fs.Stats> = (p) => fs.promises.stat(p)
): Promise<string[]> {
  if (!workspaceRoot) return []
  const unique = Array.from(new Set(candidates.filter((c): c is string => typeof c === 'string' && c.length > 0))).slice(0, 200)
  const found: string[] = []
  await Promise.all(
    unique.map(async (raw) => {
      const clean = normalizeRelativeCandidate(raw)
      if (!clean) return
      const abs = path.resolve(workspaceRoot, clean)
      if (!isPathInsideRoot(workspaceRoot, abs)) return
      try {
        await statFn(abs)
        found.push(clean)
      } catch {
        /* 不存在就不做成可点链接，也不去桌面或别处猜 */
      }
    })
  )
  return found
}

/**
 * 桌面端点击本机路径后的统一打开动作：
 * 1. 先规范化并拦截 UNC（\\server\share / //server/share / file://server/share）；
 * 2. 若带 workspaceRoot（点的是项目内相对路径），拼到项目根下并校验不越界；
 * 3. 不存在 → 返回 missing 提示，什么也不调；
 * 4. 目录 → openPath 在资源管理器打开；
 * 5. 命中「看的」白名单后缀 → openPath 用系统默认程序打开（网页走默认浏览器，不在工作台内打开）；
 * 6. 其余所有后缀（如 .bat / .exe / .ps1 / .js / 未知后缀）→ 只调 showItemInFolder 在文件夹里定位，绝不执行。
 */
export async function openLocalFile(
  rawPath: string,
  deps: LocalFileOpenerDeps,
  opts?: { workspaceRoot?: string }
): Promise<LocalOpenResult> {
  const input = String(rawPath ?? '').trim()
  if (!input) {
    return { status: 'rejected', reason: 'invalid', message: '文件路径为空。' }
  }

  let targetAbs: string
  if (opts?.workspaceRoot) {
    const cleanRel = normalizeRelativeCandidate(input)
    if (!cleanRel) {
      return { status: 'rejected', reason: 'invalid', message: '无效的项目内相对路径。' }
    }
    const resolved = path.resolve(opts.workspaceRoot, cleanRel)
    if (!isPathInsideRoot(opts.workspaceRoot, resolved)) {
      return { status: 'rejected', reason: 'invalid', message: '路径超出了当前项目目录。' }
    }
    targetAbs = resolved
  } else {
    if (/^(?:\\\\|\/\/)/.test(input) || /^file:\/\/(?![/]|localhost\/)/i.test(input)) {
      return { status: 'rejected', reason: 'unc', message: '出于安全考虑，不支持直接打开网络共享路径（UNC）。' }
    }
    const norm = normalizeLocalTarget(input)
    if (!norm.ok) {
      return {
        status: 'rejected',
        reason: norm.reason,
        message: norm.reason === 'unc' ? '出于安全考虑，不支持直接打开网络共享路径（UNC）。' : '不是有效的本机绝对路径。'
      }
    }
    targetAbs = path.win32.normalize(norm.path)
    if (/^(?:\\\\|\/\/)/.test(targetAbs)) {
      return { status: 'rejected', reason: 'unc', message: '出于安全考虑，不支持直接打开网络共享路径（UNC）。' }
    }
  }

  const statFn = deps.stat ?? ((p: string) => fs.promises.stat(p))
  let st: fs.Stats
  try {
    st = await statFn(targetAbs)
  } catch {
    return {
      status: 'missing',
      path: targetAbs,
      message: '找不到这个文件，可能已被移动或删除。'
    }
  }

  if (st.isDirectory()) {
    const err = await deps.openPath(targetAbs)
    if (err) return { status: 'rejected', reason: 'open_failed', message: `打开文件夹失败：${err}` }
    return { status: 'opened_dir', path: targetAbs }
  }

  if (isViewableExtension(targetAbs)) {
    const err = await deps.openPath(targetAbs)
    if (err) return { status: 'rejected', reason: 'open_failed', message: `打开文件失败：${err}` }
    return { status: 'opened', path: targetAbs }
  }

  await deps.showItemInFolder(targetAbs)
  return { status: 'revealed', path: targetAbs }
}
