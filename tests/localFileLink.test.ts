// T-39：群聊与内置 AI 对话里的本机文件链接识别、分类打开与远端查看 HTTP 拦截单测
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkWorkspaceRelativePaths, openLocalFile } from '../src/core/localFileOpen'
import { RemoteViewServer } from '../src/core/remoteView'
import {
  isLocalOnlyChannel,
  isViewableExtension,
  LOCAL_ONLY_CHANNELS,
  normalizeLocalTarget,
  normalizeRelativeCandidate
} from '../src/shared/localFileLink'
import { parseMarkdownWithLocalLinks } from '../src/renderer/src/lib/markdownLinks'

describe('T-39 识别规则（parseMarkdownWithLocalLinks & 路径解析）', () => {
  it('识别带标题的本机文件 Markdown 链接（盘符与 file:///，含中文和括号空格）', () => {
    const html1 = parseMarkdownWithLocalLinks('请看作品 [鹈鹕夜骑](C:\\Users\\testuser\\Desktop\\鹈鹕夜骑-005.html)，点标题打开。')
    expect(html1).toContain('data-local-path="C:\\Users\\testuser\\Desktop\\鹈鹕夜骑-005.html"')
    expect(html1).toContain('title="C:\\Users\\testuser\\Desktop\\鹈鹕夜骑-005.html"')
    expect(html1).toContain('>鹈鹕夜骑</a>')
    expect(html1).toContain('，点标题打开。')

    const html2 = parseMarkdownWithLocalLinks('[作品 v2](file:///C:/Users/testuser/Desktop/AWS%20Quick%20(3)/%E9%B9%88%E9%B9%95.html)')
    expect(html2).toContain('data-local-path="C:\\Users\\testuser\\Desktop\\AWS Quick (3)\\鹈鹕.html"')
    expect(html2).toContain('>作品 v2</a>')
  })

  it('识别反引号内外的盘符路径、中文路径、带空格路径，且句末标点不算进路径', () => {
    // 反引号内含空格与中文
    const inCode = parseMarkdownWithLocalLinks('完整位置是 `C:\\Users\\testuser\\Desktop\\AWS Quick (3)\\pelican-bicycle-006.html`。')
    expect(inCode).toContain('data-local-path="C:\\Users\\testuser\\Desktop\\AWS Quick (3)\\pelican-bicycle-006.html"')
    expect(inCode).toContain('<code>C:\\Users\\testuser\\Desktop\\AWS Quick (3)\\pelican-bicycle-006.html</code></a>。')

    // 反引号外中文路径 + 句末标点排除 + 下划线不被 marked 转义吞掉反斜杠
    const bare = parseMarkdownWithLocalLinks('已存到 D:/AProgram/MCP/_smoke_out/鹈鹕动画.html，请查看！（见 C:\\demo\\readme.md）')
    expect(bare).toContain('data-local-path="D:\\AProgram\\MCP\\_smoke_out\\鹈鹕动画.html"')
    expect(bare).toContain('>D:/AProgram/MCP/_smoke_out/鹈鹕动画.html</a>，请查看！')
    expect(bare).toContain('data-local-path="C:\\demo\\readme.md"')
    expect(bare).toContain('>C:\\demo\\readme.md</a>）')

    // 引号内与常见空格目录段
    const withSpaces = parseMarkdownWithLocalLinks('打开 "C:\\Users\\testuser\\Desktop\\My Demo\\鹈鹕 002.html" 或 C:\\Program Files\\MyApp\\index.html 看看。')
    expect(withSpaces).toContain('data-local-path="C:\\Users\\testuser\\Desktop\\My Demo\\鹈鹕 002.html"')
    expect(withSpaces).toContain('data-local-path="C:\\Program Files\\MyApp\\index.html"')
    expect(withSpaces).toContain(' 看看。')
  })

  it('http/https 外链与围栏代码块不受影响，即使查询参数里带 C:\\ 路径', () => {
    const md = [
      '外链 [参考](https://example.com/view?file=C:\\Users\\testuser\\Desktop\\a.html) 和 https://arena.ai/?p=D:/test/b.html。',
      '```bat',
      'C:\\Users\\testuser\\Desktop\\run.bat',
      '```'
    ].join('\n')
    const html = parseMarkdownWithLocalLinks(md)
    expect(html).not.toContain('data-local-path=')
    expect(html).toContain('href="https://example.com/view?file=C:')
    expect(html).toContain('<pre><code class="language-bat">C:\\Users\\testuser\\Desktop\\run.bat')
  })

  it('sandbox: 等工作台打不开的协议不做成可点链接，旁边标「这个链接在这里打不开」', () => {
    const html = parseMarkdownWithLocalLinks('[鹈鹕夜骑](sandbox:/home/user/.drawing-tafixture_key_icaYKK/pelican-bicycle.html)')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('data-local-path')
    expect(html).toContain('鹈鹕夜骑')
    expect(html).toContain('（这个链接在这里打不开）')
  })

  it('项目相对路径与纯文件名生成 data-rel-path 候选（默认不是 <a>），普通命令和版本号不误判', () => {
    expect(normalizeRelativeCandidate('src/core/chat.ts')).toBe('src/core/chat.ts')
    expect(normalizeRelativeCandidate('docs/mockups/acp/v1.html')).toBe('docs/mockups/acp/v1.html')
    expect(normalizeRelativeCandidate('pelican-bicycle-006.html')).toBe('pelican-bicycle-006.html')
    expect(normalizeRelativeCandidate('../secret.txt')).toBeNull()
    expect(normalizeRelativeCandidate('npm run test')).toBeNull()
    expect(normalizeRelativeCandidate('v1.2.3')).toBeNull()

    const html = parseMarkdownWithLocalLinks('请看 `src/core/chat.ts` 和 `pelican-bicycle-006.html` 以及 `npm test`。')
    expect(html).toContain('data-rel-path="src/core/chat.ts"')
    expect(html).toContain('data-rel-path="pelican-bicycle-006.html"')
    expect(html).not.toContain('data-rel-path="npm test"')
  })

  it('边界细节：file:/// 解码后控制字符判无效；图片 alt 含盘符不破损；正文含占位符字面量不误替换', () => {
    expect(normalizeLocalTarget('file:///C:/a%00.html')).toEqual({ ok: false, reason: 'invalid' })
    expect(normalizeLocalTarget('file:///C:/a%0a.html')).toEqual({ ok: false, reason: 'invalid' })

    const imgHtml = parseMarkdownWithLocalLinks('![截图 C:\\Users\\testuser\\Desktop\\shot.png](https://example.com/shot.png)')
    expect(imgHtml).not.toContain('data-local-path')
    expect(imgHtml.trim()).toBe('<p><img src="https://example.com/shot.png" alt="截图 C:\\Users\\testuser\\Desktop\\shot.png"></p>')

    const literalHtml = parseMarkdownWithLocalLinks('字面量 WBLOCALPLACEHOLDER0END 与 C:\\demo\\ok.html 并存')
    expect(literalHtml).toContain('WBLOCALPLACEHOLDER0END')
    expect(literalHtml).toContain('title="C:\\demo\\ok.html"')
  })
})

describe('T-39 打开与安全边界（白名单、UNC 拒绝、缺失文件、目录与项目相对路径）', () => {
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-local-open-'))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('严格按白名单判断「看的」类型：网页/图片/PDF/文档/音视频为 true，脚本与可执行文件一律为 false', () => {
    for (const ext of ['a.html', 'b.HTM', 'c.pdf', 'd.png', 'e.jpg', 'f.svg', 'g.txt', 'h.md', 'i.docx', 'j.mp3', 'k.mp4']) {
      expect(isViewableExtension(ext), ext).toBe(true)
    }
    for (const ext of ['run.bat', 'cmd.cmd', 'app.exe', 'script.ps1', 'macro.vbs', 'code.js', 'code.ts', 'setup.msi', 'shortcut.lnk', 'archive.zip', 'Makefile']) {
      expect(isViewableExtension(ext), ext).toBe(false)
    }
  })

  it('拒绝 UNC 网络共享路径（\\\\server\\share、//server/share、file://server/share），不触发任何打开调用', async () => {
    const calls: string[] = []
    const deps = {
      openPath: (p: string) => { calls.push(`open:${p}`); return '' },
      showItemInFolder: (p: string) => { calls.push(`reveal:${p}`) }
    }
    for (const unc of ['\\\\192.168.1.9\\share\\evil.html', '//evil-host/share/a.pdf', 'file://evil-host/share/a.html']) {
      expect(normalizeLocalTarget(unc)).toEqual({ ok: false, reason: 'unc' })
      const res = await openLocalFile(unc, deps)
      expect(res.status).toBe('rejected')
      if (res.status === 'rejected') expect(res.reason).toBe('unc')
    }
    expect(calls).toEqual([])
  })

  it('存在的 .html 调 openPath；存在的 .bat/.exe/.js 只调 showItemInFolder；目录调 openPath；不存在返回 missing', async () => {
    const htmlFile = path.join(tmp, 'pelican.html')
    const batFile = path.join(tmp, 'danger.bat')
    const jsFile = path.join(tmp, 'index.js')
    const subDir = path.join(tmp, 'docs')
    fs.writeFileSync(htmlFile, '<h1>ok</h1>')
    fs.writeFileSync(batFile, '@echo off\r\ncalc.exe')
    fs.writeFileSync(jsFile, 'console.log(1)')
    fs.mkdirSync(subDir)

    const opened: string[] = []
    const revealed: string[] = []
    const deps = {
      openPath: (p: string) => { opened.push(p); return '' },
      showItemInFolder: (p: string) => { revealed.push(p) }
    }

    const rHtml = await openLocalFile(htmlFile, deps)
    expect(rHtml).toEqual({ status: 'opened', path: path.win32.normalize(htmlFile) })

    const rBat = await openLocalFile(batFile, deps)
    expect(rBat).toEqual({ status: 'revealed', path: path.win32.normalize(batFile) })

    const rJs = await openLocalFile(jsFile, deps)
    expect(rJs).toEqual({ status: 'revealed', path: path.win32.normalize(jsFile) })

    const rDir = await openLocalFile(subDir, deps)
    expect(rDir).toEqual({ status: 'opened_dir', path: path.win32.normalize(subDir) })

    const missingFile = path.join(tmp, 'gone.html')
    const rMissing = await openLocalFile(missingFile, deps)
    expect(rMissing.status).toBe('missing')

    expect(opened).toEqual([path.win32.normalize(htmlFile), path.win32.normalize(subDir)])
    expect(revealed).toEqual([path.win32.normalize(batFile), path.win32.normalize(jsFile)])
  })

  it('项目相对路径批量查存在性：只认项目根下真实存在的文件，大厅/整台电脑（无 root）及不存在的文件名一律不认', async () => {
    fs.mkdirSync(path.join(tmp, 'src', 'core'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'src', 'core', 'chat.ts'), '// chat')
    fs.writeFileSync(path.join(tmp, 'README.md'), '# hi')

    const found = await checkWorkspaceRelativePaths(tmp, [
      'src/core/chat.ts',
      'README.md',
      'pelican-bicycle-006.html',
      '../outside.txt'
    ])
    expect(found.sort()).toEqual(['README.md', 'src/core/chat.ts'])
    expect(await checkWorkspaceRelativePaths(undefined, ['README.md'])).toEqual([])
  })
})

describe('T-39 手机 / 远程查看 HTTP 通道拦截（/rv-api/invoke）', () => {
  let tmpStatic: string
  let rv: RemoteViewServer

  beforeEach(() => {
    tmpStatic = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-rv-local-'))
    fs.writeFileSync(path.join(tmpStatic, 'index.html'), '<!doctype html><title>rv</title>')
  })

  afterEach(async () => {
    await rv?.stop().catch(() => {})
    fs.rmSync(tmpStatic, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('files:openLocal 列在 LOCAL_ONLY_CHANNELS 中，远端会话 POST /rv-api/invoke 调用时被拒绝且不触发打开动作', async () => {
    expect(LOCAL_ONLY_CHANNELS).toContain('files:openLocal')
    expect(isLocalOnlyChannel('files:openLocal')).toBe(true)

    const sideEffects: string[] = []
    rv = new RemoteViewServer({
      staticRoot: tmpStatic,
      invoke: (channel, args) => {
        if (isLocalOnlyChannel(channel)) {
          throw new Error('REMOTE_UNAVAILABLE：这个操作要在电脑上弹出窗口，只能在电脑上的工作台里做')
        }
        if (channel === 'files:checkRel') return ['src/core/chat.ts']
        sideEffects.push(`${channel}:${JSON.stringify(args)}`)
        return { ok: true }
      },
      send: () => {}
    })

    const info = await rv.start()
    const origin = `http://127.0.0.1:${info.port}`
    // 先访问口令入口拿到远端会话 Cookie
    const entryRes = await fetch(origin + info.entryPath!, { redirect: 'manual' })
    const cookie = entryRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).toContain('wb_rv=')
    const headers = { 'content-type': 'application/json', 'x-wb-remote': '1', cookie }

    // 远端会话查存在性（只返回相对路径数组，不弹窗口）允许通过
    const checkRes = await fetch(`${origin}/rv-api/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel: 'files:checkRel', args: ['w_1', ['src/core/chat.ts']] })
    })
    expect(await checkRes.json()).toEqual({ ok: true, result: ['src/core/chat.ts'] })

    // 远端会话尝试直接调 files:openLocal 打开电脑上的文件 -> 必须被拒绝！
    const openRes = await fetch(`${origin}/rv-api/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel: 'files:openLocal', args: ['C:\\Users\\testuser\\Desktop\\pelican.html'] })
    })
    const openBody = (await openRes.json()) as { ok: boolean; error?: string }
    expect(openBody.ok).toBe(false)
    expect(openBody.error).toContain('REMOTE_UNAVAILABLE')
    expect(sideEffects).toEqual([])
  })
})
