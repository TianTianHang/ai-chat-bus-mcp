import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface AuthProps {
  userId: string;
  name: string;
  nickname?: string;
}

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  CHAT_BUS: DurableObjectNamespace;
  ADMIN_PASSPHRASE: string;
  MCP_RESOURCE_URL?: string;
  OWNER_ID?: string;
  OWNER_NAME?: string;
  CIRCUIT_BREAKER_WINDOW_MS?: string;
  CIRCUIT_BREAKER_MAX_AUTO_MESSAGES?: string;
}

export interface ChannelRecord {
  id: string;
  owner_id: string;
  title: string;
  created_at: string;
  last_seq: number;
  circuit_breaker_tripped?: boolean;
}

export interface AgentRecord {
  id: string;
  owner_id: string;
  platform: string;
  label: string;
  metadata_json: string | null;
  created_at: string;
  last_seen_at: string;
}

export interface MessageRecord {
  id: string;
  channel_id: string;
  owner_id: string;
  seq: number;
  sender_agent_id: string;
  sender_label: string;
  content: string;
  reply_to: string | null;
  mentions: string[];
  idempotency_key: string | null;
  created_at: string;
}

export interface SubscriptionRecord {
  id: string;
  owner_id: string;
  event_name: string;
  channel_id: string;
  exclude_agent_id: string | null;
  only_mentions: string | null;
  callback_url: string;
  expires_at: string | null;
  cursor_seq: number;
  last_delivery_status: number | null;
  last_delivery_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}
