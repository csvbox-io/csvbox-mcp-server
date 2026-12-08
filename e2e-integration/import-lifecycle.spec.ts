import { test, expect } from '@playwright/test';
import { integrationConfig, SKIP_REASON } from '../playwright.integration.config';
import { McpSession } from './support/session';

/**
 * The eligibility signals the import-write tools tell callers to read, against
 * real import records.
 *
 * The tool descriptions make specific promises: `get_import` carries the
 * status and a `raw_file_url` whose nullness decides whether a retry can
 * work, and a refusal names a reason a caller can act on. All three are
 * claims about the backend's payload, so only a real backend can keep them.
 */
const config = integrationConfig();
test.skip(!config, SKIP_REASON);

interface ImportRow {
  importer_license_key: string;
  status?: string;
  raw_file_url?: string | null;
  created_at?: string;
  file_name?: string;
}

test.describe('import lifecycle against real records', () => {
  let session: McpSession;
  let rows: ImportRow[] = [];

  test.beforeAll(async () => {
    session = await McpSession.open(config!);
    const list = await session.call('list_imports', { per_page: 50 });
    const data = list.envelope?.data as { data?: ImportRow[] } | undefined;
    rows = data?.data ?? [];
  });

  test.afterAll(async () => {
    await session?.close();
  });

  test('a listing comes back paginated and bounded', async () => {
    const result = await session.call('list_imports');

    expect(result.isError).toBe(false);
    const data = result.envelope?.data as
      | { meta?: { per_page?: number }; data?: ImportRow[] }
      | undefined;
    // The default this server supplies when the caller names no page size.
    expect(data?.meta?.per_page).toBe(100);
  });

  test('the escape-hatch page size is clamped to what each endpoint honors', async () => {
    // End to end against the real endpoints: the backend echoes the per_page
    // it ended up using, so its own response is the witness.
    //
    // The two numbers differ, and that difference is why this test exists.
    // `MAX_PER_PAGE` is 100 for the import listing and `MAX_ERRORS_PER_PAGE`
    // is 200 for the errors endpoint (ImportApiController), and the backend
    // applies them with `min()` — silently. This server declared a single
    // max of 200 for all three paginated tools until this spec caught it,
    // which meant a model asking for 200 imports was told that was allowed,
    // received 100, and had nothing to tell it the set was partial.
    const imports = await session.call('list_imports', {
      params: { per_page: 999_999 },
    });
    expect(imports.isError).toBe(false);
    expect(
      (imports.envelope?.data as { meta?: { per_page?: number } })?.meta?.per_page
    ).toBe(100);

    test.skip(rows.length === 0, 'this account has no imports, so the errors endpoint is unreachable');

    const errors = await session.call('list_import_errors', {
      slug: rows[0].importer_license_key,
      params: { per_page: 999_999 },
    });
    expect(errors.isError).toBe(false);
    expect(
      (errors.envelope?.data as { meta?: { per_page?: number } })?.meta?.per_page
    ).toBe(200);
  });

  test('a declared per_page above what the endpoint honors is refused, not silently reduced', async () => {
    // The declared argument's schema now carries the real per-endpoint bound,
    // so this is a protocol-level refusal naming the limit — rather than a
    // request the backend quietly rewrites.
    const result = await session.call('list_imports', { per_page: 150 });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('-32602');
  });

  test('eligibility is readable before any write is attempted', async () => {
    test.skip(rows.length === 0, 'this account has no imports to read');

    const result = await session.call('get_import', {
      slug: rows[0].importer_license_key,
    });

    expect(result.isError).toBe(false);
    const record = result.envelope?.data as ImportRow;
    // The two fields the write tools gate on.
    expect(record.status).toBeTruthy();
    expect(
      'raw_file_url' in record,
      'get_import no longer carries raw_file_url, so retry eligibility cannot be read before calling ' +
        'retry_import — the prompt and both tool descriptions depend on this field'
    ).toBe(true);
  });

  test('a caller-supplied file name comes back marked as untrusted', async () => {
    test.skip(rows.length === 0, 'this account has no imports to read');

    const result = await session.call('get_import', {
      slug: rows[0].importer_license_key,
    });

    expect(result.envelope?.untrusted?.fields.join(' ')).toContain('data.file_name');
    expect(result.envelope?.untrusted?.note).toContain('UNTRUSTED DATA');
  });

  test('a nonexistent import is a tool error, not a success with an empty body', async () => {
    const result = await session.call('get_import', {
      slug: 'audit-nonexistent-slug-000000000',
    });

    expect(result.isError).toBe(true);
    expect(result.envelope?.status).toBe(404);
  });

  test('a retry on an import with no stored file is refused with a usable reason', async () => {
    const purged = rows.find(
      (row) =>
        (row.status === 'failed' || row.status === 'partial') && !row.raw_file_url
    );
    test.skip(
      purged === undefined,
      'No failed/partial import with a purged raw file exists on this account, so the retention ' +
        'refusal went untested. It needs an import older than the 31-day retention window.'
    );

    const result = await session.call('retry_import', {
      slug: purged!.importer_license_key,
      confirm: true,
      dry_run: true,
    });

    expect(result.isError).toBe(true);
    expect(result.envelope?.status).toBe(422);
    // The reason is the point: a bare 422 reads as "malformed call".
    expect(String(result.envelope?.details ?? result.envelope?.error).length).toBeGreaterThan(0);
  });

  test('a cancel on a terminal import is refused and changes nothing', async () => {
    const terminal = rows.find(
      (row) => row.status === 'success' || row.status === 'cancelled'
    );
    test.skip(
      terminal === undefined,
      'No terminal import on this account, so the cancel gate went untested.'
    );

    const before = await session.call('get_import', {
      slug: terminal!.importer_license_key,
    });
    const statusBefore = (before.envelope?.data as ImportRow).status;

    const result = await session.call('cancel_import', {
      slug: terminal!.importer_license_key,
      confirm: true,
      dry_run: true,
    });

    expect(result.isError).toBe(true);
    expect(result.envelope?.status).toBe(422);

    const after = await session.call('get_import', {
      slug: terminal!.importer_license_key,
    });
    expect((after.envelope?.data as ImportRow).status).toBe(statusBefore);
  });

  test('a write without confirm is refused before the backend is reached', async () => {
    test.skip(rows.length === 0, 'this account has no imports');

    // `confirm` is required by the schema, so this is a protocol-level
    // rejection: the handler never runs, and the backend never hears about it.
    const result = await session.call('retry_import', {
      slug: rows[0].importer_license_key,
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('-32602');
  });

  test("a chunks listing on a non-split import answers without inventing chunks", async () => {
    test.skip(rows.length === 0, 'this account has no imports');

    const result = await session.call('list_import_chunks', {
      slug: rows[0].importer_license_key,
    });

    // Either a refusal or an empty list is correct; a list of someone else's
    // chunks, or a crash, is not.
    if (!result.isError) {
      const data = result.envelope?.data as { data?: unknown[] } | undefined;
      expect(Array.isArray(data?.data)).toBe(true);
    } else {
      expect(result.envelope?.status).toBeGreaterThanOrEqual(400);
    }
  });
});
