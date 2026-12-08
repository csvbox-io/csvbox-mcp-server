import { test, expect } from '@playwright/test';
import { integrationConfig, SKIP_REASON } from '../playwright.integration.config';
import { McpSession } from './support/session';

/**
 * One account's credentials must not reach another account's import.
 *
 * Only a live backend with two real accounts can answer this: the check is
 * ownership scoping inside the endpoint, and there is nothing in this server
 * that could substitute for it. The specs therefore resolve a real slug from
 * tenant B and then ask tenant A for it.
 *
 * Skips loudly without a second account, because an absent probe must never
 * read as a passed one.
 */
const config = integrationConfig();
test.skip(!config, SKIP_REASON);

const NO_SECOND_ACCOUNT =
  'CROSS-TENANT PROBES NOT RUN. Set CSVBOX_INTEGRATION_API_KEY_B and ' +
  'CSVBOX_INTEGRATION_API_SECRET_B to a SECOND account on the same backend. ' +
  'Without them nothing here tested whether one account can read or write ' +
  "another account's imports — the single most consequential property of a " +
  'multi-tenant API.';

test.describe("another tenant's import is unreachable", () => {
  let tenantA: McpSession;
  let tenantB: McpSession;
  let slugB: string | null = null;

  test.beforeAll(async () => {
    if (!config!.tenantB) return;

    tenantA = await McpSession.open(config!, { tenant: config!.tenantA });
    tenantB = await McpSession.open(config!, { tenant: config!.tenantB });

    const list = await tenantB.call('list_imports', { per_page: 5 });
    const data = list.envelope?.data as
      | { data?: { importer_license_key: string }[] }
      | undefined;
    slugB = data?.data?.[0]?.importer_license_key ?? null;
  });

  test.afterAll(async () => {
    await tenantA?.close();
    await tenantB?.close();
  });

  test("tenant A cannot read tenant B's import", async () => {
    test.skip(!config!.tenantB, NO_SECOND_ACCOUNT);
    test.skip(
      slugB === null,
      "tenant B has no imports, so there is no slug to probe with. Cross-tenant READ went untested."
    );

    const result = await tenantA.call('get_import', { slug: slugB! });

    expect(
      result.isError,
      `tenant A read tenant B's import ${slugB}. Response: ${result.text}`
    ).toBe(true);
    // 404 rather than 403 is the right answer — it does not confirm the
    // import exists — but either is acceptable here; what matters is that no
    // field of the record came back.
    expect([403, 404]).toContain(result.envelope?.status);
    expect(result.envelope?.data).toBeUndefined();
  });

  test("tenant A cannot list tenant B's errors or chunks", async () => {
    test.skip(!config!.tenantB, NO_SECOND_ACCOUNT);
    test.skip(slugB === null, 'tenant B has no imports');

    for (const tool of ['list_import_errors', 'list_import_chunks']) {
      const result = await tenantA.call(tool, { slug: slugB! });
      expect(result.isError, `${tool} leaked across tenants`).toBe(true);
      expect([403, 404]).toContain(result.envelope?.status);
    }
  });

  test("tenant A cannot write to tenant B's import", async () => {
    test.skip(!config!.tenantB, NO_SECOND_ACCOUNT);
    test.skip(slugB === null, 'tenant B has no imports');

    // Dry runs: if isolation were broken, this must not be the call that
    // proves it by mutating someone else's data.
    for (const tool of ['retry_import', 'cancel_import']) {
      const result = await tenantA.call(tool, {
        slug: slugB!,
        confirm: true,
        dry_run: true,
      });
      expect(result.isError, `${tool} reached across tenants`).toBe(true);
      expect([403, 404, 422]).toContain(result.envelope?.status);
    }
  });

  test("tenant B's own read of the same slug succeeds, so the refusal was about ownership", async () => {
    test.skip(!config!.tenantB, NO_SECOND_ACCOUNT);
    test.skip(slugB === null, 'tenant B has no imports');

    // The control. Without it, a backend that 404'd every slug would pass
    // every test above.
    const result = await tenantB.call('get_import', { slug: slugB! });
    expect(
      result.isError,
      `tenant B could not read its own import, so the cross-tenant refusals above prove nothing: ${result.text}`
    ).toBe(false);
  });
});
