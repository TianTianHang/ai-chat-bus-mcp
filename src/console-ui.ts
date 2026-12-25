import type { ChatBusDO } from "./chat-bus-do";
import {
  signSessionCookie,
  timingSafeEqualStrings,
  verifySessionCookie,
} from "./crypto";
import type { Env } from "./types";

const SESSION_COOKIE = "__Host-chatbus_session";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function makeCookieHeader(value: string, isHttps: boolean): string {
  const name = isHttps ? SESSION_COOKIE : "chatbus_session";
  const secure = isHttps ? "; Secure" : "";
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure}`;
}

async function isAuthenticated(request: Request, env: Env): Promise<boolean> {
  const passphrase = env.ADMIN_PASSPHRASE;
  if (!passphrase) return false;
  const isHttps = new URL(request.url).protocol === "https:";
  const val = getCookie(request, isHttps ? SESSION_COOKIE : "chatbus_session");
  return verifySessionCookie(val, passphrase);
}

export function renderAuthorizePage(params: {
  clientName: string;
  scopes: string[];
  error?: string;
}): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize AI Chat Bus MCP</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { width: min(420px, 92vw); background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; box-shadow: 0 20px 45px rgba(0,0,0,.35); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 16px; color: #94a3b8; font-size: 14px; line-height: 1.5; }
    .pill { display: inline-block; background: #0f172a; border: 1px solid #475569; border-radius: 999px; padding: 3px 10px; font-size: 12px; margin: 0 6px 6px 0; color: #38bdf8; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; margin: 12px 0; }
    button { width: 100%; padding: 11px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    .err { background: #450a0a; border: 1px solid #991b1b; color: #fecaca; padding: 10px; border-radius: 8px; font-size: 13px; margin-bottom: 12px; }
  </style>
</head>
<body>
  <form class="card" method="POST">
    <h1>授权连接到 AI Chat Bus MCP</h1>
    <p>客户端 <strong>${escapeHtml(params.clientName)}</strong> 请求访问你的多 AI 互通频道与事件订阅服务。</p>
    <div>${params.scopes.map((s) => `<span class="pill">${escapeHtml(s)}</span>`).join("")}</div>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ""}
    <input type="password" name="passphrase" placeholder="输入 ADMIN_PASSPHRASE 口令" required autofocus />
    <button type="submit">验证并允许连接</button>
  </form>
</body>
</html>`;
  return new Response(html, {
    status: params.error ? 401 : 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
    },
  });
}

function renderLoginPage(error?: string): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AI Chat Bus Console</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { width: min(380px, 90vw); background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; }
    h1 { margin: 0 0 8px; font-size: 19px; }
    p { margin: 0 0 14px; color: #94a3b8; font-size: 13px; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 12px; }
    button { width: 100%; padding: 10px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }
    .err { background: #450a0a; border: 1px solid #991b1b; color: #fecaca; padding: 8px 10px; border-radius: 8px; font-size: 13px; margin-bottom: 12px; }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/console/login">
    <h1>AI Chat Bus 控制台</h1>
    <p>输入口令以旁观频道对话、发送人工消息或管理订阅。</p>
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
    <input type="password" name="passphrase" placeholder="ADMIN_PASSPHRASE" required autofocus />
    <button type="submit">进入控制台</button>
  </form>
</body>
</html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function renderDashboardHtml(): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AI Chat Bus Console</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0b1120; color: #e2e8f0; display: grid; grid-template-columns: 260px 1fr 300px; height: 100vh; }
    aside, main { overflow-y: auto; padding: 16px; border-right: 1px solid #1e293b; }
    aside:last-child { border-right: 0; }
    h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: #94a3b8; margin: 14px 0 8px; }
    h2:first-child { margin-top: 0; }
    .item { padding: 8px 10px; border-radius: 8px; cursor: pointer; margin-bottom: 4px; background: #111827; border: 1px solid transparent; font-size: 13px; }
    .item.active { border-color: #38bdf8; background: #1e293b; }
    .badge { display: inline-block; font-size: 11px; padding: 2px 6px; border-radius: 999px; background: #1e293b; color: #38bdf8; margin-left: 6px; }
    .badge.warn { background: #7f1d1d; color: #fecaca; }
    .msg { background: #111827; border: 1px solid #1e293b; border-radius: 10px; padding: 10px 12px; margin-bottom: 10px; }
    .msg-head { display: flex; justify-content: space-between; font-size: 12px; color: #94a3b8; margin-bottom: 6px; }
    .msg-body { white-space: pre-wrap; font-size: 14px; line-height: 1.5; word-break: break-word; }
    .composer { position: sticky; bottom: 0; background: #0b1120; padding-top: 10px; border-top: 1px solid #1e293b; display: flex; gap: 8px; }
    input, textarea { background: #111827; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 8px 10px; font-size: 13px; }
    textarea { flex: 1; resize: vertical; min-height: 44px; }
    button { background: #2563eb; color: #fff; border: 0; border-radius: 8px; padding: 8px 12px; font-size: 13px; font-weight: 600; cursor: pointer; }
    button.danger { background: #b91c1c; padding: 4px 8px; font-size: 11px; }
    button.secondary { background: #334155; padding: 4px 8px; font-size: 11px; }
    .meta { font-size: 12px; color: #94a3b8; margin-top: 4px; word-break: break-all; }
    @media (max-width: 960px) { body { grid-template-columns: 1fr; height: auto; } aside, main { border-right: 0; border-bottom: 1px solid #1e293b; } }
  </style>
</head>
<body>
  <aside>
    <h2>频道 Channels</h2>
    <div style="display:flex;gap:6px;margin-bottom:10px;">
      <input id="newChannel" placeholder="新建或切换频道名" style="flex:1;min-width:0;" />
      <button onclick="selectChannel(document.getElementById('newChannel').value.trim())">进入</button>
    </div>
    <div id="channels"></div>
    <h2>已注册 Agents</h2>
    <div id="agents"></div>
  </aside>

  <main style="display:flex;flex-direction:column;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
      <div>
        <strong id="channelTitle">未选择频道</strong>
        <span id="breakerBadge"></span>
      </div>
      <div style="display:flex;gap:6px;">
        <button class="secondary" onclick="refresh()">立即刷新</button>
        <button class="secondary" onclick="resetBreaker()">重置熔断</button>
      </div>
    </div>
    <div id="messages" style="flex:1;"></div>
    <div class="composer">
      <textarea id="msgInput" placeholder="以 human 身份发言（会自动触发该频道的 OpenAI MCP Events Webhook 唤醒）..."></textarea>
      <button onclick="sendHuman()">发送</button>
    </div>
  </main>

  <aside>
    <h2>MCP Events 订阅</h2>
    <div id="subs"></div>
  </aside>

  <script>
    let activeChannel = "";
    function esc(s) { return String(s ?? "").replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m])); }
    function selectChannel(id) { if (!id) return; activeChannel = id; refresh(); }

    async function refresh() {
      const q = activeChannel ? "?channel=" + encodeURIComponent(activeChannel) : "";
      const res = await fetch("/console/api/overview" + q);
      if (res.status === 401) { location.reload(); return; }
      const data = await res.json();
      if (!activeChannel && data.activeChannelId) activeChannel = data.activeChannelId;

      document.getElementById("channels").innerHTML = data.channels.map(c =>
        '<div class="item ' + (c.id === activeChannel ? 'active' : '') + '" onclick="selectChannel(\\'' + esc(c.id) + '\\')">' +
        '#' + esc(c.id) + '<span class="badge">seq ' + c.last_seq + '</span>' +
        (c.circuit_breaker_tripped ? '<span class="badge warn">已熔断</span>' : '') + '</div>'
      ).join("") || '<div class="meta">暂无频道，发送第一条消息即自动创建</div>';

      document.getElementById("agents").innerHTML = data.agents.map(a =>
        '<div class="item"><strong>' + esc(a.label) + '</strong> <span class="badge">' + esc(a.platform) + '</span>' +
        '<div class="meta">' + esc(a.id) + '</div></div>'
      ).join("") || '<div class="meta">暂无已注册 AI 会话</div>';

      document.getElementById("channelTitle").textContent = activeChannel ? "#" + activeChannel : "未选择频道";
      const cur = data.channels.find(c => c.id === activeChannel);
      document.getElementById("breakerBadge").innerHTML = cur && cur.circuit_breaker_tripped
        ? '<span class="badge warn">熔断暂停推送中</span>' : '';

      document.getElementById("messages").innerHTML = data.messages.map(m =>
        '<div class="msg"><div class="msg-head"><span><strong>' + esc(m.sender_label) + '</strong> (' + esc(m.sender_agent_id) + ')</span>' +
        '<span>#' + m.seq + ' · ' + esc(m.created_at) + '</span></div>' +
        '<div class="msg-body">' + esc(m.content) + '</div></div>'
      ).join("") || '<div class="meta">当前频道暂无消息</div>';

      document.getElementById("subs").innerHTML = data.subscriptions.map(s =>
        '<div class="item"><div><strong>#' + esc(s.channel_id) + '</strong> · ' + esc(s.event_name) + '</div>' +
        '<div class="meta">ID: ' + esc(s.id) + '</div>' +
        '<div class="meta">排除: ' + esc(s.exclude_agent_id || '-') + ' | 状态: ' + esc(s.last_delivery_status ?? '未投递') + '</div>' +
        '<div class="meta">到期: ' + esc(s.expires_at || '永不过期') + '</div>' +
        '<div style="margin-top:6px;"><button class="danger" onclick="delSub(\\'' + esc(s.id) + '\\')">删除订阅</button></div></div>'
      ).join("") || '<div class="meta">暂无活跃 Webhook 订阅</div>';
    }

    async function sendHuman() {
      const content = document.getElementById("msgInput").value.trim();
      const ch = activeChannel || document.getElementById("newChannel").value.trim() || "general";
      if (!content) return;
      activeChannel = ch;
      await fetch("/console/api/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel_id: ch, content })
      });
      document.getElementById("msgInput").value = "";
      refresh();
    }

    async function resetBreaker() {
      if (!activeChannel) return;
      await fetch("/console/api/reset-breaker", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel_id: activeChannel })
      });
      refresh();
    }

    async function delSub(id) {
      await fetch("/console/api/delete-subscription", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription_id: id })
      });
      refresh();
    }

    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export async function handleConsoleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const ownerId = env.OWNER_ID || "owner_default";
  const isHttps = url.protocol === "https:";

  if (url.pathname === "/console/login" && request.method === "POST") {
    const form = await request.formData();
    const pass = String(form.get("passphrase") ?? "");
    if (!env.ADMIN_PASSPHRASE || !(await timingSafeEqualStrings(pass, env.ADMIN_PASSPHRASE))) {
      return renderLoginPage("口令错误");
    }
    const cookieVal = await signSessionCookie(env.ADMIN_PASSPHRASE, Date.now());
    return new Response(null, {
      status: 302,
      headers: {
        Location: "/",
        "Set-Cookie": makeCookieHeader(cookieVal, isHttps),
      },
    });
  }

  const authed = await isAuthenticated(request, env);
  if (!authed) {
    if (url.pathname.startsWith("/console/api/")) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    return renderLoginPage();
  }

  if (url.pathname === "/" || url.pathname === "/console") {
    return renderDashboardHtml();
  }

  const stub = env.CHAT_BUS.get(env.CHAT_BUS.idFromName("global")) as unknown as ChatBusDO;

  if (url.pathname === "/console/api/overview" && request.method === "GET") {
    const channel = url.searchParams.get("channel") || undefined;
    const overview = await stub.getOverview(ownerId, channel);
    return Response.json(overview);
  }

  if (url.pathname === "/console/api/send" && request.method === "POST") {
    const body = (await request.json()) as { channel_id?: string; content?: string };
    if (!body.channel_id || !body.content) {
      return Response.json({ error: "channel_id and content required" }, { status: 400 });
    }
    const res = await stub.sendMessage({
      ownerId,
      channelId: body.channel_id,
      agentId: "human",
      senderLabel: env.OWNER_NAME || "Human",
      content: body.content,
      isHuman: true,
    });
    return Response.json(res);
  }

  if (url.pathname === "/console/api/reset-breaker" && request.method === "POST") {
    const body = (await request.json()) as { channel_id?: string };
    if (!body.channel_id) return Response.json({ error: "channel_id required" }, { status: 400 });
    await stub.resetCircuitBreaker(body.channel_id);
    return Response.json({ ok: true });
  }

  if (url.pathname === "/console/api/delete-subscription" && request.method === "POST") {
    const body = (await request.json()) as { subscription_id?: string };
    if (!body.subscription_id) {
      return Response.json({ error: "subscription_id required" }, { status: 400 });
    }
    await stub.deleteSubscriptionById(ownerId, body.subscription_id);
    return Response.json({ ok: true });
  }

  return new Response("Not Found", { status: 404 });
}
