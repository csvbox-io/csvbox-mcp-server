// ============================================================================
// REAL INTEGRATION SMOKE TEST — NOT the hermetic suite.
//
// Running `npm run test:e2e:real` against this config makes REAL requests to
// whatever `CSVBOX_API_BASE_URL` resolves to (creating, updating, and patching
// a real sheet, and submitting a real file import) and to a REAL LLM provider
// (one billed completion call), using whatever credentials are in this repo's
// `.env`.
//
// The base URL is forwarded to the spawned server (see the webServer block),
// so this suite can be aimed at a local backend. Until that forwarding was
// added it could not: the `-e` allowlist omitted CSVBOX_API_BASE_URL, so the
// server fell back to DEFAULT_BASE_URL — production — and this repo's own
// `.env` setting was silently ignored by this one suite.
//
// A production target now requires an explicit opt-in, because the two costs
// below are irreversible and were previously reachable by omission rather
// than by decision. Note the LLM completion is billed wherever the CSVBox
// backend points: ANTHROPIC_BASE_URL / OPENAI_BASE_URL are not forwarded
// either, so a local-backend run still talks to a real LLM provider.
//
// It is never auto-run: no other script depends on it, nothing here is wired
// into `test:e2e`, and no CI config in this repo invokes it. See README.md's
// "Real integration smoke test" section before running it — read the warning
// there first, not just this comment.
//
// Every sheet it creates is permanent. There is no delete_sheet capability
// anywhere in this codebase or, as far as this repo's docs show, in the
// CSVBox API itself — cleanup is manual, via the CSVBox dashboard, forever.
// Every sheet's title is prefixed with a run-scoped `[AUTOTEST] <timestamp>`
// marker for exactly that reason: so it's identifiable later.
// ============================================================================

import 'dotenv/config';
import { defineConfig, devices } from '@playwright/test';

const REAL_INSPECTOR_URL = 'http://127.0.0.1:6280';

function requireEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim().length > 0) return name;
  }
  throw new Error(
    `playwright.real.config.ts: missing required credential(s) in .env — need ${names.join(' or ')}. ` +
      'This config makes real API calls and refuses to start without real credentials configured.'
  );
}

requireEnv('CSVBOX_API_KEY');
requireEnv('CSVBOX_API_SECRET');
const llmKeyVar = requireEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
const llmProvider =
  process.env.LLM_PROVIDER?.trim().toLowerCase() ||
  (llmKeyVar === 'ANTHROPIC_API_KEY' ? 'anthropic' : 'openai');

/**
 * The backend this run will actually talk to.
 *
 * Mirrors `effectiveBaseUrl()` in src/services/csvbox-api.ts — same variable, same
 * fallback — so the host named in the guard below is the host the spawned server resolves,
 * not a second opinion about it.
 */
const DEFAULT_BASE_URL = 'https://api.csvbox.io';
const apiBaseUrl = process.env.CSVBOX_API_BASE_URL?.trim() || DEFAULT_BASE_URL;

/**
 * Hosts this repo ships production defaults for. A denylist, deliberately: an unlisted
 * production host is not caught, which is why the thrown message prints the host it
 * resolved rather than only the rule it applied.
 */
const PRODUCTION_HOSTS = ['api.csvbox.io', 'app.csvbox.io', 'mcp.csvbox.io'];
const ALLOW_PRODUCTION_VAR = 'CSVBOX_REAL_ALLOW_PRODUCTION';

const resolvedHost = (() => {
  try {
    return new URL(apiBaseUrl).host.toLowerCase();
  } catch {
    throw new Error(
      `playwright.real.config.ts: CSVBOX_API_BASE_URL is not a valid URL (${apiBaseUrl}).`
    );
  }
})();

if (
  PRODUCTION_HOSTS.includes(resolvedHost) &&
  process.env[ALLOW_PRODUCTION_VAR]?.trim() !== '1'
) {
  throw new Error(
    `playwright.real.config.ts: refusing to run against ${resolvedHost}. ` +
      'This suite creates sheets that cannot be deleted — there is no delete_sheet capability ' +
      'in this codebase or in the CSVBox API — submits a real file import, and bills a real LLM ' +
      'completion. Point CSVBOX_API_BASE_URL at a disposable backend, or set ' +
      `${ALLOW_PRODUCTION_VAR}=1 to run against production deliberately. ` +
      (process.env.CSVBOX_API_BASE_URL
        ? `CSVBOX_API_BASE_URL is set to ${apiBaseUrl}.`
        : `CSVBOX_API_BASE_URL is unset, so this fell back to ${DEFAULT_BASE_URL}.`)
  );
}

export default defineConfig({
  testDir: 'e2e-real',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Real LLM completions can run well past Playwright's 30s default —
  // create_importer_from_prompt's executeTool() call alone waits up to 90s.
  timeout: 120_000,
  reporter: [['html', { outputFolder: 'playwright-report-real' }]],
  outputDir: 'test-results-real',
  // Reports the sheets this run created and, when CSVBOX_REAL_CLEANUP=1 is set with
  // CSVBOX_REAL_CLEANUP_DB_*, soft-deletes them. Off by default: removal has to go through the
  // database (there is no delete_sheet in this server or in the CSVBox API, and the only delete
  // routes are admin/session-authenticated), and deleting rows must never be a side effect of
  // running tests. See e2e-real/support/global-teardown.ts.
  globalTeardown: './e2e-real/support/global-teardown.ts',
  use: {
    baseURL: REAL_INSPECTOR_URL,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // Same -e forwarding mechanism as playwright.config.ts's primary entry —
    // Inspector does not forward its own process env to the spawned server,
    // only a curated OS allowlist plus explicit -e flags. CSVBOX_API_BASE_URL
    // is forwarded explicitly: without it the spawned server reaches
    // DEFAULT_BASE_URL (production) by omission, whatever this repo's `.env`
    // says. ANTHROPIC_BASE_URL / OPENAI_BASE_URL are still not forwarded, so
    // the LLM provider is real on every run regardless of the backend.
    command: [
      'npm run build &&',
      'npx @modelcontextprotocol/inspector',
      `-e CSVBOX_API_KEY=${process.env.CSVBOX_API_KEY}`,
      `-e CSVBOX_API_SECRET=${process.env.CSVBOX_API_SECRET}`,
      `-e CSVBOX_API_BASE_URL=${apiBaseUrl}`,
      ...(process.env.ANTHROPIC_API_KEY ? [`-e ANTHROPIC_API_KEY=${process.env.ANTHROPIC_API_KEY}`] : []),
      ...(process.env.OPENAI_API_KEY ? [`-e OPENAI_API_KEY=${process.env.OPENAI_API_KEY}`] : []),
      `-e LLM_PROVIDER=${llmProvider}`,
      'node dist/index.js',
    ].join(' '),
    url: REAL_INSPECTOR_URL,
    // Never reused, same reasoning as the hermetic config: a stray already-
    // running Inspector instance wouldn't carry these exact -e flags.
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      // Read by Inspector's own process (its UI auth token), not the
      // spawned server — unrelated to the CSVBox/LLM credentials above.
      DANGEROUSLY_OMIT_AUTH: 'true',
      CLIENT_PORT: '6280',
    },
  },
});
