import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import { selectTool, fillField, executeTool, readResult } from './support/tool-page';
import { queueCsvboxResponse, lastCsvboxRequest } from './support/queue-mock';

test.describe('list_import_chunks tool', () => {
  test.beforeEach(async ({ page }) => {
    await connectAndOpenTools(page);
    await selectTool(page, 'List CSVBox Import Chunks');
  });

  test("a split import's chunks are listed, with the page size bounded", async ({
    page,
  }) => {
    await queueCsvboxResponse(page, {
      status: 200,
      body: {
        importer_license_key: 'imp_parent',
        data: [
          { importer_license_key: 'imp_c1', status: 'complete' },
          { importer_license_key: 'imp_c2', status: 'failed' },
        ],
        meta: { current_page: 1, last_page: 1, per_page: 100, total: 2 },
      },
    });

    await fillField(page, 'slug', 'imp_parent');
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(false);
    expect(result.text).toContain('imp_c2');

    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/import/imp_parent/chunks');
    expect(request.query).toEqual({ per_page: '100' });
  });

  test('explicit paging reaches the chunks endpoint', async ({ page }) => {
    await queueCsvboxResponse(page, { status: 200, body: { data: [] } });

    await fillField(page, 'slug', 'imp_parent');
    await fillField(page, 'page', '2');
    await fillField(page, 'per_page', '50');
    await executeTool(page);

    const request = await lastCsvboxRequest(page);
    expect(request.query).toEqual({ page: '2', per_page: '50' });
  });

  test('chunks carry no untrusted marker, because they carry no uploader text', async ({
    page,
  }) => {
    // Marking a payload that has no caller-supplied field in it would teach a
    // reader to skip the marker where it does matter.
    await queueCsvboxResponse(page, {
      status: 200,
      body: { data: [{ importer_license_key: 'imp_c1', row_count: 10 }] },
    });

    await fillField(page, 'slug', 'imp_parent');
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(false);
    expect(result.text).not.toContain('UNTRUSTED DATA');
  });

  test('a refusal from the endpoint surfaces as a tool error', async ({ page }) => {
    await queueCsvboxResponse(page, {
      status: 422,
      body: { errors: 'This import is not split into chunks.' },
    });

    await fillField(page, 'slug', 'imp_single');
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('422');
    expect(result.text).toContain('not split into chunks');
  });

  test('a hostile slug stays inside one path segment', async ({ page }) => {
    await queueCsvboxResponse(page, { status: 200, body: { data: [] } });

    await fillField(page, 'slug', '../sheet');
    await executeTool(page);

    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/import/..%2Fsheet/chunks');
  });
});
