#!/usr/bin/env node
import "dotenv/config";

import { createHttpServer } from "./http.js";

/**
 * Entry point for the hosted server (`csvbox-mcp-http`).
 *
 *   MCP_PUBLIC_URL        public URL of the endpoint (default https://mcp.csvbox.io/mcp)
 *   CSVBOX_AUTH_SERVER    CSVBox OAuth issuer     (default https://app.csvbox.io)
 *   CSVBOX_API_BASE_URL   CSVBox API              (default https://api.csvbox.io)
 *   MCP_ALLOWED_ORIGINS   comma-separated browser origins allowed to call it (default none)
 *   PORT                  listen port             (default 3000)
 *
 * Never reads CSVBOX_API_KEY / CSVBOX_API_SECRET: hosted requests use the caller's OAuth token.
 */
const publicUrl = process.env.MCP_PUBLIC_URL || "https://mcp.csvbox.io/mcp";
const port = Number(process.env.PORT) || 3000;

const server = createHttpServer({
  publicUrl,
  authorizationServer: process.env.CSVBOX_AUTH_SERVER || "https://app.csvbox.io",
  apiBaseUrl: process.env.CSVBOX_API_BASE_URL || "https://api.csvbox.io",
  allowedOrigins: (process.env.MCP_ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),
});

server.listen(port, () => {
  console.error(`csvbox-mcp-http listening on :${port} (resource ${publicUrl})`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
