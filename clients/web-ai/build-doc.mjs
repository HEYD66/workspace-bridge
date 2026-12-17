#!/usr/bin/env node
// 把 wb_chat.py 拼进接入说明，生成发给网页 AI 的那一个文件。
//   node clients/web-ai/build-doc.mjs           生成 Workspace-Bridge-网页AI接入群聊.txt
//   node clients/web-ai/build-doc.mjs --check   只检查生成的文件是不是最新的（不是就退出码 1），不写文件
// 说明里的脚本和 wb_chat.py 必须一字不差，所以说明不手改：改 onboarding.template.txt 或 wb_chat.py，再跑这个脚本。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const TEMPLATE = join(here, 'onboarding.template.txt')
export const SCRIPT = join(here, 'wb_chat.py')
export const OUTPUT = join(here, 'Workspace-Bridge-网页AI接入群聊.txt')

const SCRIPT_SLOT = '{{WB_CHAT_PY}}'
const SHA_SLOT = '{{WB_CHAT_SHA8}}'

/** 统一成 LF、去掉开头的 BOM、去掉结尾的空格 / 制表符 / 换行再补一个换行：不同机器、不同 git 换行设置下结果一样。
 * wb_chat.py 的 version 用的是同一套规则，改这里要两边一起改 */
export function normalize(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/[ \t\n]+$/, '') + '\n'
}

/** 和 `wb_chat.py version` 的算法一致：规范化后的脚本全文的 SHA-256 前 8 位 */
export function scriptVersion(scriptText) {
  return createHash('sha256').update(normalize(scriptText), 'utf8').digest('hex').slice(0, 8)
}

/** 真实的接入地址等于电脑的控制权，不能进仓库：模板或脚本里出现就拒绝生成 */
function assertNoAddress(name, text) {
  if (/\/mcp\/wb_[A-Za-z0-9_-]{16,}/.test(text) || /\bwb_[A-Za-z0-9_-]{32}\b/.test(text)) {
    throw new Error(`${name} 里有像接入地址或令牌的内容，不能写进仓库`)
  }
}

export function build(templateText, scriptText) {
  const template = normalize(templateText)
  const script = normalize(scriptText)
  assertNoAddress('onboarding.template.txt', template)
  assertNoAddress('wb_chat.py', script)
  const slots = template.split('\n').filter((line) => line === SCRIPT_SLOT).length
  if (slots !== 1) throw new Error(`模板里要有且只有一行 ${SCRIPT_SLOT}（现在 ${slots} 行）`)
  if (!template.trimEnd().endsWith(SCRIPT_SLOT)) throw new Error(`${SCRIPT_SLOT} 必须是模板的最后一行：AI 是把「最后一节」整段存成脚本的`)
  if (script.includes(SCRIPT_SLOT) || script.includes(SHA_SLOT)) throw new Error('wb_chat.py 里不能出现模板的占位符')
  if (!script.startsWith('#!')) throw new Error('wb_chat.py 第一行应该是 #! 开头')
  const sha8 = scriptVersion(script)
  // 先填版本号，最后再放脚本：脚本原文不参与任何替换
  // 脚本标题行和脚本之间不留空行：AI 截取「最后一节」时常把空行一起存进去（wb_chat.py version 也容忍开头空行，双保险）
  const head = template.slice(0, template.lastIndexOf(SCRIPT_SLOT)).replace(/\n+$/, '\n').split(SHA_SLOT).join(sha8)
  return { text: head + script, sha8 }
}

function main() {
  const check = process.argv.includes('--check')
  const { text, sha8 } = build(readFileSync(TEMPLATE, 'utf8'), readFileSync(SCRIPT, 'utf8'))
  if (check) {
    const current = existsSync(OUTPUT) ? readFileSync(OUTPUT, 'utf8') : null
    // 按内容比，不比换行符：git 开着 autocrlf 的机器上检出来是 CRLF
    if (current === null || normalize(current) !== text) {
      console.error('接入说明不是最新的：改过 wb_chat.py 或模板后要重新跑 node clients/web-ai/build-doc.mjs')
      process.exit(1)
    }
    console.log(`接入说明是最新的（脚本版本 ${sha8}）`)
    return
  }
  writeFileSync(OUTPUT, text, 'utf8')
  console.log(`已生成 ${OUTPUT}（脚本版本 ${sha8}，${text.split('\n').length - 1} 行）`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main()
  } catch (err) {
    // 缺文件、模板不合规矩、里面有地址：一行说清楚，不甩调用栈
    console.error(err && err.code === 'ENOENT' ? `找不到 ${err.path}` : String(err && err.message ? err.message : err))
    process.exit(1)
  }
}
