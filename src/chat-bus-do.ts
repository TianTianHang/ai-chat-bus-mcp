import { DurableObject } from "cloudflare:workers";
import {
  canonicalJson,
  randomToken,
  sha256Hex,
  signStandardWebhook,
  timingSafeEqualStrings,
  validateWebhookSecret,
} from "./crypto";
import type {
  AgentRecord,
  ChannelRecord,
  Env,
  MessageRecord,
  SubscriptionRecord,
} from "./types";

type SqlRow<T> = T & Record<string, SqlStorageValue>;

const MAX_EVENT_BYTES = 256 * 1024;
const PREVIEW_CHAR_LIMIT = 8000;
const VERIFY_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_SUB_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MIN_SUB_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_SUB_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export class CallbackEndpointError extends Error {
  readonly code = -32015;
  readonly reason: string;
  constructor(message: string, reason: string) {
    super(message);
    this.reason = reason;
  }
}

function validateHttpsCallbackUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CallbackEndpointError("Invalid callback URL", "invalid_url");
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new CallbackEndpointError("Callback URL must use HTTPS", "invalid_url");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new CallbackEndpointError(
      "Callback URL must not include credentials or fragment",
      "invalid_url",
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "127.0.0.1" ||
    host === "::1"
  ) {
    throw new CallbackEndpointError("Callback URL must point to a public host", "blocked_host");
  }
  return parsed;
}

export class ChatBusDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.initSchema();
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        label TEXT NOT NULL,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        sender_agent_id TEXT NOT NULL,
        sender_label TEXT NOT NULL,
        content TEXT NOT NULL,
        reply_to TEXT,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        idempotency_key TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(channel_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_channel_seq
        ON messages(channel_id, seq);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_idempotency
        ON messages(channel_id, sender_agent_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS agent_cursors (
        agent_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, channel_id)
      );

      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        event_name TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        exclude_agent_id TEXT,
        only_mentions TEXT,
        callback_url TEXT NOT NULL,
        signing_secret TEXT NOT NULL,
        expires_at TEXT,
        cursor_seq INTEGER NOT NULL DEFAULT 0,
        last_delivery_status INTEGER,
        last_delivery_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_subscriptions_channel
        ON subscriptions(owner_id, channel_id);

      CREATE TABLE IF NOT EXISTS verification_cache (
        cache_key TEXT PRIMARY KEY,
        verified_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS circuit_breakers (
        channel_id TEXT PRIMARY KEY,
        window_start_ms INTEGER NOT NULL,
        auto_count INTEGER NOT NULL DEFAULT 0,
        tripped INTEGER NOT NULL DEFAULT 0,
        tripped_at TEXT
      );
    `);
  }

  private breakerConfig(): { windowMs: number; maxAutoMessages: number } {
    const windowMs = Math.max(
      10_000,
      Number(this.env.CIRCUIT_BREAKER_WINDOW_MS ?? "600000") || 600_000,
    );
    const maxAutoMessages = Math.max(
      2,
      Number(this.env.CIRCUIT_BREAKER_MAX_AUTO_MESSAGES ?? "30") || 30,
    );
    return { windowMs, maxAutoMessages };
  }

  private ensureChannel(ownerId: string, channelId: string, title?: string): ChannelRecord {
    const cleanId = channelId.trim();
    if (!cleanId || cleanId.length > 80) {
      throw new Error("channel_id must be 1-80 characters");
    }
    const existing = this.sql
      .exec<{ id: string; owner_id: string; title: string; created_at: string; last_seq: number }>(
        "SELECT id, owner_id, title, created_at, last_seq FROM channels WHERE id = ?",
        cleanId,
      )
      .toArray()[0];

    if (existing) {
      if (existing.owner_id !== ownerId) {
        throw new Error("Forbidden: channel belongs to another owner");
      }
      return existing;
    }

    const now = new Date().toISOString();
    const resolvedTitle = (title ?? cleanId).trim() || cleanId;
    this.sql.exec(
      "INSERT INTO channels (id, owner_id, title, created_at, last_seq) VALUES (?, ?, ?, ?, 0)",
      cleanId,
      ownerId,
      resolvedTitle,
      now,
    );
    return { id: cleanId, owner_id: ownerId, title: resolvedTitle, created_at: now, last_seq: 0 };
  }

  async registerAgent(params: {
    ownerId: string;
    platform: string;
    label: string;
    metadata?: Record<string, unknown>;
  }): Promise<AgentRecord> {
    const now = new Date().toISOString();
    const id = randomToken("agt", 8);
    const platform = params.platform.trim().slice(0, 48) || "unknown";
    const label = params.label.trim().slice(0, 80) || platform;
    const metadataJson = params.metadata ? JSON.stringify(params.metadata) : null;

    this.sql.exec(
      `INSERT INTO agents (id, owner_id, platform, label, metadata_json, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      params.ownerId,
      platform,
      label,
      metadataJson,
      now,
      now,
    );

    return {
      id,
      owner_id: params.ownerId,
      platform,
      label,
      metadata_json: metadataJson,
      created_at: now,
      last_seen_at: now,
    };
  }

  async listAgents(ownerId: string): Promise<AgentRecord[]> {
    return this.sql
      .exec<SqlRow<AgentRecord>>(
        `SELECT id, owner_id, platform, label, metadata_json, created_at, last_seen_at
         FROM agents WHERE owner_id = ? ORDER BY last_seen_at DESC`,
        ownerId,
      )
      .toArray();
  }

  async listChannels(ownerId: string): Promise<ChannelRecord[]> {
    const rows = this.sql
      .exec<{
        id: string;
        owner_id: string;
        title: string;
        created_at: string;
        last_seq: number;
        tripped: number | null;
      }>(
        `SELECT c.id, c.owner_id, c.title, c.created_at, c.last_seq, cb.tripped
         FROM channels c
         LEFT JOIN circuit_breakers cb ON cb.channel_id = c.id
         WHERE c.owner_id = ?
         ORDER BY c.last_seq DESC, c.created_at DESC`,
        ownerId,
      )
      .toArray();

    return rows.map((r) => ({
      id: r.id,
      owner_id: r.owner_id,
      title: r.title,
      created_at: r.created_at,
      last_seq: r.last_seq,
      circuit_breaker_tripped: Boolean(r.tripped),
    }));
  }

  async sendMessage(params: {
    ownerId: string;
    channelId: string;
    agentId: string;
    senderLabel?: string;
    content: string;
    replyTo?: string;
    mentions?: string[];
    idempotencyKey?: string;
    isHuman?: boolean;
  }): Promise<{
    message: MessageRecord;
    deduplicated: boolean;
    circuitBreakerTripped: boolean;
    dispatchedSubscriptions: number;
  }> {
    const channel = this.ensureChannel(params.ownerId, params.channelId);
    const agentId = params.agentId.trim();
    if (!agentId) {
      throw new Error("agent_id is required; call register_agent first");
    }

    let senderLabel = params.senderLabel?.trim() || "";
    if (!params.isHuman) {
      const agent = this.sql
        .exec<{ id: string; owner_id: string; label: string; platform: string }>(
          "SELECT id, owner_id, label, platform FROM agents WHERE id = ?",
          agentId,
        )
        .toArray()[0];
      if (!agent || agent.owner_id !== params.ownerId) {
        throw new Error(
          `Unknown agent_id '${agentId}'. Call register_agent first to obtain a valid agent_id.`,
        );
      }
      senderLabel = senderLabel || `${agent.label} (${agent.platform})`;
      this.sql.exec("UPDATE agents SET last_seen_at = ? WHERE id = ?", new Date().toISOString(), agentId);
    } else {
      senderLabel = senderLabel || "Human";
    }

    const idempotencyKey = params.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      const existing = this.sql
        .exec<{
          id: string;
          channel_id: string;
          owner_id: string;
          seq: number;
          sender_agent_id: string;
          sender_label: string;
          content: string;
          reply_to: string | null;
          mentions_json: string;
          idempotency_key: string | null;
          created_at: string;
        }>(
          `SELECT * FROM messages WHERE channel_id = ? AND sender_agent_id = ? AND idempotency_key = ?`,
          channel.id,
          agentId,
          idempotencyKey,
        )
        .toArray()[0];

      if (existing) {
        return {
          message: this.rowToMessage(existing),
          deduplicated: true,
          circuitBreakerTripped: false,
          dispatchedSubscriptions: 0,
        };
      }
    }

    const nextSeq = channel.last_seq + 1;
    const now = new Date().toISOString();
    const messageId = randomToken("msg", 10);
    const mentions = Array.from(
      new Set((params.mentions ?? []).map((m) => m.trim()).filter(Boolean)),
    );

    this.sql.exec("UPDATE channels SET last_seq = ? WHERE id = ?", nextSeq, channel.id);
    this.sql.exec(
      `INSERT INTO messages
        (id, channel_id, owner_id, seq, sender_agent_id, sender_label, content, reply_to, mentions_json, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      messageId,
      channel.id,
      params.ownerId,
      nextSeq,
      agentId,
      senderLabel,
      params.content,
      params.replyTo?.trim() || null,
      JSON.stringify(mentions),
      idempotencyKey,
      now,
    );

    // Advance sender's own cursor so it doesn't pull its own message back as unread
    if (!params.isHuman) {
      this.upsertCursor(agentId, channel.id, nextSeq, now);
    }

    const message: MessageRecord = {
      id: messageId,
      channel_id: channel.id,
      owner_id: params.ownerId,
      seq: nextSeq,
      sender_agent_id: agentId,
      sender_label: senderLabel,
      content: params.content,
      reply_to: params.replyTo?.trim() || null,
      mentions,
      idempotency_key: idempotencyKey,
      created_at: now,
    };

    // Circuit breaker check (human messages bypass and clear tripped breaker)
    let circuitBreakerTripped = false;
    if (params.isHuman) {
      this.resetCircuitBreakerSync(channel.id);
    } else {
      circuitBreakerTripped = this.recordAutoMessageAndCheckBreaker(channel.id);
    }

    let dispatchedSubscriptions = 0;
    if (!circuitBreakerTripped) {
      const subs = this.matchingSubscriptions(params.ownerId, message);
      dispatchedSubscriptions = subs.length;
      if (subs.length > 0) {
        this.ctx.waitUntil(this.fanOutEvent(subs, message));
      }
    }

    return {
      message,
      deduplicated: false,
      circuitBreakerTripped,
      dispatchedSubscriptions,
    };
  }

  private recordAutoMessageAndCheckBreaker(channelId: string): boolean {
    const { windowMs, maxAutoMessages } = this.breakerConfig();
    const nowMs = Date.now();
    const row = this.sql
      .exec<{ window_start_ms: number; auto_count: number; tripped: number }>(
        "SELECT window_start_ms, auto_count, tripped FROM circuit_breakers WHERE channel_id = ?",
        channelId,
      )
      .toArray()[0];

    if (!row) {
      this.sql.exec(
        "INSERT INTO circuit_breakers (channel_id, window_start_ms, auto_count, tripped, tripped_at) VALUES (?, ?, 1, 0, NULL)",
        channelId,
        nowMs,
      );
      return false;
    }

    if (row.tripped) {
      return true;
    }

    if (nowMs - row.window_start_ms > windowMs) {
      this.sql.exec(
        "UPDATE circuit_breakers SET window_start_ms = ?, auto_count = 1, tripped = 0, tripped_at = NULL WHERE channel_id = ?",
        nowMs,
        channelId,
      );
      return false;
    }

    const nextCount = row.auto_count + 1;
    if (nextCount > maxAutoMessages) {
      this.sql.exec(
        "UPDATE circuit_breakers SET auto_count = ?, tripped = 1, tripped_at = ? WHERE channel_id = ?",
        nextCount,
        new Date(nowMs).toISOString(),
        channelId,
      );
      return true;
    }

    this.sql.exec(
      "UPDATE circuit_breakers SET auto_count = ? WHERE channel_id = ?",
      nextCount,
      channelId,
    );
    return false;
  }

  private resetCircuitBreakerSync(channelId: string): void {
    this.sql.exec(
      `INSERT INTO circuit_breakers (channel_id, window_start_ms, auto_count, tripped, tripped_at)
       VALUES (?, ?, 0, 0, NULL)
       ON CONFLICT(channel_id) DO UPDATE SET window_start_ms = excluded.window_start_ms, auto_count = 0, tripped = 0, tripped_at = NULL`,
      channelId,
      Date.now(),
    );
  }

  async resetCircuitBreaker(channelId: string): Promise<void> {
    this.resetCircuitBreakerSync(channelId);
  }

  async readMessages(params: {
    ownerId: string;
    channelId: string;
    afterSeq?: number;
    limit?: number;
  }): Promise<{ messages: MessageRecord[]; nextCursor: number; latestSeq: number }> {
    const channel = this.ensureChannel(params.ownerId, params.channelId);
    const afterSeq = Math.max(0, Math.floor(params.afterSeq ?? 0));
    const limit = Math.min(100, Math.max(1, Math.floor(params.limit ?? 30)));

    const rows = this.sql
      .exec<any>(
        `SELECT * FROM messages
         WHERE owner_id = ? AND channel_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
        params.ownerId,
        channel.id,
        afterSeq,
        limit,
      )
      .toArray();

    const messages = rows.map((r) => this.rowToMessage(r));
    const nextCursor = messages.length > 0 ? messages[messages.length - 1].seq : afterSeq;
    return { messages, nextCursor, latestSeq: channel.last_seq };
  }

  async pullUnread(params: {
    ownerId: string;
    agentId: string;
    channelId: string;
    limit?: number;
    includeSelf?: boolean;
  }): Promise<{
    messages: MessageRecord[];
    previousCursor: number;
    newCursor: number;
    latestSeq: number;
  }> {
    const channel = this.ensureChannel(params.ownerId, params.channelId);
    const agent = this.sql
      .exec<{ id: string; owner_id: string }>(
        "SELECT id, owner_id FROM agents WHERE id = ?",
        params.agentId,
      )
      .toArray()[0];
    if (!agent || agent.owner_id !== params.ownerId) {
      throw new Error(`Unknown agent_id '${params.agentId}'. Call register_agent first.`);
    }

    const cursorRow = this.sql
      .exec<{ last_read_seq: number }>(
        "SELECT last_read_seq FROM agent_cursors WHERE agent_id = ? AND channel_id = ?",
        params.agentId,
        channel.id,
      )
      .toArray()[0];

    const previousCursor = cursorRow?.last_read_seq ?? 0;
    const limit = Math.min(100, Math.max(1, Math.floor(params.limit ?? 30)));

    const rows = this.sql
      .exec<any>(
        `SELECT * FROM messages
         WHERE owner_id = ? AND channel_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
        params.ownerId,
        channel.id,
        previousCursor,
        limit,
      )
      .toArray();

    const allFetched = rows.map((r) => this.rowToMessage(r));
    const newCursor = allFetched.length > 0 ? allFetched[allFetched.length - 1].seq : previousCursor;
    const now = new Date().toISOString();

    this.upsertCursor(params.agentId, channel.id, newCursor, now);
    this.sql.exec("UPDATE agents SET last_seen_at = ? WHERE id = ?", now, params.agentId);

    const messages = params.includeSelf
      ? allFetched
      : allFetched.filter((m) => m.sender_agent_id !== params.agentId);

    return { messages, previousCursor, newCursor, latestSeq: channel.last_seq };
  }

  async getMessage(ownerId: string, messageId: string): Promise<MessageRecord | null> {
    const row = this.sql
      .exec<any>("SELECT * FROM messages WHERE id = ? AND owner_id = ?", messageId, ownerId)
      .toArray()[0];
    return row ? this.rowToMessage(row) : null;
  }

  // -------------------- OpenAI MCP Events --------------------

  async subscribeEvent(params: {
    ownerId: string;
    name: string;
    argumentsObj: Record<string, unknown>;
    callbackUrl: string;
    signingSecret: string;
    ttlMs?: number | null;
    cursor?: string | null;
  }): Promise<{
    id: string;
    refreshBefore: string | null;
    cursor: string | null;
    truncated: boolean;
  }> {
    if (params.name !== "message.created") {
      throw new Error(`Unsupported event '${params.name}'. Supported: message.created`);
    }

    const channelId =
      typeof params.argumentsObj.channel_id === "string"
        ? params.argumentsObj.channel_id.trim()
        : "";
    if (!channelId) {
      throw new Error("arguments.channel_id is required");
    }

    const excludeAgentId =
      typeof params.argumentsObj.exclude_agent_id === "string" &&
      params.argumentsObj.exclude_agent_id.trim()
        ? params.argumentsObj.exclude_agent_id.trim()
        : null;

    const onlyMentions =
      typeof params.argumentsObj.only_mentions === "string" &&
      params.argumentsObj.only_mentions.trim()
        ? params.argumentsObj.only_mentions.trim()
        : null;

    validateHttpsCallbackUrl(params.callbackUrl);
    validateWebhookSecret(params.signingSecret);

    const channel = this.ensureChannel(params.ownerId, channelId);

    const normalizedArgs: Record<string, unknown> = { channel_id: channel.id };
    if (excludeAgentId) normalizedArgs.exclude_agent_id = excludeAgentId;
    if (onlyMentions) normalizedArgs.only_mentions = onlyMentions;

    const identityKey = `${params.ownerId}|${params.callbackUrl}|${params.name}|${canonicalJson(normalizedArgs)}`;
    const subId = `sub_${(await sha256Hex(identityKey)).slice(0, 24)}`;

    // Verify callback endpoint (with bounded cache)
    const verifyCacheKey = await sha256Hex(`${params.ownerId}|${params.callbackUrl}`);
    const cached = this.sql
      .exec<{ verified_at: number }>(
        "SELECT verified_at FROM verification_cache WHERE cache_key = ?",
        verifyCacheKey,
      )
      .toArray()[0];

    if (!cached || Date.now() - cached.verified_at > VERIFY_CACHE_TTL_MS) {
      await this.verifyCallbackEndpoint(subId, params.callbackUrl, params.signingSecret);
      this.sql.exec(
        `INSERT INTO verification_cache (cache_key, verified_at) VALUES (?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET verified_at = excluded.verified_at`,
        verifyCacheKey,
        Date.now(),
      );
    }

    let expiresAt: string | null;
    if (params.ttlMs === null) {
      expiresAt = null;
    } else if (typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs)) {
      const granted = Math.min(MAX_SUB_TTL_MS, Math.max(MIN_SUB_TTL_MS, Math.floor(params.ttlMs)));
      expiresAt = new Date(Date.now() + granted).toISOString();
    } else {
      expiresAt = new Date(Date.now() + DEFAULT_SUB_TTL_MS).toISOString();
    }

    const requestedCursor =
      params.cursor !== undefined && params.cursor !== null && /^\d+$/.test(params.cursor)
        ? Number(params.cursor)
        : channel.last_seq;

    const now = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO subscriptions
        (id, owner_id, event_name, channel_id, exclude_agent_id, only_mentions, callback_url, signing_secret, expires_at, cursor_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        signing_secret = excluded.signing_secret,
        expires_at = excluded.expires_at,
        cursor_seq = excluded.cursor_seq,
        updated_at = excluded.updated_at`,
      subId,
      params.ownerId,
      params.name,
      channel.id,
      excludeAgentId,
      onlyMentions,
      params.callbackUrl,
      params.signingSecret,
      expiresAt,
      requestedCursor,
      now,
      now,
    );

    // Replay missed messages if caller supplied an older cursor
    if (requestedCursor < channel.last_seq) {
      const missed = this.sql
        .exec<any>(
          `SELECT * FROM messages WHERE owner_id = ? AND channel_id = ? AND seq > ? ORDER BY seq ASC LIMIT 50`,
          params.ownerId,
          channel.id,
          requestedCursor,
        )
        .toArray()
        .map((r) => this.rowToMessage(r));

      if (missed.length > 0) {
        const subRow = this.getInternalSubscription(subId);
        if (subRow) {
          this.ctx.waitUntil(
            (async () => {
              for (const msg of missed) {
                if (this.subscriptionMatchesMessage(subRow, msg)) {
                  await this.deliverSingleEvent(subRow, msg);
                }
              }
            })(),
          );
        }
      }
    }

    return {
      id: subId,
      refreshBefore: expiresAt,
      cursor: String(requestedCursor),
      truncated: false,
    };
  }

  async unsubscribeEvent(params: {
    ownerId: string;
    name: string;
    argumentsObj: Record<string, unknown>;
    callbackUrl: string;
  }): Promise<void> {
    const channelId =
      typeof params.argumentsObj.channel_id === "string"
        ? params.argumentsObj.channel_id.trim()
        : "";
    const normalizedArgs: Record<string, unknown> = { channel_id: channelId };
    if (
      typeof params.argumentsObj.exclude_agent_id === "string" &&
      params.argumentsObj.exclude_agent_id.trim()
    ) {
      normalizedArgs.exclude_agent_id = params.argumentsObj.exclude_agent_id.trim();
    }
    if (
      typeof params.argumentsObj.only_mentions === "string" &&
      params.argumentsObj.only_mentions.trim()
    ) {
      normalizedArgs.only_mentions = params.argumentsObj.only_mentions.trim();
    }

    const identityKey = `${params.ownerId}|${params.callbackUrl}|${params.name}|${canonicalJson(normalizedArgs)}`;
    const subId = `sub_${(await sha256Hex(identityKey)).slice(0, 24)}`;
    this.sql.exec(
      "DELETE FROM subscriptions WHERE id = ? AND owner_id = ?",
      subId,
      params.ownerId,
    );
  }

  async deleteSubscriptionById(ownerId: string, subId: string): Promise<void> {
    this.sql.exec("DELETE FROM subscriptions WHERE id = ? AND owner_id = ?", subId, ownerId);
  }

  async listSubscriptions(ownerId: string): Promise<SubscriptionRecord[]> {
    return this.sql
      .exec<SqlRow<SubscriptionRecord>>(
        `SELECT id, owner_id, event_name, channel_id, exclude_agent_id, only_mentions,
                callback_url, expires_at, cursor_seq, last_delivery_status, last_delivery_at,
                created_at, updated_at
         FROM subscriptions WHERE owner_id = ? ORDER BY updated_at DESC`,
        ownerId,
      )
      .toArray();
  }

  private async verifyCallbackEndpoint(
    subId: string,
    callbackUrl: string,
    signingSecret: string,
  ): Promise<void> {
    const challenge = randomToken("chl", 24);
    const webhookId = randomToken("msg_verify", 10);
    const bodyText = JSON.stringify({ type: "verification", challenge });
    const bodyBytes = new TextEncoder().encode(bodyText);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signStandardWebhook(signingSecret, webhookId, timestamp, bodyBytes);

    let resp: Response;
    try {
      resp = await fetch(callbackUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "Content-Type": "application/json",
          "webhook-id": webhookId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signature,
          "X-MCP-Subscription-Id": subId,
        },
        body: bodyBytes,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Callback request failed";
      const isTimeout = msg.toLowerCase().includes("timeout") || msg.toLowerCase().includes("abort");
      throw new CallbackEndpointError(msg, isTimeout ? "timeout" : "network_error");
    }

    if (!resp.ok) {
      throw new CallbackEndpointError(
        `Callback verification returned HTTP ${resp.status}`,
        "http_error",
      );
    }

    let parsed: { challenge?: unknown };
    try {
      parsed = (await resp.json()) as { challenge?: unknown };
    } catch {
      throw new CallbackEndpointError("Callback verification response was not JSON", "challenge_failed");
    }

    if (
      typeof parsed.challenge !== "string" ||
      !(await timingSafeEqualStrings(parsed.challenge, challenge))
    ) {
      throw new CallbackEndpointError("Callback verification challenge mismatch", "challenge_failed");
    }
  }

  private getInternalSubscription(subId: string): (SubscriptionRecord & { signing_secret: string }) | null {
    return (
      this.sql
        .exec<SqlRow<SubscriptionRecord & { signing_secret: string }>>(
          "SELECT * FROM subscriptions WHERE id = ?",
          subId,
        )
        .toArray()[0] ?? null
    );
  }

  private matchingSubscriptions(
    ownerId: string,
    msg: MessageRecord,
  ): Array<SubscriptionRecord & { signing_secret: string }> {
    const nowIso = new Date().toISOString();
    const rows = this.sql
      .exec<SqlRow<SubscriptionRecord & { signing_secret: string }>>(
        `SELECT * FROM subscriptions
         WHERE owner_id = ? AND channel_id = ? AND event_name = 'message.created'
           AND (expires_at IS NULL OR expires_at > ?)`,
        ownerId,
        msg.channel_id,
        nowIso,
      )
      .toArray();
    return rows.filter((sub) => this.subscriptionMatchesMessage(sub, msg));
  }

  private subscriptionMatchesMessage(
    sub: SubscriptionRecord,
    msg: MessageRecord,
  ): boolean {
    if (sub.exclude_agent_id && sub.exclude_agent_id === msg.sender_agent_id) {
      return false;
    }
    if (sub.only_mentions) {
      const target = sub.only_mentions.toLowerCase();
      const inMentions = msg.mentions.some((m) => m.toLowerCase() === target);
      const inText = msg.content.toLowerCase().includes(`@${target}`);
      if (!inMentions && !inText) return false;
    }
    return true;
  }

  private async fanOutEvent(
    subs: Array<SubscriptionRecord & { signing_secret: string }>,
    msg: MessageRecord,
  ): Promise<void> {
    await Promise.allSettled(subs.map((sub) => this.deliverSingleEvent(sub, msg)));
  }

  private async deliverSingleEvent(
    sub: SubscriptionRecord & { signing_secret: string },
    msg: MessageRecord,
  ): Promise<void> {
    const truncated = msg.content.length > PREVIEW_CHAR_LIMIT;
    const preview = truncated ? `${msg.content.slice(0, PREVIEW_CHAR_LIMIT)}...` : msg.content;
    const eventId = `evt_${msg.id}`;

    const eventPayload = {
      eventId,
      name: "message.created",
      timestamp: msg.created_at,
      cursor: String(msg.seq),
      data: {
        channel_id: msg.channel_id,
        message_id: msg.id,
        seq: msg.seq,
        sender_agent_id: msg.sender_agent_id,
        sender_label: msg.sender_label,
        preview,
        truncated,
        reply_to: msg.reply_to,
        mentions: msg.mentions,
      },
    };

    const bodyBytes = new TextEncoder().encode(JSON.stringify(eventPayload));
    if (bodyBytes.byteLength > MAX_EVENT_BYTES) {
      return;
    }

    const delays = [0, 1000, 3000];
    let lastStatus = 0;

    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = await signStandardWebhook(sub.signing_secret, eventId, timestamp, bodyBytes);

      try {
        const resp = await fetch(sub.callback_url, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            "Content-Type": "application/json",
            "webhook-id": eventId,
            "webhook-timestamp": String(timestamp),
            "webhook-signature": signature,
            "X-MCP-Subscription-Id": sub.id,
          },
          body: bodyBytes,
        });
        lastStatus = resp.status;
        this.sql.exec(
          "UPDATE subscriptions SET last_delivery_status = ?, last_delivery_at = ?, cursor_seq = MAX(cursor_seq, ?) WHERE id = ?",
          lastStatus,
          new Date().toISOString(),
          msg.seq,
          sub.id,
        );

        if (resp.ok) return;
        if (resp.status === 410) {
          this.sql.exec("DELETE FROM subscriptions WHERE id = ?", sub.id);
          return;
        }
        if (resp.status === 413 || (resp.status >= 400 && resp.status < 500 && resp.status !== 429)) {
          return;
        }
      } catch {
        lastStatus = 0;
        this.sql.exec(
          "UPDATE subscriptions SET last_delivery_status = 0, last_delivery_at = ? WHERE id = ?",
          new Date().toISOString(),
          sub.id,
        );
      }
    }
  }

  async getOverview(ownerId: string, selectedChannelId?: string): Promise<{
    channels: ChannelRecord[];
    agents: AgentRecord[];
    subscriptions: SubscriptionRecord[];
    messages: MessageRecord[];
    activeChannelId: string | null;
  }> {
    const channels = await this.listChannels(ownerId);
    const agents = await this.listAgents(ownerId);
    const subscriptions = await this.listSubscriptions(ownerId);
    const activeChannelId =
      selectedChannelId && channels.some((c) => c.id === selectedChannelId)
        ? selectedChannelId
        : (channels[0]?.id ?? null);

    let messages: MessageRecord[] = [];
    if (activeChannelId) {
      const rows = this.sql
        .exec<any>(
          `SELECT * FROM messages WHERE owner_id = ? AND channel_id = ? ORDER BY seq DESC LIMIT 100`,
          ownerId,
          activeChannelId,
        )
        .toArray()
        .reverse();
      messages = rows.map((r) => this.rowToMessage(r));
    }

    return { channels, agents, subscriptions, messages, activeChannelId };
  }

  private upsertCursor(agentId: string, channelId: string, seq: number, now: string): void {
    this.sql.exec(
      `INSERT INTO agent_cursors (agent_id, channel_id, last_read_seq, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_id, channel_id) DO UPDATE SET last_read_seq = MAX(last_read_seq, excluded.last_read_seq), updated_at = excluded.updated_at`,
      agentId,
      channelId,
      seq,
      now,
    );
  }

  private rowToMessage(row: any): MessageRecord {
    let mentions: string[] = [];
    try {
      const parsed = JSON.parse(row.mentions_json || "[]");
      if (Array.isArray(parsed)) mentions = parsed.map(String);
    } catch {
      mentions = [];
    }
    return {
      id: row.id,
      channel_id: row.channel_id,
      owner_id: row.owner_id,
      seq: Number(row.seq),
      sender_agent_id: row.sender_agent_id,
      sender_label: row.sender_label,
      content: row.content,
      reply_to: row.reply_to ?? null,
      mentions,
      idempotency_key: row.idempotency_key ?? null,
      created_at: row.created_at,
    };
  }
}
