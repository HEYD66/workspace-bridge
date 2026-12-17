// 首屏之后在后台把按需加载的大块先取回来（T-31 第二步，lead-dsh 12-04）。
// 第 64 批拆包后，手机首屏从 15 秒降到 4 秒（慢网 + 4 倍降速 CPU 实测），但第一次打开文件要多等 10 秒多：
// Monaco 那 1.7 MB 挪到了点文件的那一刻才下。这里在首屏出来、页面空下来以后，一块一块在后台先下好，
// 之后点文件、开终端、进画布就不用再等下载。
// 只在远端查看（手机 / 平板经链接打开）时做：电脑窗口从本地读包，按需加载本来就快，提前加载只是白占内存。
// 省流量模式（navigator.connection.saveData）、页面在后台时不做；某一块下载失败就停，等真用到时再按原来的路子加载。

const START_AFTER_MS = 3000

type Loader = () => Promise<unknown>

/** 按顺序：最常用的在前。和各处 lazy / import() 用的是同一个模块，浏览器只下一次，真用到时直接拿缓存 */
const PARTS: Loader[] = [
  () => import('../components/fileIconData'),
  () => import('../components/CodeEditor'),
  () => import('./xtermView'),
  () => import('../views/CanvasView')
]

function idle(): Promise<void> {
  return new Promise((resolve) => {
    const ric = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback
    if (ric) ric(() => resolve(), { timeout: 5000 })
    else setTimeout(resolve, 200)
  })
}

function whenVisible(): Promise<void> {
  if (document.visibilityState === 'visible') return Promise.resolve()
  return new Promise((resolve) => {
    const on = (): void => {
      if (document.visibilityState !== 'visible') return
      document.removeEventListener('visibilitychange', on)
      resolve()
    }
    document.addEventListener('visibilitychange', on)
  })
}

let started = false

/** 远端查看时调一次；重复调用不重复下载 */
export function prefetchLazyParts(isRemote: boolean): void {
  if (started || !isRemote) return
  started = true
  const conn = (navigator as { connection?: { saveData?: boolean } }).connection
  if (conn?.saveData) return
  const run = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, START_AFTER_MS))
    for (const load of PARTS) {
      await whenVisible()
      await idle()
      try {
        await load()
      } catch {
        // 网断了一下之类：不重试，真用到时 LazyPart 会自己加载并在失败时给「重试」
        return
      }
    }
    document.documentElement.setAttribute('data-lazy-prefetched', '1')
  }
  const begin = (): void => void run()
  if (document.readyState === 'complete') begin()
  else window.addEventListener('load', begin, { once: true })
}
