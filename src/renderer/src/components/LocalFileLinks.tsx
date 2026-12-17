// T-39：群聊与内置 AI 对话里的本机文件链接委托点击 + 项目相对路径批量存在性升级 + 手机端提示
import { useEffect, useMemo, useRef, useState } from 'react'
import type { BridgeState, WorkspaceView } from '../../../core/types'
import { channelWorkspaceId, resolveChannel } from '../lib/groupChat'
import { useNav } from '../lib/nav'
import { parseHomeId } from '../lib/projects'
import { useBridge } from '../lib/useBridge'

interface Notice {
  kind: 'remote' | 'missing' | 'revealed' | 'rejected'
  text: string
  at: number
}

const CACHE_TTL_MS = 15_000

/**
 * 根据当前页面分区与选中项决定相对路径按哪个项目根目录查：
 * - overview（首页布局，含手机默认首页）：按选中的群（channelWorkspaceId）或任务（workspaceId）取项目，不退回当前工作区；大厅与「整台电脑」返回 undefined
 * - group（群聊分区）：按当前频道取项目；大厅与「整台电脑」返回 undefined
 * - chat / tasks（内置 AI 对话、任务页）：按当前工作区（排除「整台电脑」）
 */
function currentProjectWorkspace(state: BridgeState | null, section: string, navId: string | undefined): WorkspaceView | undefined {
  if (!state) return undefined
  const pickDirWs = (id: string | undefined): WorkspaceView | undefined => {
    if (!id) return undefined
    const ws = (state.workspaces ?? []).find((w) => w.id === id)
    return ws && ws.kind !== 'machine' ? ws : undefined
  }
  if (section === 'overview') {
    const home = parseHomeId(navId)
    if (home?.kind === 'channel') {
      const exists = (state.chat?.channels ?? []).some((c) => c.id === home.channel)
      return exists ? pickDirWs(channelWorkspaceId(home.channel)) : undefined
    }
    if (home?.kind === 'task') {
      return pickDirWs(home.workspaceId)
    }
    return undefined
  }
  if (section === 'group') {
    const ch = resolveChannel(state, navId)
    return pickDirWs(channelWorkspaceId(ch))
  }
  if (section === 'chat' || section === 'tasks') {
    return pickDirWs(state.activeWorkspaceId)
  }
  return undefined
}

function joinWorkspacePath(root: string, rel: string): string {
  const sep = root.includes('\\') ? '\\' : '/'
  const base = root.replace(/[\\/]+$/, '')
  const sub = rel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
  return `${base}${sep}${sub}`
}

function fileNameOf(p: string): string {
  const clean = p.replace(/[\\/]+$/, '')
  const idx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'))
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

export function LocalFileLinks() {
  const { state } = useBridge()
  const nav = useNav()
  const [notice, setNotice] = useState<Notice | null>(null)
  const cacheRef = useRef(new Map<string, Map<string, { exists: boolean; at: number }>>())

  const projectWs = useMemo(
    () => currentProjectWorkspace(state, nav.section, nav.id),
    [state, nav.section, nav.id]
  )
  const projectWsId = projectWs?.id
  const projectWsRoot = projectWs?.root

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 3500)
    return () => window.clearTimeout(timer)
  }, [notice])

  // 扫描页面上的 [data-rel-path] 候选：按当前项目根目录一次批量查完，存在的才升级成蓝色可点链接并附上完整路径 title
  useEffect(() => {
    let cancelled = false
    let scheduled = false

    const applyDomState = (wsId: string | undefined, wsRoot: string | undefined) => {
      const nodes = document.querySelectorAll<HTMLElement>('[data-rel-path]')
      if (!nodes.length) return []
      if (!wsId || !wsRoot) {
        nodes.forEach((el) => {
          el.removeAttribute('data-local-rel')
          el.removeAttribute('data-local-ws')
          el.removeAttribute('title')
          el.removeAttribute('role')
          el.removeAttribute('tabindex')
          el.classList.remove('wb-local-link')
        })
        return []
      }
      let wsCache = cacheRef.current.get(wsId)
      if (!wsCache) {
        wsCache = new Map()
        cacheRef.current.set(wsId, wsCache)
      }
      const now = Date.now()
      const toCheck = new Set<string>()
      nodes.forEach((el) => {
        const rel = el.getAttribute('data-rel-path')
        if (!rel) return
        const hit = wsCache!.get(rel)
        if (!hit || now - hit.at > CACHE_TTL_MS) {
          toCheck.add(rel)
        }
      })

      const paint = () => {
        const latestNodes = document.querySelectorAll<HTMLElement>('[data-rel-path]')
        latestNodes.forEach((el) => {
          const rel = el.getAttribute('data-rel-path')
          const exists = rel ? wsCache!.get(rel)?.exists === true : false
          if (exists && rel) {
            el.setAttribute('data-local-rel', rel)
            el.setAttribute('data-local-ws', wsId)
            el.setAttribute('title', joinWorkspacePath(wsRoot, rel))
            el.setAttribute('role', 'link')
            el.setAttribute('tabindex', '0')
            el.classList.add('wb-local-link')
          } else {
            el.removeAttribute('data-local-rel')
            el.removeAttribute('data-local-ws')
            el.removeAttribute('title')
            el.removeAttribute('role')
            el.removeAttribute('tabindex')
            el.classList.remove('wb-local-link')
          }
        })
      }

      paint()
      return Array.from(toCheck)
    }

    const syncCandidates = async () => {
      scheduled = false
      if (cancelled) return
      const pending = applyDomState(projectWsId, projectWsRoot)
      if (!projectWsId || !projectWsRoot || !pending.length) return
      try {
        const found = await window.bridge.checkWorkspaceFiles(projectWsId, pending)
        if (cancelled) return
        const foundSet = new Set(found)
        let wsCache = cacheRef.current.get(projectWsId)
        if (!wsCache) {
          wsCache = new Map()
          cacheRef.current.set(projectWsId, wsCache)
        }
        const now = Date.now()
        for (const rel of pending) {
          wsCache.set(rel, { exists: foundSet.has(rel), at: now })
        }
        applyDomState(projectWsId, projectWsRoot)
      } catch {
        /* 忽略瞬时失败 */
      }
    }

    const scheduleSync = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        void syncCandidates()
      })
    }

    scheduleSync()
    const obs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList' && m.addedNodes.length > 0) {
          scheduleSync()
          break
        }
      }
    })
    obs.observe(document.body, { childList: true, subtree: true })

    return () => {
      cancelled = true
      obs.disconnect()
    }
  }, [projectWsId, projectWsRoot])

  // 全局委托处理本机文件链接点击与键盘回车
  useEffect(() => {
    const activateTarget = async (el: HTMLElement) => {
      const absPath = el.getAttribute('data-local-path')
      const relPath = el.getAttribute('data-local-rel')
      const wsId = el.getAttribute('data-local-ws')
      if (!absPath && !relPath) return

      if (window.bridge.isRemote) {
        setNotice({ kind: 'remote', text: '这个文件在电脑上', at: Date.now() })
        return
      }

      try {
        const res = absPath
          ? await window.bridge.openLocalPath(absPath)
          : await window.bridge.openLocalPath(relPath!, wsId ?? undefined)
        if (res.status === 'missing') {
          setNotice({ kind: 'missing', text: `${res.message}（${res.path}）`, at: Date.now() })
        } else if (res.status === 'revealed') {
          setNotice({ kind: 'revealed', text: `已在文件夹中定位：${fileNameOf(res.path)}`, at: Date.now() })
        } else if (res.status === 'rejected') {
          setNotice({ kind: 'rejected', text: res.message, at: Date.now() })
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setNotice({ kind: 'rejected', text: msg, at: Date.now() })
      }
    }

    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const target = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-local-path], [data-local-rel]') : null
      if (!target) return
      e.preventDefault()
      e.stopPropagation()
      void activateTarget(target)
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return
      const target = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-local-rel]') : null
      if (!target) return
      e.preventDefault()
      e.stopPropagation()
      void activateTarget(target)
    }

    document.addEventListener('click', onClick, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [])

  if (!notice) return null

  return (
    <div
      role="status"
      data-local-file-notice={notice.kind}
      onClick={() => setNotice(null)}
      className="fixed bottom-16 left-1/2 z-50 max-w-[90vw] -translate-x-1/2 cursor-pointer rounded-lg border border-line bg-panel px-3.5 py-2 text-[12px] text-fg shadow-lg"
    >
      {notice.text}
    </div>
  )
}
