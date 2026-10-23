import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { createServer } from "./index.js";
import { runWithAuth } from "./services/auth-context.js";

/**
 * Hosted (remote) MCP server over Streamable HTTP, authenticated with CSVBox OAuth.
 *
 * Stateless by design: every POST gets a fresh McpServer + transport, so there is no session
 * to pin to an instance and it scales horizontally. The server never sees a CSVBox API key or
 * secret. It forwards the caller's OAuth access token to the CSVBox API, which is the only
 * thing that validates it (signature, expiry, revocation, "is this connection still active").
 * The one local check is "is there a Bearer token at all", so unauthenticated clients get the
 * 401 + WWW-Authenticate that starts the OAuth flow (MCP authorization spec, RFC 9728).
 */

export interface HttpServerOptions {
  /** Public URL of the MCP endpoint, e.g. https://mcp.csvbox.io/mcp (the OAuth `resource`). */
  publicUrl: string;
  /** CSVBox authorization server issuer, advertised in protected-resource metadata. */
  authorizationServer: string;
  /** CSVBox API base URL used to check tokens, e.g. https://api.csvbox.io */
  apiBaseUrl: string;
  /** Browser Origins allowed to call the endpoint. Requests with no Origin (server-side clients) are always fine. */
  allowedOrigins?: string[];
  /** Largest accepted request body in bytes. */
  maxBodyBytes?: number;
  /** Override for tests: resolve true/false for a token, or throw if the API is unreachable. */
  validateToken?: (token: string) => Promise<boolean>;
}

const SCOPE = "mcp";
const DEFAULT_MAX_BODY = 25 * 1024 * 1024; // submit_file can carry a base64 file

type Json = Record<string, unknown>;

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Json,
  headers: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function rpcError(res: http.ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

class BodyTooLarge extends Error {}

async function readBody(req: http.IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new BodyTooLarge();
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function isInitialize(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(
    (m) => typeof m === "object" && m !== null && (m as Json).method === "initialize"
  );
}

export function bearerFrom(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

export function createHttpServer(options: HttpServerOptions): http.Server {
  const resourceUrl = new URL(options.publicUrl);
  const mcpPath = resourceUrl.pathname.replace(/\/+$/, "") || "/";
  const metadataPath = `/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}`;
  const metadataUrl = `${resourceUrl.origin}${metadataPath}`;
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const apiBase = options.apiBaseUrl.replace(/\/+$/, "");

  const validateToken =
    options.validateToken ??
    (async (token: string) => {
      const res = await fetch(`${apiBase}/1.1/mcp/me`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "x-csvbox-client": "mcp",
        },
      });
      if (res.status === 200) return true;
      if (res.status === 401) return false;
      throw new Error(`Unexpected ${res.status} from token check`);
    });

  const challenge = (invalidToken: boolean) =>
    `Bearer realm="csvbox"${invalidToken ? ', error="invalid_token"' : ""}, resource_metadata="${metadataUrl}"`;

  function corsHeaders(origin: string | undefined): Record<string, string> {
    if (!origin || !allowedOrigins.has(origin)) return {};
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
      Vary: "Origin",
    };
  }

  async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const origin = req.headers.origin;

    // DNS-rebinding / cross-site protection: a browser Origin we do not know is refused.
    if (origin && !allowedOrigins.has(origin)) {
      return sendJson(res, 403, { error: "forbidden_origin" });
    }
    for (const [k, v] of Object.entries(corsHeaders(origin))) res.setHeader(k, v);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return void res.end();
    }

    // Stateless server: no server-initiated stream (GET) and no session to close (DELETE).
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, OPTIONS");
      return rpcError(res, 405, -32000, "Method not allowed.");
    }

    const token = bearerFrom(req.headers.authorization);
    if (!token) {
      return sendJson(
        res,
        401,
        { error: "unauthorized", error_description: "Bearer token required." },
        { "WWW-Authenticate": challenge(false) }
      );
    }

    let body: unknown;
    try {
      body = await readBody(req, maxBody);
    } catch (err) {
      if (err instanceof BodyTooLarge) return rpcError(res, 413, -32600, "Request body too large.");
      return rpcError(res, 400, -32700, "Parse error.");
    }

    // Reject a bad token with an HTTP 401 when the client connects, so it re-runs OAuth
    // instead of discovering the problem as a tool error later.
    if (isInitialize(body)) {
      let valid: boolean;
      try {
        valid = await validateToken(token);
      } catch {
        return rpcError(res, 503, -32000, "Could not verify credentials. Try again shortly.");
      }
      if (!valid) {
        return sendJson(
          res,
          401,
          { error: "invalid_token", error_description: "Token is invalid, expired or disconnected." },
          { "WWW-Authenticate": challenge(true) }
        );
      }
    }

    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await runWithAuth({ bearerToken: token }, () => transport.handleRequest(req, res, body));
    } catch (err) {
      console.error("MCP request failed:", err instanceof Error ? err.message : err);
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal server error.");
    }
  }

  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", resourceUrl.origin);

    if (url.pathname === "/healthz") {
      return sendJson(res, 200, { status: "ok" });
    }

    if (url.pathname === metadataPath || url.pathname === "/.well-known/oauth-protected-resource") {
      return sendJson(
        res,
        200,
        {
          resource: options.publicUrl,
          authorization_servers: [options.authorizationServer.replace(/\/+$/, "")],
          scopes_supported: [SCOPE],
          bearer_methods_supported: ["header"],
          resource_name: "CSVbox",
        },
        { "Cache-Control": "public, max-age=3600" }
      );
    }

    if (url.pathname === mcpPath) {
      void handleMcp(req, res);
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });
}
