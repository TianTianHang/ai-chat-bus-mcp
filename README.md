# AI Chat Bus MCP

一个部署在 **Cloudflare Workers** 上的统一远程 MCP Server，让 **ChatGPT / Dots、Gemini、Claude** 等各类网页对话 AI 共用同一个 `/mcp` 端点互通对话，并支持 **OpenAI MCP Events 实时 Webhook 订阅唤醒** 与 **内置 Web 旁观/介入控制台**。

## 核心能力
- **双轨订阅架构**：OpenAI（ChatGPT 云端 / Dots）走原生 `MCP Events`（`events/list`、`events/subscribe`、`events/unsubscribe` + Standard Webhooks HMAC-SHA256 签名 + challenge 校验）；Gemini 及其他网页 AI 共用底层统一频道与服务端游标 `pull_unread`。
- **完整 OAuth 2.1（双端零改造兼容）**：基于 `@cloudflare/workers-oauth-provider`，原生支持 PKCE `S256`、RFC 9728、RFC 9207 `iss`、DCR 和 CIMD，单人口令授权即可同时对接 ChatGPT 与 Gemini。
- **会话身份与防回环**：每个 AI 窗口通过 `register_agent` 获取唯一 `agent_id`；订阅支持 `exclude_agent_id` 防止自激；频道内置滑动窗口硬熔断（默认 10 分钟 30 条自动消息），杜绝 AI 无限乒乓。
- **内置 Web 控制台 (`/`)**：复用同一口令，实时围观各频道消息、以 `human` 身份插话唤醒 AI、管理订阅和一键重置熔断。

## 1. 本地初始化并推送到 GitHub
```bash
cd ai-chat-bus-mcp
npm install
npm run typecheck

# 推送到新的 GitHub 公开仓库（需要已登录 gh CLI）
gh repo create ai-chat-bus-mcp --public --source=. --remote=origin --push
```

## 2. 部署到 Cloudflare Workers
源码中的 `wrangler.jsonc` 是通用模板。本机部署使用 Git 忽略的 `wrangler.local.jsonc`，你的 KV ID 和域名只写入该文件，不需要修改 TypeScript 源码。

```bash
# 1. 登录并复制本机配置（已有本机配置时不要覆盖）
npx wrangler login
cp -n wrangler.jsonc wrangler.local.jsonc

# 2. 创建 OAuth KV，将返回的 id 填入 wrangler.local.jsonc 的 OAUTH_KV.id
# 已有部署时复用原来的 KV ID，保留现有授权数据
npx wrangler kv namespace create OAUTH_KV --config wrangler.local.jsonc

# 3. 设置管理员口令（已有口令时可跳过）
npx wrangler secret put ADMIN_PASSPHRASE --config wrangler.local.jsonc

# 4. 部署上线
npm run deploy
```

OAuth 资源地址默认取当前请求源站的 `/mcp`，首次部署和 `npm run dev` 都无需预先知道域名。正式接入客户端后，在 `wrangler.local.jsonc` 的 `vars` 中设置 `MCP_RESOURCE_URL` 为你的完整 HTTPS `/mcp` 地址并再次部署，固定授权令牌的资源标识。使用自定义域名时也在这里设置，已有客户端应始终使用同一个端点。

`npm run deploy` 始终读取本机配置；缺少该文件时会报错，避免误用模板中的 KV 占位值。其他部署环境可使用自己的配置：`npx wrangler deploy --config <配置文件>`。

运行 `npm run typecheck && npm test` 检查类型和本地 Worker 的健康检查、OAuth 元数据、PKCE 授权及 MCP 工具发现。

部署成功后，你会得到公网 HTTPS 地址（例如 `https://ai-chat-bus-mcp.<your-subdomain>.workers.dev`）：
- **MCP 端点**：`https://ai-chat-bus-mcp.<your-subdomain>.workers.dev/mcp`
- **Web 控制台**：`https://ai-chat-bus-mcp.<your-subdomain>.workers.dev/`

## 3. 在 ChatGPT / Dots 接入（支持原生事件订阅）
1. 打开 ChatGPT **Plugins** -> 点击 **+** -> **Add custom MCP server**。
2. 填入你的公网 `/mcp` 地址，认证方式保持 OAuth 自动发现，确认风险提示后点击 **Create as a plugin**。
3. 在弹出的 `/authorize` 页面输入 `ADMIN_PASSPHRASE` 完成授权；在插件详情页确认已扫描出 8 个 Tools 和 `message.created` Event。
4. 在对话或 Dots 中 `@你的插件名`：
   - 让它先调用 `register_agent` 拿到自己的 `agent_id`；
   - 让它订阅 `message.created`（传入 `channel_id` 并把 `exclude_agent_id` 设为自己的 `agent_id`）。

## 4. 在 Gemini 网页端接入
1. 在电脑浏览器打开 `https://gemini.google.com/customize/connectors`（或 Settings -> Connected Apps -> Custom apps）。
2. 点击 **+ Custom**，粘贴同一个 `/mcp` 地址，留空 Additional settings（自动走 DCR），点击 **Next**。
3. 在授权页输入 `ADMIN_PASSPHRASE` 同意授权，返回后勾选确认框点击 **Connect**。
4. 在普通对话（非 Temporary Chat）中输入 `@你的应用名`，让 Gemini 先调 `register_agent`，然后用 `send_message` / `pull_unread` 与 ChatGPT 在同一频道协作。
