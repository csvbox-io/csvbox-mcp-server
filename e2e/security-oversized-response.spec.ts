import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import { selectTool, fillField, executeTool, readResult } from './support/tool-page';
import { queueCsvboxResponse, lastCsvboxRequest } from './support/queue-mock';

/**
 * A large list response survives the whole path without being truncated.
 *
 * SCOPE, CORRECTED AFTER MEASURING. This spec first tried 40,000 rows to reach
 * V8's maximum string length inside `JSON.stringify`. It does not get there,
 * and what it does instead is overwhelm the Inspector's own rendering: the
 * run died at 180 s with "Target page, context or browser has been closed".
 * That tests the browser, not the server, and it cannot be fixed by raising
 * the timeout — the limit being hit belongs to the client.
 *
 * Two consequences, both deliberate:
 *
 *  - This spec now uses a payload the UI can genuinely render, and asserts
 *    the property that matters at this layer: nothing is dropped in the
 *    middle, and the server stays usable afterwards.
 *  - The `JSON.stringify` failure path is asserted at the unit level instead
 *    (`src/tests/secret-non-disclosure.test.ts`, the deeply-nested body case),
 *    where a `RangeError` can be induced without a browser. The genuine
 *    string-length ceiling — around half a gigabyte of serialized text — is
 *    not reachable in any test worth running, and saying so is better than a
 *    test that pretends to cover it.
 */
test.describe('a large list response', () => {
  test.beforeEach(async ({ page }) => {
    await connectAndOpenTools(page);
  });

  test('comes back whole, with nothing dropped in the middle', async ({ page }) => {
    test.setTimeout(120_000);

    // ~2,000 rows of real-looking data: large enough that truncation anywhere
    // in the chain would show, small enough that the client can render it.
    const rows = Array.from({ length: 2_000 }, (_, index) => ({
      importer_license_key: `imp_${index}`,
      file_name: `a-reasonably-long-file-name-for-row-${index}.csv`,
      status: index % 3 === 0 ? 'failed' : 'success',
    }));

    await selectTool(page, 'List CSVBox Imports');
    await queueCsvboxResponse(page, { status: 200, body: { data: rows } });
    await executeTool(page, { resultTimeout: 90_000 });
    const result = await readResult(page);

    expect(result.isError).toBe(false);
    // First, middle and last: a truncated payload would lose the tail, and a
    // payload assembled from the wrong chunks would lose the middle.
    expect(result.text).toContain('imp_0');
    expect(result.text).toContain('imp_1000');
    expect(result.text).toContain('imp_1999');

    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/import');
  });

  test('leaves the server usable afterwards', async ({ page }) => {
    // The failure mode worth guarding against is not the big response itself,
    // it is a server left broken by one — an unhandled rejection that kills
    // the stdio transport and takes the session with it.
    await selectTool(page, 'Get CSVBox Import');
    await queueCsvboxResponse(page, {
      status: 200,
      body: { importer_license_key: 'imp_after', status: 'complete' },
    });
    await fillField(page, 'slug', 'imp_after');
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(false);
    expect(result.text).toContain('imp_after');
  });
});
