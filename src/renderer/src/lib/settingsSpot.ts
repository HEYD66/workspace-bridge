// 从别处直接落到设置页的某一块：顶栏的「公网」「局域网」「远端查看中」点一下就到。
// 设置页还没挂上时先记着，挂上以后滚过去；已经开着就马上滚。只带路，不改任何开关。

/** 设置页里能直接落到的几块（对应 data-settings-spot） */
export type SettingsSpot = 'lan' | 'tunnel' | 'remote'

const EVENT = 'wb:settings-spot'
let pending: SettingsSpot | undefined

/** 记下要去哪一块，并通知已经开着的设置页。调用的人接着 navigate 到设置页 */
export function showSettingsSpot(spot: SettingsSpot): void {
  pending = spot
  window.dispatchEvent(new Event(EVENT))
}

/** 设置页取走要去的那一块（取一次就清掉，免得下次进设置页又跳） */
export function takeSettingsSpot(): SettingsSpot | undefined {
  const spot = pending
  pending = undefined
  return spot
}

/** 设置页开着的时候又点了一次：再滚一次 */
export function onSettingsSpot(fn: () => void): () => void {
  window.addEventListener(EVENT, fn)
  return () => window.removeEventListener(EVENT, fn)
}
