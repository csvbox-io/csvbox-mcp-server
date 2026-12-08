import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  DIST_INDEX,
  NO_ENV_CWD,
  type IntegrationConfig,
  type Tenant,
} from '../../playwright.integration.config';

/**
 * An MCP session against the built server, over its real stdio transport.
 *
 * Deliberately NOT the Inspector. Every assertion in this directory is about
 * what the BACKEND did — a 409 on a replayed idempotency key, a refusal of a
 * loopback URL, another account's 404 — and a browser between the assertion
 * and that behavior adds a failure mode without adding coverage. Driving stdio
 * also exercises the one transport production clients actually use.
 *
 * Credentials reach the child only through `env` here. `StdioClientTransport`
 * spawns with `{...getDefaultEnvironment(), ...env}`, and that default is a
 * small OS allowlist (PATH, APPDATA, ...) that contains no CSVBOX_* variable;
 * `cwd` is a directory with no `.env` in it, so `dotenv/config` in the server
 * finds nothing either. Between them, the only configuration the server can
 * see is what a test chose.
 */
export interface ApiEnvelope {
  ok: boolean;
  status: number | null;
  data?: unknown;
  error?: string;
  details?: unknown;
  code?: string;
  retryable?: boolean;
  hint?: string;
  untrusted?: { note: string; fields: string[] };
}

export interface ToolOutcome {
  isError: boolean;
  /** The envelope, parsed. `undefined` when the text was not JSON. */
  envelope?: ApiEnvelope;
  /** Raw text of every text block, joined. */
  text: string;
}

export class McpSession {
  private constructor(
    private readonly client: Client,
    private readonly transport: StdioClientTransport
  ) {}

  /**
   * Start a server with one tenant's credentials.
   *
   * `caCertFile` is passed when configured; a backend behind a locally-issued
   * certificate needs it, and a test that deliberately omits it is asserting
   * the diagnostic for that case.
   */
  static async open(
    config: IntegrationConfig,
    options: { tenant?: Tenant; withCaCert?: boolean } = {}
  ): Promise<McpSession> {
    const tenant = options.tenant ?? config.tenantA;
    const withCaCert = options.withCaCert ?? true;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_INDEX],
      cwd: NO_ENV_CWD,
      env: {
        CSVBOX_API_KEY: tenant.apiKey,
        CSVBOX_API_SECRET: tenant.apiSecret,
        CSVBOX_API_BASE_URL: config.baseUrl,
        ...(withCaCert && config.caCertFile
          ? { CSVBOX_CA_CERT_FILE: config.caCertFile }
          : {}),
      },
      // Captured rather than inherited so a server-side stack trace does not
      // interleave with Playwright's reporter output.
      stderr: 'pipe',
    });

    const client = new Client({ name: 'csvbox-integration', version: '1.0.0' });
    await client.connect(transport);

    return new McpSession(client, transport);
  }

  /** Start a server with NO credentials at all, for the pre-flight cases. */
  static async openWithoutCredentials(
    config: IntegrationConfig
  ): Promise<McpSession> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_INDEX],
      cwd: NO_ENV_CWD,
      env: { CSVBOX_API_BASE_URL: config.baseUrl },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'csvbox-integration', version: '1.0.0' });
    await client.connect(transport);
    return new McpSession(client, transport);
  }

  async close(): Promise<void> {
    await this.client.close();
    await this.transport.close();
  }

  async listToolNames(): Promise<string[]> {
    return (await this.client.listTools()).tools.map((tool) => tool.name);
  }

  async call(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<ToolOutcome> {
    const raw = (await this.client.callTool({
      name,
      arguments: args,
    })) as Record<string, unknown>;

    const blocks = Array.isArray(raw.content) ? raw.content : [];
    const text = blocks
      .map((block) =>
        block && typeof block === 'object' && (block as { type?: string }).type === 'text'
          ? String((block as { text?: unknown }).text)
          : ''
      )
      .join('');

    let envelope: ApiEnvelope | undefined;
    try {
      const parsed = JSON.parse(text);
      envelope = parsed && typeof parsed === 'object' ? (parsed as ApiEnvelope) : undefined;
    } catch {
      envelope = undefined;
    }

    return { isError: Boolean(raw.isError), envelope, text };
  }
}

/** A fresh identifier, unique per call within a run. */
let counter = 0;
export function uniqueKey(prefix: string): string {
  counter += 1;
  return `${prefix}-${process.pid}-${counter}`;
}
