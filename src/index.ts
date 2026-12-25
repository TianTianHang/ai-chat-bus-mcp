import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { ChatBusDO } from "./chat-bus-do";
import { handleConsoleRequest, renderAuthorizePage } from "./console-ui";
import { timingSafeEqualStrings } from "./crypto";
import { handleMcpRequest } from "./mcp-handler";
import type { AuthProps, Env } from "./types";

export { ChatBusDO };

const SUPPORTED_SCOPES = ["mcp:read", "mcp:write", "offline_access"];

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/authorize") {
      const authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
      const clientName = client?.clientName || authRequest.clientId;
      const requestedScopes =
        authRequest.scope && authRequest.scope.length > 0
          ? authRequest.scope.filter((s) => SUPPORTED_SCOPES.includes(s))
          : ["mcp:read", "mcp:write"];

      if (request.method === "GET") {
        return renderAuthorizePage({ clientName, scopes: requestedScopes });
      }

      if (request.method === "POST") {
        const form = await request.formData();
        const pass = String(form.get("passphrase") ?? "");
        if (!env.ADMIN_PASSPHRASE || !(await timingSafeEqualStrings(pass, env.ADMIN_PASSPHRASE))) {
          return renderAuthorizePage({
            clientName,
            scopes: requestedScopes,
            error: "口令不正确，请重试。",
          });
        }

        const ownerId = env.OWNER_ID || "owner_default";
        const ownerName = env.OWNER_NAME || "Owner";

        const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
          request: authRequest,
          userId: ownerId,
          metadata: { label: clientName },
          scope: requestedScopes,
          props: {
            userId: ownerId,
            name: ownerName,
            nickname: `${ownerName} — AI Chat Bus`,
          } satisfies AuthProps,
        });

        return Response.redirect(redirectTo, 302);
      }

      return new Response("Method Not Allowed", { status: 405 });
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "ai-chat-bus-mcp" });
    }

    return handleConsoleRequest(request, env);
  },
};

const apiHandler = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const props: AuthProps = (ctx.props as AuthProps | undefined) ?? {
      userId: env.OWNER_ID || "owner_default",
      name: env.OWNER_NAME || "Owner",
    };
    return handleMcpRequest(request, env, props);
  },
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: SUPPORTED_SCOPES,
      resourceMetadata: {
        resource: env.MCP_RESOURCE_URL ?? new URL("/mcp", request.url).href,
      },
      clientIdMetadataDocumentEnabled: true,
    });
    return provider.fetch(request, env, ctx);
  },
};
