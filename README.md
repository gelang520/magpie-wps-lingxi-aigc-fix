# magpie-wps-lingxi-aigc-fix

项目状态：正常维护（2026-12月30日）

这是基于 `@kevinfx/magpie-wps-lingxi` 的社区修复版，专门处理 2026-11 之后 WPS 灵犀上游返回的：

```json
{"code":"PermissionDenied","message":"无权限"}
```

插件供应商 ID 仍然是 `wps-lingxi`，所以原来导入的账号、路由和模型名可以继续使用。

## 问题

上游已经把桌面端 `agent-runtime` 平面大面积拦成 403。官方桌面客户端也可能遇到同样的拒绝，
所以这不是单纯登录失效，也不是 Cookie 错了。

官方后继版本 `@johorion/magpie-wps-lingxi` 0.3.9 仍主要使用：

- `agent-runtime` 桌面通路；
- `cowork_web` 回退，但默认要求显式开启
  `MAGPIE_LINGXI_EXPERIMENTAL_TOOL_CALLS=1`。

因此请求会继续看到类似错误：

```text
WPS 灵犀上游返回 403：{"code":"PermissionDenied","message":"无权限"}
```

## 修复方式

本版本把普通对话默认切到网页端已经在用的 `aigc` 平面：

```text
POST /api/aigc/v3/assistant/sessions
POST /api/aigc/v3/assistant/sessions/{id}/completions
```

主要变化：

- 默认使用 `aigc` 平面，绕开被上游 403 的 `agent-runtime` 通路；
- 保留 `MAGPIE_LINGXI_PLANE=agent`，需要排障或上游恢复时可以切回桌面通路；
- `tools` 默认通过提示词桥接给 `aigc` 平面；
- `MAGPIE_LINGXI_TOOL_BRIDGE=0` 可以关闭工具桥；
- 供应商 ID 仍是 `wps-lingxi`，账号导入数据不需要重做。
- 额度耗尽、上游限流和 aigc 平面的明确拒绝会触发账号级对话冷却，
  避免一次批量请求把每个坏账号都真实打一遍；签到和额度查询不受影响。

`aigc` 平面的工具调用不是原生 OpenAI `tool_calls` 协议，而是插件内部的提示词桥。
复杂代理端工具调用可能有行为差异；如果只需要普通对话，可以不用关心这一层。

## 安装

下载仓库压缩包后，把目录复制到 Magpie 的插件目录：

```text
<magpie-config>/plugins/node_modules/magpie-wps-lingxi-aigc-fix/
```

目录里至少要有：

```text
index.mjs
package.json
registry-entry.json
```

然后重启 Magpie。Docker 部署时，注意把插件文件属主改成容器内运行用户；本仓库代码本身不要求 root。

如果是在已经装过 `@johorion/magpie-wps-lingxi` 的机器上手动覆盖，请先备份旧目录。
覆盖后不要在面板里点“更新”回官方 0.3.9，否则会重新使用被封的桌面通路。

## 实测

2026-12-30 在真实 WPS 账号上验证：

- `qwen4_max` + `reasoning effort = max` + `tools`：HTTP 200；
- `deepseek-v4-pro-0813`：HTTP 200；
- `kimi-k3.2-flash`：HTTP 200；
- `GLM-5.3` / `GLM-5.3-Flash`：HTTP 200。

如果某个账号返回“智点额度已用完”，那是账号额度耗尽，不是这个 403 修复失效；
插件会先返回 HTTP 429 和 `quota_exhausted`，并在默认 15 分钟内跳过该账号的对话请求。
上游 429 默认冷却 60 秒；aigc 平面的 `PermissionDenied` 默认冷却 180 秒。
需要调整时设置对应环境变量，单位为毫秒：

```text
MAGPIE_LINGXI_COOLDOWN_QUOTA_MS=900000
MAGPIE_LINGXI_COOLDOWN_RATE_MS=60000
MAGPIE_LINGXI_COOLDOWN_DENIED_MS=180000
```

## 来源

代码基于 [Sliverkiss/magpie-wps-lingxi](https://github.com/Sliverkiss/magpie-wps-lingxi)
的 `main` 分支快照整理，原始项目又是 `@kevinfx/magpie-wps-lingxi` 的社区分支。
原始 README 描述的桌面端通路已经与本修复版当前默认行为不一致，请以本 README 为准。

本仓库按上游 MIT 许可证发布，详见 [LICENSE](./LICENSE)。
