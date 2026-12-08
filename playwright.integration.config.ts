// ============================================================================
// LIVE BACKEND INTEGRATION LEG — opt-in, and NOT part of any default command.
//
// Runs the built server against a REAL CSVBox backend over its real stdio
// transport, with no browser and no Inspector. It exists for the behavior no
// stand-in can reproduce: the backend's own URL guarding, its idempotency
// middleware's claim/replay/conflict states, tenant isolation, and TLS trust
// against a locally-issued certificate.
//
// It WRITES to whatever backend it is pointed at (dry runs where possible,
// real retries and cancels where not). Point it at a development backend.
//
// Nothing here is reachable from `npm test` or `npm run test:e2e`, and this
// config refuses to start rather than fall back to ambient configuration:
// every value comes from a CSVBOX_INTEGRATION_* variable with no default, so
// a stray `CSVBOX_API_KEY` in the shell or in `.env` can never aim this at
// production. Unconfigured, every spec skips with a reason naming what went
// untested.
// ============================================================================

import path from 'node:path';
import { defineConfig } from '@playwright/test';

const REPO_ROOT = process.cwd();

/** Where the spawned server is started: a directory with no `.env` in it. */
export const NO_ENV_CWD = path.join(REPO_ROOT, 'e2e', 'support', 'no-env-cwd');
export const DIST_INDEX = path.join(REPO_ROOT, 'dist', 'index.js');

/** One account's credentials. */
export interface Tenant {
  apiKey: string;
  apiSecret: string;
}

export interface IntegrationConfig {
  baseUrl: string;
  tenantA: Tenant;
  /** The cross-tenant probes need a second account; absent is a skip. */
  tenantB?: Tenant;
  /** Needed when the backend serves a locally-issued certificate. */
  caCertFile?: string;
}

function read(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * The configuration, or `null` when the leg is not enabled.
 *
 * Read at module scope so both this config and the specs see the same answer.
 * A half-configured run throws rather than skipping: "CSVBOX_INTEGRATION=1
 * with no base URL" is a mistake someone made, not a machine that was never
 * set up, and silently skipping it would look like a pass.
 */
export function integrationConfig(): IntegrationConfig | null {
  if (read('CSVBOX_INTEGRATION') !== '1') return null;

  const baseUrl = read('CSVBOX_INTEGRATION_BASE_URL');
  const apiKey = read('CSVBOX_INTEGRATION_API_KEY');
  const apiSecret = read('CSVBOX_INTEGRATION_API_SECRET');

  const missing = [
    ['CSVBOX_INTEGRATION_BASE_URL', baseUrl],
    ['CSVBOX_INTEGRATION_API_KEY', apiKey],
    ['CSVBOX_INTEGRATION_API_SECRET', apiSecret],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missing.length > 0) {
    throw new Error(
      `CSVBOX_INTEGRATION=1 but ${missing.join(', ')} ${
        missing.length === 1 ? 'is' : 'are'
      } not set. This config never falls back to CSVBOX_API_KEY / ` +
        'CSVBOX_API_SECRET / CSVBOX_API_BASE_URL, so a half-configured run ' +
        'cannot accidentally be aimed at production.'
    );
  }

  const keyB = read('CSVBOX_INTEGRATION_API_KEY_B');
  const secretB = read('CSVBOX_INTEGRATION_API_SECRET_B');

  return {
    baseUrl: baseUrl!,
    tenantA: { apiKey: apiKey!, apiSecret: apiSecret! },
    ...(keyB && secretB ? { tenantB: { apiKey: keyB, apiSecret: secretB } } : {}),
    ...(read('CSVBOX_INTEGRATION_CA_CERT_FILE')
      ? { caCertFile: read('CSVBOX_INTEGRATION_CA_CERT_FILE')! }
      : {}),
  };
}

export const SKIP_REASON =
  'LIVE BACKEND LEG NOT RUN. Set CSVBOX_INTEGRATION=1, ' +
  'CSVBOX_INTEGRATION_BASE_URL, CSVBOX_INTEGRATION_API_KEY and ' +
  'CSVBOX_INTEGRATION_API_SECRET (plus CSVBOX_INTEGRATION_CA_CERT_FILE for a ' +
  'locally-issued certificate, and the _B pair for the cross-tenant probes). ' +
  'Nothing in this run exercised the backend: not its public-URL guard, not ' +
  'its idempotency middleware, not tenant isolation, and not TLS trust.';

export default defineConfig({
  testDir: 'e2e-integration',
  fullyParallel: false,
  // One worker: the idempotency specs assert on state the backend keeps per
  // key, and the retry/cancel specs mutate imports they first discover.
  workers: 1,
  retries: 0,
  // A real retry can take a while to be accepted, and the suite waits out one
  // rate-limit window rather than failing on it.
  timeout: 120_000,
  reporter: [['html', { outputFolder: 'playwright-report-integration' }]],
  outputDir: 'test-results-integration',
  // No `use.baseURL` and no browser: these specs speak MCP over stdio, and
  // Playwright is here for its runner, its reporting and its skip semantics.
  projects: [{ name: 'stdio' }],
  // The built server is what gets spawned, so it must be current.
  globalSetup: './e2e-integration/support/build.ts',
});
