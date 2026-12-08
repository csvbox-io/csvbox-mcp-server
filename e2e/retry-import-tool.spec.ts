import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import {
  selectTool,
  fillField,
  setCheckbox,
  executeTool,
  readResult,
} from './support/tool-page';
import {
  queueCsvboxResponse,
  lastCsvboxRequest,
  getCsvboxRequests,
} from './support/queue-mock';

/**
 * `retry_import` through the Inspector UI.
 *
 * This is a mutating tool whose guards are all on the wire rather than in the
 * response: whether `confirm` and `dry_run` arrived as booleans, whether the
 * idempotency key became a header, and whether the slug stayed in its path
 * segment. Each test reads the recorded request for exactly that reason.
 */
test.describe('retry_import tool', () => {
  test.beforeEach(async ({ page }) => {
    await connectAndOpenTools(page);
    await selectTool(page, 'Retry CSVBox Import');
  });

  test('a dry run sends both flags as booleans and reports success', async ({
    page,
  }) => {
    await queueCsvboxResponse(page, {
      status: 200,
      body: { importer_license_key: 'imp_1', status: 'failed', dry_run: true },
    });

    await fillField(page, 'slug', 'imp_1');
    await setCheckbox(page, 'confirm', true);
    await setCheckbox(page, 'dry_run', true);
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(false);

    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/import/imp_1/retry');
    expect(request.method).toBe('POST');
    // Booleans, not the strings "true" — the endpoint hashes the body to
    // detect a key reused with different arguments, and a 422 on a missing
    // confirm looks identical to a refusal for a real reason.
    expect(request.json).toEqual({ confirm: true, dry_run: true });
  });

  test('an idempotency key becomes a header, not a body field', async ({ page }) => {
    await queueCsvboxResponse(page, { status: 200, body: { ok: true } });

    await fillField(page, 'slug', 'imp_1');
    await setCheckbox(page, 'confirm', true);
    await fillField(page, 'idempotency_key', '9f1c2e4a-7b63-4d18-9a52-0c3f8e5d6b71');
    await executeTool(page);

    const request = await lastCsvboxRequest(page);
    expect(request.header('idempotency-key')).toBe(
      '9f1c2e4a-7b63-4d18-9a52-0c3f8e5d6b71'
    );
    // In the body it would change the request hash and make every legitimate
    // replay a 409.
    expect(request.json).toEqual({ confirm: true });
  });

  test('no idempotency key means no header at all', async ({ page }) => {
    await queueCsvboxResponse(page, { status: 200, body: { ok: true } });

    await fillField(page, 'slug', 'imp_1');
    await setCheckbox(page, 'confirm', true);
    await executeTool(page);

    // An empty header would claim a key named "".
    const request = await lastCsvboxRequest(page);
    expect(request.header('idempotency-key')).toBeUndefined();
  });

  test('a key that cannot be sent as a header is refused before any request', async ({
    page,
  }) => {
    await fillField(page, 'slug', 'imp_1');
    await setCheckbox(page, 'confirm', true);
    await fillField(page, 'idempotency_key', 'clé-with-non-ascii');
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('Printable ASCII');
    // Unguarded this is the silent case: Node accepts it and latin1-mangles it
    // on the wire, so the key stored is not the key sent.
    expect(await getCsvboxRequests(page)).toEqual([]);
  });

  test("the API's refusal is preserved, status and body", async ({ page }) => {
    await queueCsvboxResponse(page, {
      status: 422,
      body: { errors: 'This import has no stored file to retry from.' },
    });

    await fillField(page, 'slug', 'imp_purged');
    await setCheckbox(page, 'confirm', true);
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('422');
    // The reason is the actionable part — it is what tells a caller the file
    // aged out rather than that the call was malformed.
    expect(result.text).toContain('no stored file to retry from');
  });

  test('a hostile slug stays inside one path segment', async ({ page }) => {
    await queueCsvboxResponse(page, { status: 200, body: { ok: true } });

    await fillField(page, 'slug', '../../account/usage');
    await setCheckbox(page, 'confirm', true);
    await executeTool(page);

    // Unencoded this would POST to /1.1/account/usage — a different endpoint
    // reached through a mutating tool.
    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/import/..%2F..%2Faccount%2Fusage/retry');
  });
});
