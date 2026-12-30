# magpie-wps-lingxi-aigc-fix（修复版 · 2026-12-31）

项目状态：修复版，2026-12-31 更新，版本 `0.3.6-agent-fix.1`。

基于 `@johorion/magpie-wps-lingxi` 0.3.9 的会话隔离实现（`conversationThreadId` / `chatRunKey` / `ensureRun(cache)`）与 `@kevinfx/magpie-wps-lingxi` 社区分支整理。供应商 ID 保持 `wps-lingxi`，已导入的账号、路由分组、模型名直接沿用。

## 一句话结论

默认只走桌面 `agent-runtime` 平面：原生 `messages` / `tools` / `tool_calls`。网页 `aigc` 平面与 `cowork_web` WS 建群通道默认停用。

## 这一版改了什么

| 项目 | 行为 |
| --- | --- |
| 默认对话通路 | 桌面 `agent-runtime` 平面：`cowork/sessions` → `credits/runs` → `agent-runtime/chat/completions` |
| 网页 `aigc` 平面 | 默认关闭；仅 `MAGPIE_LINGXI_PLANE=web`（或 `aigc`）时启用，用于排障 |
| `cowork_web` WS 建群通道 | 停用：`runGroupTaskConversation` 直接返回 `{ ok: false, detail: "已禁用网页 WS 建群通道（不走网页通道）" }`，`group_chat` 任务保持 `incomplete` |
| 会话 / run 隔离 | 带稳定 `thread_id` 按 thread 复用同一 session/run；缺 `thread_id` 每次新建（修 409 `ResourceConflict`） |
| 账号冷却 | 额度耗尽 15 分钟（对外 HTTP 429 + `quota_exhausted`）、上游 429 冷却 60 秒、`PermissionDenied` 冷却 180 秒 |
| 提示词预算 | 整轮 320KB、单条 48KB，超限从最老历史裁剪并留标记 |
| 模型目录 | 15 个实测真实 id（见下表） |

## 背景：403 与两条通路

2026-11 之后部分 WPS 账号在桌面 `agent-runtime` 平面收到：

```json
{"code":"PermissionDenied","message":"无权限"}
```

2026-12-30 的 `0.3.6-aigc-fix.1` 曾把默认对话切到网页 `aigc` 平面（纯 HTTP SSE + 提示词级工具桥）来绕开这个 403。后续真号对比确认：这个 403 是**账号级**的——同一时间桌面号走桌面平面返回 HTTP 200，而报 403 的账号换 IP、换签名、换平面仍是 403。网页 `aigc` 平面的工具调用是有损降级（靠 `<|FunctionCallBegin|>` 信封解析），`cowork_web` 又是网页端 WS 通道，两条都偏离桌面客户端真实行为。

所以这一版：

- 默认回到桌面 `agent-runtime` 平面，工具调用走原生协议；
- 网页 `aigc` 平面只留作 `MAGPIE_LINGXI_PLANE=web` 的排障开关；
- `cowork_web` WS 建群通道整段停用；
- 对仍然报 403 `PermissionDenied` 的账号，插件原样透传上游错误并按账号冷却 180 秒，交给 Magpie 轮换到下一个账号。

## 默认请求链路（桌面 agent-runtime）

```text
1. POST /api/aioffice/v1/cowork/sessions                 建会话，client_type=lingxi_claw
2. POST /api/public/v1/credits/runs                      领 run
3. POST /api/public/v1/agent-runtime/chat/completions    SSE 对话（原生 messages / tools）
```

- 域名默认 `https://lingxi.wps.cn`；kdocs 账号登录后由 `probeBase` 切到 `https://lingxi.kdocs.cn`。
- 请求 Cookie 默认追加桌面客户端设备段：`x-kso-app-name=win-lingxi-desktop; x-kso-app-version=1.3.31; x-kso-device-id=<sha256("magpie-lingxi-device") 的 64 位十六进制>`。设 `MAGPIE_LINGXI_NO_KSO=1` 时只发原始 Cookie。
- 工具 schema 会先压平（`anyOf` / `oneOf` / `allOf` / `$ref` / `const` / `not` / `type` 数组等），`tool_choice` 对象与工具名字符串统一压成上游认的 `auto` / `none` / `required`，`tool_calls[].function.arguments` 传对象时串行化成 JSON 字符串。
- 内联图片在这条通路上游会回 400，插件把它换成一句文字说明。
- 签到里的「客户端 / 专家模式」对话走 `runTaskConversation`：同样 `ensureRun` + `requestAgent`，并 `PUT /api/public/v1/sessions/{id}/execution_status` 上报 `running`（lease 90 秒）/ `completed`。
- 群聊任务（`action=group_chat`）原本依赖 `cowork_web` WS 建群，这一版保持 `incomplete`；每日签到与其余一次性任务照常领取。

## 会话与 run 隔离（409 ResourceConflict 修复）

上游 `credits/runs` 在同一个 run 仍处于活动状态或刚结束时被再次使用，会返回 `409 ResourceConflict`。旧逻辑把「账号 + 模型 + client_type + session_mode」当成缓存键，连续两个没有 `thread_id` 的请求会命中同一个 run，第二个就 409。现在的规则：

1. `conversationThreadId(body)` 依次取 `client_metadata.thread_id` → `metadata.thread_id` → `thread_id` → `conversation_id`，取第一个非空、长度 ≤ 512 的字符串并 `trim()`。
2. `chatRunKey(cookie, model, clientType, sessionMode, body)` 生成缓存键：
   - 有 `thread_id`：`<账号指纹>|<model>|<client_type>|<session_mode>|thread:<identityOf(thread_id)>`，`cache: true`。同一个 thread 的后续请求复用同一 session/run，多轮上下文连续（单测里第二次请求的 `messages[0].content` 是「继续」，命中同一个 run）。
   - 缺 `thread_id`：`<账号指纹>|<model>|<client_type>|<session_mode>|request:<Date.now()>:<自增序号>`，`cache: false`。每次请求新建 session + 新建 run，互不串线。
3. `identityOf(text) = sha256(text).hex.slice(0, 16)`；run 缓存 TTL 1 小时（`RUN_TTL_MS = 3600000`）。
4. `ensureRun(cookie, key, model, title, signal, extra, runExtra, cache = true)`：`cache=false` 时跳过 `runs.get` 与 `runs.set`。
5. 缓存 run 收到 HTTP 403 `PermissionDenied`：清掉缓存并原样抛给上层，同时记账号冷却 180 秒。
6. stale run 报错（`looksLikeStaleRun`）：重建一次 run 并重试同一请求。
7. 签到任务会话 `runTaskConversation`：key 为 `<账号指纹>|task:<model>|<client_type>|<session_mode>|<Date.now()>:<自增序号>`，`cache=false`，每次新建。

## 账号冷却

Magpie 按响应状态轮换账号。插件再把已知坏账号短暂记在内存里，避免一次批量请求把每个坏账号都真实打一遍：

| 触发条件 | 冷却时长 | 对外状态 / code | 环境变量（毫秒） |
| --- | --- | --- | --- |
| 上游返回额度耗尽（`智点额度已用完` / `quota_exhausted` / `insufficient_quota`） | 15 分钟 | HTTP 429 + `quota_exhausted` | `MAGPIE_LINGXI_COOLDOWN_QUOTA_MS`（默认 900000） |
| 上游 HTTP 429 / `too many requests` / `rate limit` | 60 秒 | 429 + `account_cooldown` | `MAGPIE_LINGXI_COOLDOWN_RATE_MS`（默认 60000） |
| HTTP 403 + `PermissionDenied` / 无权限 | 180 秒 | 原状态透传，账号记冷却 | `MAGPIE_LINGXI_COOLDOWN_DENIED_MS`（默认 180000） |

- 冷却时长上限 24 小时；冷却只作用于对话入口（`fetch` 入口与 `aigcCreateSession`），签到、额度查询、模型目录、手动重新登录照常。
- 额度耗尽映射成 HTTP 429 后，Magpie 会按限流语义立刻轮换下一个账号，而不是把账号标成凭据过期。

## 模型目录（15 个，2026-12-31 实测）

| 模型 id | 名称 | 上下文 | max_new_tokens | 倍率 | 推理强度档位 |
| --- | --- | --- | --- | --- | --- |
| `deepseek-v4.1-flash-1214` | DeepSeek V4.1 Flash | 1048576 | 393216 | 0.12x | low / high / max |
| `deepseek-v4-pro-0813` | DeepSeek V4 Pro | 1048576 | 393216 | 0.40x | low / high / max |
| `qwen3.8_flash` | Qwen3.8-Flash | 1048576 | 131072 | 0.08x | low / high / max |
| `qwen4_max` | Qwen4-Max | 1000000 | 262144 | 0.65x | low / high / max |
| `mimo-v2.6-pro` | Xiaomi MiMo-V2.6 Pro | 1048576 | 131072 | 0.10x | — |
| `GLM-5.4` | GLM-5.4 | 1048576 | 131072 | 0.75x | low / high / max |
| `GLM-5.3-Flash` | GLM-5.3-Flash | 1048576 | 131072 | 0.11x | low / high / max |
| `GLM-5.3` | GLM-5.3 | 1048576 | 131072 | 0.75x | low / high / max |
| `minimax_m4` | MiniMax-M4 | 1000000 | 262144 | 0.32x | low / high / max |
| `doubao-seed-2-2-turbo-261215` | Seed-2.2-Turbo | 1048576 | 262144 | 0.40x | low / high / max |
| `coze-2-2-turbo-261215` | Coze-2.2-Turbo | 1048576 | 262144 | 0.40x | low / high / max |
| `kimi-k3.2-flash` | Kimi-K3.2-Flash | 1048576 | 1048576 | 0.06x | low / high / max |
| `kimi-k3.1-pro` | Kimi-K3.1-Pro | 1048576 | 1048576 | 1.10x | low / high / max |
| `hy4` | Hy4 | 1048576 | 65536 | 0.40x | — |
| `hy4-flash` | Hy4-Flash | 1048576 | 65536 | 0.04x | — |

`auto`、`plan_pro`、`plan_max` 是会话模式，不是 `credits/runs` 的 model_id，已从模型目录剔除。在线目录来自桌面端 `/api/aioffice/v1/sessions/plans`，请求失败时回落到这份内置快照。

## 提示词预算

桌面 `agent-runtime` 的模型标称 1M 上下文，但整轮请求（消息 + 工具 schema + `max_tokens`）共用总容量，超了上游直接回 400「输入与申请的输出预算超过模型总上下文容量」。默认值：

- 整轮上限 320KB：`MAGPIE_LINGXI_MAX_PROMPT_KB`（默认 320，下限 32）。超限时从最老的一端丢历史，保留 system 与最近消息，并插入一行「已省略 N 条历史」标记。
- 单条上限 48KB：`MAGPIE_LINGXI_MAX_MESSAGE_KB`（默认 48，下限 4）。单条超长时掐头去尾，而不是整条丢掉。
- 裁剪时把孤儿 `tool` 结果一并清掉；固定开销本身就超限时至少保留一条消息。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MAGPIE_LINGXI_PLANE` | 未设置 = 桌面 `agent-runtime` | 设为 `web` 或 `aigc` 时切到网页 `aigc` 排障通道 |
| `MAGPIE_LINGXI_NO_KSO` | 未设置 | 设为 `1` 时不追加 `x-kso-*` 设备 Cookie 段 |
| `MAGPIE_LINGXI_MAX_PROMPT_KB` | `320` | 整轮提示词上限（KB），下限 32 |
| `MAGPIE_LINGXI_MAX_MESSAGE_KB` | `48` | 单条消息上限（KB），下限 4 |
| `MAGPIE_LINGXI_COOLDOWN_QUOTA_MS` | `900000` | 额度耗尽冷却，毫秒，上限 86400000 |
| `MAGPIE_LINGXI_COOLDOWN_RATE_MS` | `60000` | 上游 429 冷却，毫秒 |
| `MAGPIE_LINGXI_COOLDOWN_DENIED_MS` | `180000` | `PermissionDenied` 冷却，毫秒 |
| `MAGPIE_LINGXI_TEMP_DAYS` | `15` | 距到期 ≤ N 天的积分算临时积分 |
| `MAGPIE_LINGXI_BROWSER` | 自动探测 | 浏览器登录用的 Chromium 内核 exe 路径 |
| `MAGPIE_LINGXI_HOME` | 自动探测 | 灵犀客户端数据目录，用于「导入本机客户端账号」 |
| `MAGPIE_LINGXI_TOOL_BRIDGE` | 开启 | 仅网页 `aigc` 排障通道的提示词工具桥，设 `0` 关闭 |
| `MAGPIE_LINGXI_THINKING` | 未设置 | 仅网页 `aigc` 排障通道：`auto` / `disabled` / `off` 覆盖 thinking 字段 |
| `MAGPIE_LINGXI_WITH_MCP` | 未设置 | 仅网页 `aigc` 排障通道：设为 `1` 时带 `with_mcp: true` |

## 安装

把仓库目录复制到 Magpie 的插件目录：

```text
<magpie-config>/plugins/node_modules/magpie-wps-lingxi-aigc-fix/
```

目录里至少要有：

```text
index.mjs
package.json
registry-entry.json
```

然后重启 Magpie。Docker 部署（本项目实测环境）的插件目录是：

```text
/var/lib/docker/volumes/magpie-config/_data/magpie/plugins/node_modules/@johorion/magpie-wps-lingxi/
```

覆盖后把属主改成容器运行用户（`chown 65532:65532`）再 `docker restart magpie`。面板里点「更新」会拉回官方 0.3.9，覆盖前先备份旧目录。

## 回归与实测（2026-12-31）

离线回归（仓库根目录，Node v22.21.0）：

```text
node --check index.mjs   OK
node --test              tests 180 / pass 178 / fail 0 / skipped 2 / 约 1.3s
```

跳过的 2 项是 `tests/live.test.mjs` 的真上游用例，没有 `WPS_LINGXI_COOKIE` 时自动 skip。新增的 2 条 409 回归用例：

- `requests without a stable thread_id each create a fresh session/run (409 regression)`：两次无 `thread_id` 请求 → `sessions=2`、`runs=2`，`x-cc-run-id` 依次 `fresh-r1` / `fresh-r2`。
- `requests with the same stable thread_id reuse one session/run for context`：两次带 `client_metadata.thread_id: "conv-thread-abc"` → `sessions=1`、`runs=1`，第二次 `messages[0].content` 为「继续」。

真号实测（桌面账号，`MAGPIE_LINGXI_PLANE` 未设置 = 默认桌面平面，5/5 PASS）：

| 用例 | 结果 | 耗时 | 返回摘要 | usage（prompt / completion / total） |
| --- | --- | --- | --- | --- |
| 非流式 `deepseek-v4.1-flash-1214` | HTTP 200 | 1382 ms | content「你好」，`finish=stop`，cached=128 | 178 / 2 / 180 |
| 流式 | HTTP 200 | 1422 ms | `text/event-stream; charset=utf-8`，6 帧，`finish=stop`，`[DONE]`，content「流式通道」，reasoningBytes=89 | 181 / 61 / 242 |
| tools | HTTP 200 | 1284 ms | `tool_calls=1`，`get_weather`，args 为合法 JSON `{"city": "北京"}`，`finish=tool_calls` | — |
| `reasoning_effort=max` + `qwen4_max` | HTTP 200 | 2822 ms | content「你好」，reasoningBytes=371，`finish=stop` | 179 / 94 / 273 |
| 长上下文 329.1KB | HTTP 200 | 1696 ms | content「收到」，warn=已省略 1 条历史、截断 0 条长消息 | 61101 / 14 / 61115 |

说明：以上数据来自桌面账号。其他账号若仍回 403 `PermissionDenied`，那是上游按账号判定的结果，与插件默认通路无关；插件会原样透传并冷却该账号 180 秒。

## 来源与许可证

代码基于 [Sliverkiss/magpie-wps-lingxi](https://github.com/Sliverkiss/magpie-wps-lingxi) 的 `main` 分支快照与 `@johorion/magpie-wps-lingxi` 0.3.9 的会话隔离实现整理，原始项目是 `@kevinfx/magpie-wps-lingxi` 的社区分支。本仓库按上游 MIT 许可证发布，详见 [LICENSE](./LICENSE)。
