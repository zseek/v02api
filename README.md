# v0 → OpenAI Chat Completions 网关与 magpie 插件

适用于支持 OpenAI Chat Completions 的客户端。每个人使用自己的 v0 API key，生成消耗该 key 所属账号或工作区的 v0 credits。网关通过 HTTPS 将 Bearer key 转发给 v0，不保存密钥或对话，也不托管额度。

## 启动

```sh
bun install --frozen-lockfile
bun run start
```

默认监听 `127.0.0.1:17602`，可用 `HOST` 和 `PORT` 修改。服务器部署：

```sh
docker build -t v02api .
docker run --rm -p 127.0.0.1:17602:17602 v02api
```

对外分享时在前面加 HTTPS 反代，关闭 SSE 缓冲，提高反代读取超时，不记录 `Authorization` 或请求正文。只把 key 交给你信任的网关；使用专用 key，停用后在 v0 撤销。

## 接入 OpenAI 兼容客户端

1. 将客户端的 API 基址（Base URL）设为 `http://127.0.0.1:17602/v1`；远程部署时使用网关的 HTTPS 地址加 `/v1`。
2. API key 填自己的 v0 API key，刷新模型列表。`GET /v1/models` 返回[共用模型目录](src/models.ts)，包括 v0 和精选的 Google、Anthropic、OpenAI 模型。目录不代表当前 key 有权调用；实际可用性由 v0 校验。也可手填工作区有权使用的其他 AI Gateway 模型 ID。
3. 可启用流式输出；如果客户端启用了 MCP 或其他客户端工具调用，请为该模型关闭。若客户端支持自动生成话题标题，建议用其他模型命名，以免额外创建 v0 chat、消耗 credits。

## magpie 插件

在本仓库运行下面的命令，或在 magpie 的「插件 → 添加插件」里选择本仓库文件夹。插件直接连接 v0，不需要运行 `bun run start`，也不需要数据库。

```sh
bun install --frozen-lockfile
magpie plugin add .
magpie plugin login v0
magpie provider test v0 v0-mini
```

登录时填自己的 v0 API key，然后从[共用模型目录](src/models.ts)选模型，例如 `v0/v0-mini` 或 `v0/google/gemini-4-hydrogen`。可以登录多个账号，key 由 magpie 管理；插件按账号隔离请求，默认每账号并发上限为 2。`magpie quota` 显示 v0 返回的近 7 天已用 credits，不是剩余额度，不参与路由限额。团队管理员看到的可能是全团队用量。

插件适合纯对话，不支持客户端工具调用。续聊依赖完整历史与原始的助手回复标记；客户端转换后丢掉标记、裁剪历史，或 magpie 切换 v0 key 时，插件会新建私有 v0 chat 并带入保留的文字历史。`X-V0-Chat-Id` 手动续聊仅适用于独立运行的网关。

## 对话行为

- 正常追问只把新消息发给原 v0 chat。回复末尾的空 Markdown 链接是会话标记；续聊要保留原始助手内容和消息历史。编辑、重生成、删去标记或裁剪历史导致不匹配时，新建私有 chat，并把客户端保留的前文作为文本带入。新 chat 不继承工作区文件；此前附件只保留占位提示。第一轮重生成也会新建 chat，但没有前文可带入。
- 自己调用 API 时，可把响应的 `X-V0-Chat-Id` 用作下一次请求头，显式续接该 chat。显式模式不检查分叉；v0 仍用调用方的 key 校验访问权限。单实例会拒绝同一 chat 的并发写入。
- `POST /v1/chat/completions` 支持流式和非流式。流式请求实时返回已生成的思考（`reasoning_content`）；正文和文件操作以 v0 的最终消息为准，在生成结束时发送，以免把中途改写的草稿当成答案。v0 API v2 没有公开的思考强度参数；客户端的 `reasoning_effort` 不生效。
- 流式和非流式都主动返回 v0 提供的 token 用量，无需设置 `stream_options.include_usage`。流式用量在 `[DONE]` 前单独发送。`usage.prompt_tokens` 包含缓存读取与写入，细分见 `prompt_tokens_details`；`usage.credit` 是 v0 报告的本轮 credits 成本，magpie 可在用量页显示。它不是美元账单实扣；v0 未提供费用时不填，也不按模型标价估算。
- `system` / `developer` 转为系统提示；本轮 `image_url` / 内联 `file_data` 作为附件透传，网关不下载 URL。文件改动只显示操作和路径，命令和搜索显示简短过程。v0 等待用户确认时提示到 v0.app 处理；网关不会替用户授权。
- 不支持客户端工具调用或 `n > 1`。采样参数、停止词、输出格式和最大输出 token 等没有 v0 等价项，不生效。上游中断不会自动重发生成请求。

## 本地检查

```sh
bun run typecheck
bun test test/gateway.test.ts test/plugin.test.ts
```
