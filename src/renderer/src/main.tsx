// 最先跑：老内核浏览器（手机自带浏览器之类）的样式和脚本兜底；电脑窗口里什么都不做
import './legacyCompat'
// 必须排在前面：用浏览器从远端链接打开时，这里补上 window.bridge，后面的界面代码才有东西可调
import './remoteBridge'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { App } from './App'
import { InstantTips } from './components/InstantTips'
import { LocalFileLinks } from './components/LocalFileLinks'
import { UnsavedGuard } from './components/UnsavedGuard'
import { prefetchLazyParts } from './lib/prefetch'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    {/* 顶栏和右栏的按钮说明：鼠标移上去马上出来 */}
    <InstantTips />
    {/* 群聊与对话里的本机文件链接：桌面点一下打开或定位，手机提示在电脑上 */}
    <LocalFileLinks />
    {/* 有没保存的改动时，关窗口先问一句 */}
    <UnsavedGuard />
  </StrictMode>
)

// 手机经远端查看打开时：首屏出来以后在后台先把编辑器、终端、画布这些按需加载的块下好（lib/prefetch.ts）
prefetchLazyParts((window.bridge as { isRemote?: boolean }).isRemote === true)
