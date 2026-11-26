/**
 * Hosted HTTP server (src/http.ts).
 *
 * Runs the real server on a loopback port, drives it with the SDK's real Streamable HTTP
 * client, and points its CSVBox API at a second loopback server that records what it was sent.
 * That proves the whole chain a remote client exercises: 401 challenge -> token check on
 * connect -> tools over HTTP -> the caller's Bearer token (and only that) reaching the API.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createHttpServer, bearerFrom } from "../http.js";
import { withCleanEnv } from "./support/env.js";

interface Seen {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
}

/** Stand-in for api.csvbox.io: records every request; rejects revoked tokens ("bad" by default) on the check endpoint. */
async function startFakeApi() {
  const seen: Seen[] = [];
  const revoked = new Set<string>(["bad"]);
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    const bad = revoked.has((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (req.url === "/1.1/mcp/me") {
      res.writeHead(bad ? 401 : 200, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ authenticated: !bad }));
    }
    // Tool calls: a small delay so concurrent requests genuinely overlap.
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    }, 30);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, revoked, url, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function startMcp(apiBaseUrl: string, extra: Record<string, unknown> = {}) {
  const server = createHttpServer({
    publicUrl: "https://mcp.example.test/mcp",
    authorizationServer: "https://app.example.test/",
    apiBaseUrl,
    ...extra,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function post(url: string, headers: Record<string, string>, body: unknown) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
};

async function connectClient(mcpUrl: string, token: string): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${mcpUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
  );
  return client;
}

test("bearerFrom parses only a well-formed Bearer header", () => {
  assert.equal(bearerFrom("Bearer abc.def"), "abc.def");
  assert.equal(bearerFrom("bearer abc"), "abc");
  assert.equal(bearerFrom("Basic abc"), null);
  assert.equal(bearerFrom("Bearer"), null);
  assert.equal(bearerFrom("Bearer a b"), null);
  assert.equal(bearerFrom(undefined), null);
});

test("no token: 401 with a WWW-Authenticate challenge pointing at the resource metadata", async (t) => {
  const api = await startFakeApi();
  const mcp = await startMcp(api.url);
  t.after(async () => { await mcp.close(); await api.close(); });

  const res = await post(`${mcp.url}/mcp`, {}, INITIALIZE);

  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get("www-authenticate"),
    'Bearer realm="csvbox", resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"'
  );
  assert.equal(api.seen.length, 0, "nothing reaches the CSVBox API without a token");
});

test("protected-resource metadata names the resource and the CSVBox authorization server", async (t) => {
  const api = await startFakeApi();
  const mcp = await startMcp(api.url);
  t.after(async () => { await mcp.close(); await api.close(); });

  for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
    const res = await fetch(`${mcp.url}${path}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      resource: "https://mcp.example.test/mcp",
      authorization_servers: ["https://app.example.test"],
      scopes_supported: ["mcp"],
      bearer_methods_supported: ["header"],
      resource_name: "CSVbox",
    });
  }
});

test("a token the CSVBox API rejects gets 401 invalid_token on connect", async (t) => {
  const api = await startFakeApi();
  const mcp = await startMcp(api.url);
  t.after(async () => { await mcp.close(); await api.close(); });

  const res = await post(`${mcp.url}/mcp`, { Authorization: "Bearer bad" }, INITIALIZE);

  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
});

test("a connection revoked mid-session gets 401 on the next tool call, without a new initialize", async (t) => {
  const api = await startFakeApi();
  const mcp = await startMcp(api.url);
  t.after(async () => { await mcp.close(); await api.close(); });

  await withCleanEnv({ CSVBOX_API_BASE_URL: api.url }, async () => {
    const auth = { Authorization: "Bearer tok-R" };
    assert.equal((await post(`${mcp.url}/mcp`, auth, INITIALIZE)).status, 200);

    api.revoked.add("tok-R"); // user clicks "Disconnect" on the CSVBox side

    const res = await post(`${mcp.url}/mcp`, auth, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "patch_sheet", arguments: { sheet_license_key: "lic-R", changes: { title: "x" } } },
    });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  });

  assert.equal(api.seen.find((r) => r.url === "/1.1/sheet/lic-R"), undefined, "the tool never ran");
});

test("CSVBox API unreachable during the token check: 503, not a false 401", async (t) => {
  const mcp = await startMcp("http://127.0.0.1:1"); // nothing listens on port 1
  t.after(() => mcp.close());

  const res = await post(`${mcp.url}/mcp`, { Authorization: "Bearer good" }, INITIALIZE);

  assert.equal(res.status, 503);
});

test("tools work over HTTP and the API sees the caller's Bearer token, never env keys", async (t) => {
  const api = await startFakeApi();
  const mcp = await startMcp(api.url);
  t.after(async () => { await mcp.close(); await api.close(); });

  await withCleanEnv(
    { CSVBOX_API_BASE_URL: api.url, CSVBOX_API_KEY: "env-key-must-not-leak", CSVBOX_API_SECRET: "env-secret-must-not-leak" },
    async () => {
      const client = await connectClient(mcp.url, "tok-A");
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 9);

      const result = await client.callTool({
        name: "patch_sheet",
        arguments: { sheet_license_key: "lic-1", changes: { title: "New" } },
      });
      assert.notEqual(result.isError, true);
      await client.close();
    }
  );

  const toolCall = api.seen.find((r) => r.url === "/1.1/sheet/lic-1");
  assert.ok(toolCall, "the tool call reached the API");
  assert.equal(toolCall.method, "PATCH");
  assert.equal(toolCall.headers.authorization, "Bearer tok-A");
  assert.equal(toolCall.headers["x-csvbox-client"], "mcp");
  assert.equal(toolCall.headers["x-csvbox-api-key"], undefined);
  assert.equal(toolCall.headers["x-csvbox-secret-api-key"], undefined);
});

test("concurrent users never see each other's token", async (t) => {
  const api = await startFakeApi();
  const mcp = await startMcp(api.url);
  t.after(async () => { await mcp.close(); await api.close(); });

  await withCleanEnv({ CSVBOX_API_BASE_URL: api.url }, async () => {
    const users = ["tok-1", "tok-2", "tok-3", "tok-4", "tok-5", "tok-6"];
    await Promise.all(
      users.map(async (token, i) => {
        const client = await connectClient(mcp.url, token);
        await client.callTool({
          name: "patch_sheet",
          arguments: { sheet_license_key: `lic-${i}`, changes: { n: i } },
        });
        await client.close();
      })
    );
  });

  for (let i = 0; i < 6; i++) {
    const call = api.seen.find((r) => r.url === `/1.1/sheet/lic-${i}`);
    assert.ok(call, `call ${i} reached the API`);
    assert.equal(call.headers.authorization, `Bearer tok-${i + 1}`, `call ${i} used its own token`);
  }
});

test("stateless: GET and DELETE are 405, an unknown browser Origin is 403", async (t) => {
  const api = await startFakeApi();
  const mcp = await startMcp(api.url, { allowedOrigins: ["https://inspector.example.test"] });
  t.after(async () => { await mcp.close(); await api.close(); });

  assert.equal((await fetch(`${mcp.url}/mcp`, { method: "GET" })).status, 405);
  assert.equal((await fetch(`${mcp.url}/mcp`, { method: "DELETE" })).status, 405);

  const evil = await post(`${mcp.url}/mcp`, { Origin: "https://evil.example.test", Authorization: "Bearer tok" }, INITIALIZE);
  assert.equal(evil.status, 403);

  const ok = await post(`${mcp.url}/mcp`, { Origin: "https://inspector.example.test", Authorization: "Bearer tok" }, INITIALIZE);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://inspector.example.test");
});

test("oversized and malformed bodies are rejected before any auth call", async (t) => {
  const api = await startFakeApi();
  const mcp = await startMcp(api.url, { maxBodyBytes: 1024 });
  t.after(async () => { await mcp.close(); await api.close(); });

  const big = await fetch(`${mcp.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer tok" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x", params: { pad: "a".repeat(4096) } }),
  });
  assert.equal(big.status, 413);

  const bad = await fetch(`${mcp.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer tok" },
    body: "{not json",
  });
  assert.equal(bad.status, 400);
  assert.equal(api.seen.length, 0);
});
