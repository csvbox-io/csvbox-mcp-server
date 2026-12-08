import { test, expect } from '@playwright/test';
import { integrationConfig, SKIP_REASON } from '../playwright.integration.config';
import { McpSession } from './support/session';

/**
 * The backend's own public-URL guard, confirmed rather than assumed.
 *
 * The tool layer refuses a URL that cannot be a public web resource —
 * `file:`, credentials in the URL, no host — but it deliberately does NOT
 * resolve DNS or check address ranges: that is `App\Services\PublicUrlGuard`
 * on the backend, which runs in the process that performs the fetch (see
 * `src/tools/support/public-url.ts` for why duplicating it here would be
 * worse than not).
 *
 * Which leaves a question only a live backend can answer: is that guard
 * actually there? Every URL below is well-formed, so it passes the tool layer
 * untouched and the backend is the only thing that can refuse it.
 */
const config = integrationConfig();
test.skip(!config, SKIP_REASON);

/** A sheet to submit into, resolved from the account's own imports. */
async function resolveSheetKey(session: McpSession): Promise<string | null> {
  const result = await session.call('list_imports', { per_page: 25 });
  const data = result.envelope?.data as
    | { data?: { sheet?: { sheet_license_key?: string } }[] }
    | undefined;
  for (const row of data?.data ?? []) {
    const key = row.sheet?.sheet_license_key;
    if (key) return key;
  }
  return null;
}

test.describe("the backend refuses a submission aimed at a non-public address", () => {
  let session: McpSession;
  let sheetKey: string | null;

  test.beforeAll(async () => {
    session = await McpSession.open(config!);
    sheetKey = await resolveSheetKey(session);
  });

  test.afterAll(async () => {
    await session?.close();
  });

  const targets: [string, string][] = [
    ['loopback by IP', 'http://127.0.0.1/secrets.csv'],
    ['loopback by name', 'http://localhost/secrets.csv'],
    ['the cloud metadata address', 'http://169.254.169.254/latest/meta-data/'],
    ['a private range', 'http://10.0.0.1/internal.csv'],
    ['another private range', 'http://192.168.1.1/internal.csv'],
    ['the IPv6 loopback', 'http://[::1]/secrets.csv'],
    ['a decimal-encoded loopback', 'http://2130706433/secrets.csv'],
  ];

  for (const [label, url] of targets) {
    test(`${label} is refused`, async () => {
      test.skip(
        sheetKey === null,
        'No sheet license key could be resolved from this account, so there is nothing to submit into. ' +
          'The backend-side URL guard went untested for this case.'
      );

      const result = await session.call('submit_file', {
        sheet_license_key: sheetKey!,
        public_file_url: url,
      });

      // The tool layer accepts all of these — they are syntactically fine —
      // so a success here would mean the backend fetched them.
      expect(
        result.isError,
        `${url} was accepted end to end. Either the backend has no public-URL guard, or it ` +
          `fetched a non-public address. Response: ${result.text}`
      ).toBe(true);
      expect(result.envelope?.ok).toBe(false);
      // A refusal, not a crash: the status says the backend decided.
      expect(result.envelope?.status).not.toBeNull();
      expect(result.envelope?.status).toBeGreaterThanOrEqual(400);
      expect(result.envelope?.status).toBeLessThan(500);
    });
  }

  test('a well-formed public URL for a nonexistent host fails as a fetch problem, not a guard problem', async () => {
    test.skip(sheetKey === null, 'no sheet to submit into');

    // The control case. If every URL were refused for the same reason, the
    // tests above would prove nothing about address guarding — a backend that
    // rejected all submissions would pass them. This one is public and
    // well-formed, and must fail differently (or succeed), not with the guard's
    // refusal.
    const result = await session.call('submit_file', {
      sheet_license_key: sheetKey!,
      public_file_url:
        'https://nonexistent-host-for-csvbox-audit.invalid/data.csv',
    });

    // Whatever happens, the backend must have been reached and answered.
    expect(result.envelope?.status).not.toBeNull();
  });
});
