import { test, expect } from '@playwright/test';
import { integrationConfig, SKIP_REASON } from '../playwright.integration.config';
import { McpSession, uniqueKey } from './support/session';

/**
 * The backend's idempotency middleware, against the real thing.
 *
 * Replay, conflict and non-consumption are all states the middleware holds;
 * a stand-in asserting them would be asserting its own fiction. Every case
 * here uses `dry_run: true` so the import is never actually relaunched — the
 * middleware treats a dry run as a successful action, which is exactly the
 * property that makes it usable for this.
 */
const config = integrationConfig();
test.skip(!config, SKIP_REASON);

interface ImportRow {
  importer_license_key: string;
  status?: string;
  raw_file_url?: string | null;
}

/** An import this account can retry: failed or partial, with its file retained. */
async function resolveRetryableSlug(session: McpSession): Promise<string | null> {
  const list = await session.call('list_imports', { per_page: 50 });
  const data = list.envelope?.data as { data?: ImportRow[] } | undefined;
  const rows = data?.data ?? [];

  const candidates = rows.filter(
    (row) => row.status === 'failed' || row.status === 'partial'
  );

  for (const row of candidates) {
    const detail = await session.call('get_import', {
      slug: row.importer_license_key,
    });
    const record = detail.envelope?.data as ImportRow | undefined;
    // `raw_file_url` non-null is the eligibility signal the tool descriptions
    // tell callers to read; a purged file makes the 422 certain.
    if (record && record.raw_file_url) return row.importer_license_key;
  }

  return null;
}

test.describe('idempotency against the real middleware', () => {
  let session: McpSession;
  let slug: string | null;

  test.beforeAll(async () => {
    session = await McpSession.open(config!);
    slug = await resolveRetryableSlug(session);
  });

  test.afterAll(async () => {
    await session?.close();
  });

  test('replaying a key with identical arguments returns the first outcome', async () => {
    test.skip(
      slug === null,
      'No retryable import with a retained raw file exists on this account, so replay went untested. ' +
        'Seed a failed import to cover it.'
    );

    const key = uniqueKey('audit-replay');
    const args = { slug: slug!, confirm: true, dry_run: true, idempotency_key: key };

    const first = await session.call('retry_import', args);
    expect(first.isError, `the first dry-run retry failed: ${first.text}`).toBe(false);

    const second = await session.call('retry_import', args);
    expect(
      second.isError,
      `the replay was refused rather than replayed: ${second.text}`
    ).toBe(false);
    // A replay returns the stored response, so the two payloads match.
    expect(second.envelope?.data).toEqual(first.envelope?.data);
  });

  test('reusing a key with different arguments is refused as a conflict', async () => {
    test.skip(slug === null, 'no retryable import');

    const key = uniqueKey('audit-conflict');
    const first = await session.call('retry_import', {
      slug: slug!,
      confirm: true,
      dry_run: true,
      idempotency_key: key,
    });
    expect(first.isError).toBe(false);

    // Same key, SAME endpoint, different body. Both halves matter:
    //
    //  - different body, because the middleware hashes it to detect exactly
    //    this — which is also why the tool sends the key as a HEADER, since a
    //    key inside the body would change the hash and make every legitimate
    //    replay look like a conflict;
    //  - same endpoint, because the key is scoped per API key AND endpoint.
    //    This test first reused the key on `cancel_import` and got 422, not
    //    409: a different endpoint is a different scope, so there was no
    //    conflict to detect and the cancel gate answered first. The 422 was
    //    correct and the assertion was wrong.
    const conflict = await session.call('retry_import', {
      slug: slug!,
      confirm: true,
      // `dry_run` omitted rather than false: an absent key is a different body
      // from a present one, which is the whole point.
      idempotency_key: key,
    });

    expect(
      conflict.isError,
      `reusing a key with different arguments on the same endpoint was allowed: ${conflict.text}`
    ).toBe(true);
    expect(conflict.envelope?.status).toBe(409);
  });

  test('the same key on a DIFFERENT endpoint is a different scope, not a conflict', async () => {
    test.skip(slug === null, 'no retryable import');

    // The other side of the scoping rule, pinned so the 409 above cannot be
    // mistaken for "this key is used up everywhere".
    const key = uniqueKey('audit-scope');

    const first = await session.call('retry_import', {
      slug: slug!,
      confirm: true,
      dry_run: true,
      idempotency_key: key,
    });
    expect(first.isError).toBe(false);

    const other = await session.call('cancel_import', {
      slug: slug!,
      confirm: true,
      dry_run: true,
      idempotency_key: key,
    });

    // Whatever the cancel gate decides, it must not be a 409: the key was
    // never claimed on this endpoint.
    expect(other.envelope?.status).not.toBe(409);
  });

  test('a 192-character key is refused by this server before the backend sees it', async () => {
    // The coupling: 191 is the backend's MAX_IDENTIFIER_LENGTH, mirrored in
    // `src/tools/support/idempotency-key.ts`. This asserts both halves — the
    // tool refuses locally with no request, and the number matches.
    const result = await session.call('get_account_usage');
    expect(result.isError).toBe(false); // the session works

    const refused = await session.call('retry_import', {
      slug: slug ?? 'imp_does_not_matter',
      confirm: true,
      dry_run: true,
      idempotency_key: 'k'.repeat(192),
    });

    expect(refused.isError).toBe(true);
    expect(refused.envelope?.status).toBeNull(); // never left this process
    expect(refused.envelope?.error).toContain('191');
  });

  test('a 191-character key is accepted by both layers', async () => {
    test.skip(slug === null, 'no retryable import');

    // The other side of the boundary. If the backend ever tightened to 190,
    // this fails and the mirrored constant is shown to have drifted.
    const key = `a${'k'.repeat(190)}`;
    expect(key.length).toBe(191);

    const result = await session.call('retry_import', {
      slug: slug!,
      confirm: true,
      dry_run: true,
      idempotency_key: key,
    });

    expect(
      result.isError,
      `a 191-character key was refused somewhere: ${result.text}`
    ).toBe(false);
  });

  test('a key carried by a refused action is not consumed', async () => {
    // A 422 is not a successful action, so the middleware must not remember
    // the key. Induced with a slug that cannot exist, so the refusal comes
    // from the endpoint rather than from a guard in this server.
    const key = uniqueKey('audit-unconsumed');

    const refused = await session.call('retry_import', {
      slug: 'audit-nonexistent-slug-000000000',
      confirm: true,
      dry_run: true,
      idempotency_key: key,
    });
    expect(refused.isError).toBe(true);

    test.skip(slug === null, 'no retryable import to reuse the key against');

    // The same key again, now on a call that should work. If the failed
    // attempt had burned it, this would come back 409.
    const second = await session.call('retry_import', {
      slug: slug!,
      confirm: true,
      dry_run: true,
      idempotency_key: key,
    });

    expect(second.envelope?.status, `the key was consumed by a refused action: ${second.text}`).not.toBe(
      409
    );
  });
});
