import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");

async function withWorker(resource, check) {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const directory = await mkdtemp(path.join(tmpdir(), "chat-bus-test-"));
  const config = JSON.parse(await readFile(path.join(root, "wrangler.jsonc"), "utf8"));
  config.main = path.join(root, config.main);
  config.kv_namespaces[0].id = "00000000000000000000000000000000";
  config.vars.ADMIN_PASSPHRASE = "local-integration-test";
  if (resource) config.vars.MCP_RESOURCE_URL = resource(origin);
  const configPath = path.join(directory, "wrangler.jsonc");
  await writeFile(configPath, JSON.stringify(config));
  const child = spawn(process.execPath, [
    path.join(root, "node_modules/wrangler/bin/wrangler.js"),
    "dev", "--local", "--config", configPath, "--port", String(port),
    "--persist-to", path.join(directory, "state"),
  ], { cwd: root, env: { ...process.env, BROWSER: "none", WRANGLER_SEND_METRICS: "false" } });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  const exited = once(child, "exit");
  try {
    let ready = false;
    for (let attempt = 0; attempt < 150; attempt++) {
      ready = output.includes("Ready on http://");
      if (ready) break;
      if (child.exitCode !== null) throw new Error(output);
      await delay(200);
    }
    assert.ok(ready, `Worker did not start:\n${output}`);
    await check(origin);
  } finally {
    child.kill("SIGTERM");
    await exited;
    // directory is the exact temporary directory created above, not user data.
    await rm(directory, { recursive: true, force: true });
  }
}

async function checkEndpoints(origin, expectedResource) {
  const health = await fetch(`${origin}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: "ai-chat-bus-mcp" });

  const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(metadata.status, 200);
  assert.equal((await metadata.json()).resource, expectedResource);

  const authorization = await fetch(`${origin}/.well-known/oauth-authorization-server`);
  assert.equal(authorization.status, 200);
  assert.deepEqual((await authorization.json()).protected_resources, [expectedResource]);

  const mcp = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(mcp.status, 401);
  assert.ok(mcp.headers.get("www-authenticate")?.includes("resource_metadata="));

  const registration = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Deployment regression test",
      redirect_uris: ["http://localhost/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = "a".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    client_id, response_type: "code", redirect_uri: "http://localhost/callback",
    scope: "mcp:read mcp:write", resource: expectedResource,
    code_challenge: challenge, code_challenge_method: "S256", state: "regression-test",
  });
  const authorizationPage = await fetch(`${origin}/authorize?${query}`);
  assert.equal(authorizationPage.status, 200);
  const approval = await fetch(`${origin}/authorize?${query}`, {
    method: "POST", redirect: "manual",
    body: new URLSearchParams({ passphrase: "local-integration-test" }),
  });
  assert.equal(approval.status, 302);
  const callback = new URL(approval.headers.get("location"));
  assert.equal(callback.searchParams.get("state"), "regression-test");
  const tokenResponse = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id,
      code: callback.searchParams.get("code"), code_verifier: verifier,
      redirect_uri: "http://localhost/callback", resource: expectedResource,
    }),
  });
  const token = await tokenResponse.json();
  assert.equal(tokenResponse.status, 200, JSON.stringify(token));
  assert.ok(token.access_token);
  const toolsResponse = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  assert.equal(toolsResponse.status, 200);
  const tools = await toolsResponse.json();
  assert.equal(tools.result.tools.length, 8);
}

test("unconfigured deployment uses its own origin, not a source placeholder", async () => {
  await withWorker(undefined, (origin) => checkEndpoints(origin, `${origin}/mcp`));
});

test("deployment configuration pins the canonical MCP resource", async () => {
  await withWorker((origin) => `${origin}/mcp`, async (origin) => {
    await checkEndpoints(origin, `${origin}/mcp`);
    const alternate = origin.replace("127.0.0.1", "localhost");
    const metadata = await fetch(`${alternate}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(metadata.status, 404, "pinned resource must not follow an alternate origin");
  });
});
