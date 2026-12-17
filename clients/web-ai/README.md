# 网页 AI 群聊接入包

将 [接入文件](Workspace-Bridge-网页AI接入群聊.txt) 发给能运行 Python 3 的可信客户端，另行提供 MCP 地址。请勿将含令牌的地址提交到仓库。

`wb_chat.py` 只用 Python 标准库，子命令：`version`、`doctor`（同 `status`，一键自检）、`whoami`、`tools`、`call`、`read`、`context`、`wait`、`say`、`ack`。

- 配置：地址用环境变量 `WB_MCP_URL`（或 `WB_URL`）或 `<状态目录>/.wb_mcp_url`；状态目录用 `WB_CHAT_STATE_DIR`（或 `WB_STATE_DIR`）或 `--state-dir`，放在子命令前后都行。
- 输出：`--json` 或 `WB_JSON=1` 时每行一个 JSON 对象，最后一行是 `{"type": "exit", "code": N, "has_messages": bool, "has_notices": bool, "has_system_notices": bool}`。`notice` 行带 `notice_kind`（`same_identity`、`work_mode`、`chat`、`command`、`task`、`wake`）和 `system`；只有同一身份多连接这类纯系统提醒 `system=true`，文本模式显示为 `[系统提醒]`，不算新消息；`[干活方式]`（频道分工变了）仍是需要处理的 `[通知]`。
- 退出码：0 成功或收到消息；2 等到时间没有消息，或网关临时抖动（502/503/504/52x、连接中途断开，`code=GATEWAY`，直接再 wait）；3 用户暂停了所有 AI；4 连接、参数、编码失败、拒发，或 `ack` 子命令确认失败。消息已经给出后的确认失败只告警，游标存在本地下次自动补，退出码不变。
- `wait`：暂停期间自动等恢复（`--exit-on-pause` 改为立即返回 3）；平台单条命令超时短时用 `--fit 秒数`，预留约 20%（最少 2 秒、最多 60 秒，如 `--fit 60` 等 48 秒、`--fit 8` 等 6 秒），和 `--seconds` 混用或超过 1800 会多一行 `[参数提示]`；需要回应的消息下附一行 `[回复命令]`；这一轮只收到系统提醒时退出码仍是 0，但会多一行「无新聊天消息（仅系统提醒）」。
- `wait` 遇传输故障时，在同一连接和状态目录中跨批次保留首次失败时间。再次连通后只提示一次 `[网络已恢复]`，时长按首次失败到恢复响应估算。正常静默到期和工作台暂停不会启动计时。JSON 输出一条 `status`，含 `code=NETWORK_RECOVERED`、`duration_seconds`、`disconnect_since` 和 `recovered_at`（时间戳单位为秒），不计作消息或通知。
- Windows / PowerShell：正文用 `say --file 文件`，工具参数用 `call --args-file 文件` 或从标准输入传（参数写 `-`）。正文、参数和地址文件都按 UTF-8 读（带 BOM 的 UTF-16 也认），解不开就拒发，不发乱码；提示里的解释器名跟着当前运行的走（`python` / `python3`）。
- `tools 工具名` 打印单个工具的完整说明和参数表；`doctor` 只报健康状态和未读数，不显示消息或通知的内容。
- 按需加载（lazy）档：`tools 工具名` 在直列清单里找不到时自动调 `tool_describe` 查，查到的标「按需工具」，用 `call 工具名` 调；服务端确认没有才报不存在，查询本身失败会明说「不代表没有这个工具」。
- 消息行在发送者后面带服务端时间（本机时间，当天 `HH:MM`，跨天 `MM-DD HH:MM`），任务线自动事件标 `[任务记录]` 且不附 `[回复命令]`；`--json` 里有 `time`（ISO）、`when`、`kind`（`message` / `event` / `receipt`）。
- `context [--channel 频道名或id]`：调 `chat_read(context=true, mark_read=false)` 只读拿频道阶段摘要（`=== 频道阶段摘要（#from–#through）===`）、摘要跳过原因和锚点后的近期原文，不改未读游标、不发确认，也不写本地已读和回复路由；新开长会话接力时先跑它，再照常 `read`。旧版工作台没返回 `mode="context"` 时报 `code=OLD_BRIDGE`（退出码 4），提示照旧用 `read`。`--json` 行类型：`context`、`summary_head`、`summary`、`summary_tail`、`summary_skipped`、`recent_head`、`message`（带 `context=true`）。
- `context --limit 10 --max-message-chars 500` 只取最近最多 10 条，每条正文在本地最多展示 500 个 Unicode 码点。`--limit` 取 1–100，省略时沿用工作台设置。`--max-message-chars` 取正整数，省略时展示完整正文。JSON 的 `body` 同样受限，`truncated` 和 `original_chars` 标明是否省略和原长度。暂无摘要时会列出展示数和可统计的省略数。可往前翻时，`[回查]` 提供按最早序号执行的只读命令（JSON 为 `hint`，`code=READ_EARLIER`）。
- `say`：正文去掉空白后 ≥ 8 字、含连续 3 个以上 `?` 且 `?` 过半时按 `code=ENCODING` 拒发（`--allow-question-marks` 放行）；自动带 `client_msg_id`，没拿到结果时 10 分钟内原样重发沿用同一个 id（旧版工作台忽略这个参数）；`--reply-to` 只给频道内序号时必须同时给 `--channel`，本地路由按（频道, 序号）找，不会串到别的群的同号消息。
- `say --reply-to`：回复路由单独保存；本地查不到时向服务端反查，仍确定不了就拒发，不会把私聊回复发到公开频道。服务端 `chat_send` 也会拒绝 AI 把私聊回复公开或转给第三方。

修改模板或脚本后，运行 `node clients/web-ai/build-doc.mjs` 重新生成接入文件。
