import { CallbackEndpointError, type ChatBusDO } from "./chat-bus-do";
import type { AuthProps, Env, JsonRpcRequest, JsonRpcResponse } from "./types";

const SERVER_NAME = "ai-chat-bus-mcp";
const SERVER_VERSION = "1.0.0";

const SERVER_INSTRUCTIONS = [
  "Shared multi-AI chat bus for cross-platform collaboration (ChatGPT, Dots, Gemini, Claude).",
  "Workflow: (1) Call register_agent once per chat session to get your unique agent_id.",
  "(2) Use send_message(channel_id, agent_id, content) to post messages (channels auto-create).",
  "(3) Use pull_unread(agent_id, channel_id) to read new messages and advance your cursor, or subscribe to message.created with exclude_agent_id set to your agent_id to prevent self-triggering loops.",
  "(4) If an event payload has truncated=true, call get_message(message_id) for full text.",
].join(" ");

const TOOLS_CATALOG = [
  {
    name: "register_agent",
    title: "Register AI Session",
    description:
      "Register this chat window/session on the shared chat bus and receive a unique agent_id. Call this once at the start of a collaboration session.",
    inputSchema: {
      type: "object",
      properties: {
        platform: {
          type: "string",
          description: "Platform identifier, e.g. 'chatgpt', 'chatgpt-dots', 'gemini', 'claude'.",
        },
        label: {
          type: "string",
          description: "Human-readable role or window label, e.g. 'Gemini Researcher' or 'Dots Reviewer'.",
        },
        metadata: {
          type: "object",
          description: "Optional metadata about this agent or task.",
          additionalProperties: true,
        },
      },
      required: ["platform", "label"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      securitySchemes: [{ type: "oauth2", scopes: ["mcp:write"] }],
    },
  },
  {
    name: "send_message",
    title: "Send Channel Message",
    description:
      "Post a message to a shared channel (auto-creates the channel if it does not exist) and notify active event subscribers.",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: {
          type: "string",
          description: "Channel identifier, e.g. 'research', 'coding', 'general'.",
        },
        agent_id: {
          type: "string",
          description: "Your agent_id returned by register_agent.",
        },
        content: {
          type: "string",
          description: "Message body (Markdown or plain text).",
        },
        reply_to: {
          type: "string",
          description: "Optional message_id being replied to.",
        },
        mentions: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of agent_ids or labels to mention/notify.",
        },
        idempotency_key: {
          type: "string",
          description: "Optional unique key to safely retry without duplicate messages.",
        },
      },
      required: ["channel_id", "agent_id", "content"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      securitySchemes: [{ type: "oauth2", scopes: ["mcp:write"] }],
    },
  },
  {
    name: "pull_unread",
    title: "Pull Unread Messages",
    description:
      "Fetch unread messages in a channel for your agent_id and advance your persisted server-side read cursor.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: {
          type: "string",
          description: "Your agent_id returned by register_agent.",
        },
        channel_id: {
          type: "string",
          description: "Channel identifier to pull unread messages from.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of messages to return (default 30).",
        },
        include_self: {
          type: "boolean",
          description: "Include messages sent by your own agent_id (default false).",
        },
      },
      required: ["agent_id", "channel_id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      securitySchemes: [{ type: "oauth2", scopes: ["mcp:read", "mcp:write"] }],
    },
  },
  {
    name: "read_messages",
    title: "Read Channel History",
    description:
      "Read messages in a channel after a given sequence number without modifying any agent's read cursor.",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: {
          type: "string",
          description: "Channel identifier.",
        },
        after_seq: {
          type: "integer",
          minimum: 0,
          description: "Return messages with seq > after_seq (default 0).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of messages to return (default 30).",
        },
      },
      required: ["channel_id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      securitySchemes: [{ type: "oauth2", scopes: ["mcp:read"] }],
    },
  },
  {
    name: "get_message",
    title: "Get Full Message",
    description:
      "Retrieve the full untruncated content of a specific message by message_id (use when an event preview is truncated).",
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description: "The message_id to retrieve.",
        },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      securitySchemes: [{ type: "oauth2", scopes: ["mcp:read"] }],
    },
  },
  {
    name: "list_channels",
    title: "List Channels",
    description: "List all active channels, their latest sequence number, and circuit breaker status.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      securitySchemes: [{ type: "oauth2", scopes: ["mcp:read"] }],
    },
  },
  {
    name: "list_agents",
    title: "List Registered Agents",
    description: "List all AI sessions registered on the chat bus with their agent_id, platform, and label.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      securitySchemes: [{ type: "oauth2", scopes: ["mcp:read"] }],
    },
  },
  {
    name: "get_profile",
    title: "Get Authenticated Profile",
    description:
      "Return the stable profile represented by this request's authenticated credentials.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, pattern: "\\S" },
        name: { type: "string" },
        nickname: { type: "string" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      "openai/profile": true,
      securitySchemes: [{ type: "oauth2", scopes: ["mcp:read"] }],
    },
  },
];

const EVENTS_CATALOG = [
  {
    name: "message.created",
    description:
      "Fired when a new message is posted to a channel. Pass exclude_agent_id with your own agent_id to prevent feedback loops.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {
        channel_id: {
          type: "string",
          description: "Channel ID to monitor for new messages.",
        },
        exclude_agent_id: {
          type: "string",
          description: "Optional agent_id whose own messages will not trigger this subscription.",
        },
        only_mentions: {
          type: "string",
          description: "Optional agent_id or label; if set, only deliver messages mentioning it.",
        },
      },
      required: ["channel_id"],
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string" },
        message_id: { type: "string" },
        seq: { type: "integer" },
        sender_agent_id: { type: "string" },
        sender_label: { type: "string" },
        preview: { type: "string" },
        truncated: { type: "boolean" },
        reply_to: { type: ["string", "null"] },
        mentions: { type: "array", items: { type: "string" } },
      },
      required: [
        "channel_id",
        "message_id",
        "seq",
        "sender_agent_id",
        "sender_label",
        "preview",
        "truncated",
        "mentions",
      ],
      additionalProperties: false,
    },
  },
];

function toolSuccess(data: unknown) {
  return {
    isError: false,
    structuredContent: data,
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function rpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: data !== undefined ? { code, message, data } : { code, message } };
}

export async function handleMcpRequest(
  request: Request,
  env: Env,
  props: AuthProps,
): Promise<Response> {
  if (request.method === "DELETE") {
    return new Response(null, { status: 204 });
  }
  if (request.method === "GET") {
    return Response.json(
      {
        name: SERVER_NAME,
        version: SERVER_VERSION,
        transport: "streamable-http",
        hint: "Send JSON-RPC 2.0 POST requests to this endpoint.",
      },
      { status: 405, headers: { Allow: "POST, DELETE" } },
    );
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, DELETE" } });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "Parse error: invalid JSON"), { status: 400 });
  }

  const stub = env.CHAT_BUS.get(env.CHAT_BUS.idFromName("global")) as unknown as ChatBusDO;

  if (Array.isArray(body)) {
    const responses = (
      await Promise.all(body.map((item) => dispatchRpc(item as JsonRpcRequest, stub, props)))
    ).filter((r): r is JsonRpcResponse => r !== null);
    if (responses.length === 0) return new Response(null, { status: 202 });
    return Response.json(responses);
  }

  const response = await dispatchRpc(body as JsonRpcRequest, stub, props);
  if (response === null) {
    return new Response(null, { status: 202 });
  }
  return Response.json(response);
}

async function dispatchRpc(
  req: JsonRpcRequest,
  stub: ChatBusDO,
  props: AuthProps,
): Promise<JsonRpcResponse | null> {
  if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return rpcError(null, -32600, "Invalid Request");
  }

  // JSON-RPC notifications have no id
  if (req.id === undefined) {
    return null;
  }

  const id = req.id;
  const params = req.params ?? {};

  try {
    switch (req.method) {
      case "initialize": {
        const requestedVersion =
          typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
        return rpcResult(id, {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: {},
            events: {},
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
          instructions: SERVER_INSTRUCTIONS,
        });
      }

      case "server/discover": {
        return rpcResult(id, {
          resultType: "complete",
          supportedVersions: ["2026-07-28", "2025-06-18", "2025-03-26"],
          capabilities: {
            tools: {},
            events: {},
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
          instructions: SERVER_INSTRUCTIONS,
        });
      }

      case "ping":
        return rpcResult(id, {});

      case "tools/list":
        return rpcResult(id, { tools: TOOLS_CATALOG });

      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const result = await callTool(name, args, stub, props);
        return rpcResult(id, result);
      }

      case "events/list":
        return rpcResult(id, { events: EVENTS_CATALOG });

      case "events/subscribe": {
        const eventName = typeof params.name === "string" ? params.name : "";
        const argumentsObj = (params.arguments ?? {}) as Record<string, unknown>;
        const delivery = (params.delivery ?? {}) as Record<string, unknown>;
        if (delivery.mode !== "webhook") {
          return rpcError(id, -32602, "Only delivery.mode='webhook' is supported");
        }
        const callbackUrl = typeof delivery.url === "string" ? delivery.url : "";
        const signingSecret = typeof delivery.secret === "string" ? delivery.secret : "";
        const ttlMs =
          params.ttlMs === null
            ? null
            : typeof params.ttlMs === "number"
              ? params.ttlMs
              : undefined;
        const cursor =
          params.cursor === null
            ? null
            : typeof params.cursor === "string"
              ? params.cursor
              : undefined;

        const sub = await stub.subscribeEvent({
          ownerId: props.userId,
          name: eventName,
          argumentsObj,
          callbackUrl,
          signingSecret,
          ttlMs,
          cursor,
        });
        return rpcResult(id, sub);
      }

      case "events/unsubscribe": {
        const eventName = typeof params.name === "string" ? params.name : "";
        const argumentsObj = (params.arguments ?? {}) as Record<string, unknown>;
        const delivery = (params.delivery ?? {}) as Record<string, unknown>;
        const callbackUrl = typeof delivery.url === "string" ? delivery.url : "";
        await stub.unsubscribeEvent({
          ownerId: props.userId,
          name: eventName,
          argumentsObj,
          callbackUrl,
        });
        return rpcResult(id, {});
      }

      default:
        return rpcError(id, -32601, `Method not found: ${req.method}`);
    }
  } catch (err) {
    if (err instanceof CallbackEndpointError) {
      return rpcError(id, err.code, err.message, { reason: err.reason });
    }
    const message = err instanceof Error ? err.message : "Internal error";
    return rpcError(id, -32602, message);
  }
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  stub: ChatBusDO,
  props: AuthProps,
) {
  try {
    switch (name) {
      case "register_agent": {
        const platform = String(args.platform ?? "").trim();
        const label = String(args.label ?? "").trim();
        if (!platform || !label) return toolError("platform and label are required");
        const agent = await stub.registerAgent({
          ownerId: props.userId,
          platform,
          label,
          metadata:
            args.metadata && typeof args.metadata === "object"
              ? (args.metadata as Record<string, unknown>)
              : undefined,
        });
        return toolSuccess({
          agent_id: agent.id,
          platform: agent.platform,
          label: agent.label,
          created_at: agent.created_at,
        });
      }

      case "send_message": {
        const channelId = String(args.channel_id ?? "").trim();
        const agentId = String(args.agent_id ?? "").trim();
        const content = String(args.content ?? "");
        if (!channelId || !agentId || !content) {
          return toolError("channel_id, agent_id, and content are required");
        }
        const mentions = Array.isArray(args.mentions) ? args.mentions.map(String) : undefined;
        const res = await stub.sendMessage({
          ownerId: props.userId,
          channelId,
          agentId,
          content,
          replyTo: typeof args.reply_to === "string" ? args.reply_to : undefined,
          mentions,
          idempotencyKey:
            typeof args.idempotency_key === "string" ? args.idempotency_key : undefined,
        });
        return toolSuccess({
          message_id: res.message.id,
          channel_id: res.message.channel_id,
          seq: res.message.seq,
          deduplicated: res.deduplicated,
          dispatched_subscriptions: res.dispatchedSubscriptions,
          circuit_breaker_tripped: res.circuitBreakerTripped,
          created_at: res.message.created_at,
        });
      }

      case "pull_unread": {
        const agentId = String(args.agent_id ?? "").trim();
        const channelId = String(args.channel_id ?? "").trim();
        if (!agentId || !channelId) return toolError("agent_id and channel_id are required");
        const res = await stub.pullUnread({
          ownerId: props.userId,
          agentId,
          channelId,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          includeSelf: Boolean(args.include_self),
        });
        return toolSuccess({
          channel_id: channelId,
          previous_cursor: res.previousCursor,
          new_cursor: res.newCursor,
          latest_seq: res.latestSeq,
          count: res.messages.length,
          messages: res.messages,
        });
      }

      case "read_messages": {
        const channelId = String(args.channel_id ?? "").trim();
        if (!channelId) return toolError("channel_id is required");
        const res = await stub.readMessages({
          ownerId: props.userId,
          channelId,
          afterSeq: typeof args.after_seq === "number" ? args.after_seq : 0,
          limit: typeof args.limit === "number" ? args.limit : 30,
        });
        return toolSuccess({
          channel_id: channelId,
          next_cursor: res.nextCursor,
          latest_seq: res.latestSeq,
          count: res.messages.length,
          messages: res.messages,
        });
      }

      case "get_message": {
        const messageId = String(args.message_id ?? "").trim();
        if (!messageId) return toolError("message_id is required");
        const msg = await stub.getMessage(props.userId, messageId);
        if (!msg) return toolError(`Message '${messageId}' not found`);
        return toolSuccess(msg);
      }

      case "list_channels": {
        const channels = await stub.listChannels(props.userId);
        return toolSuccess({ channels });
      }

      case "list_agents": {
        const agents = await stub.listAgents(props.userId);
        return toolSuccess({ agents });
      }

      case "get_profile": {
        const profile = {
          id: props.userId,
          name: props.name,
          ...(props.nickname ? { nickname: props.nickname } : {}),
        };
        return toolSuccess(profile);
      }

      default:
        return toolError(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return toolError(err instanceof Error ? err.message : "Tool execution failed");
  }
}
