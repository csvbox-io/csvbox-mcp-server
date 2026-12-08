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

test.describe('cancel_import tool', () => {
  test.beforeEach(async ({ page }) => {
    await connectAndOpenTools(page);
    await selectTool(page, 'Cancel CSVBox Import');
  });

  test('a dry run previews without mutating and reports success', async ({ page }) => {
    await queueCsvboxResponse(page, {
      status: 200,
      body: { importer_license_key: 'imp_1', status: 'cancelled', dry_run: true },
    });

    await fillField(page, 'slug', 'imp_1');
    await setCheckbox(page, 'confirm', true);
    await setCheckbox(page, 'dry_run', true);
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(false);

    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/import/imp_1/cancel');
    expect(request.json).toEqual({ confirm: true, dry_run: true });
  });

  test('a real cancel sends confirm alone, with no dry_run key invented', async ({
    page,
  }) => {
    await queueCsvboxResponse(page, { status: 200, body: { status: 'cancelled' } });

    await fillField(page, 'slug', 'imp_1');
    await setCheckbox(page, 'confirm', true);
    await executeTool(page);

    // `dry_run: false` and an absent `dry_run` are the same thing to the API,
    // but sending a key the caller never set changes the body hash the
    // idempotency middleware computes.
    const request = await lastCsvboxRequest(page);
    expect(request.json).toEqual({ confirm: true });
  });

  test('an idempotency key becomes a header', async ({ page }) => {
    await queueCsvboxResponse(page, { status: 200, body: { ok: true } });

    await fillField(page, 'slug', 'imp_1');
    await setCheckbox(page, 'confirm', true);
    await fillField(page, 'idempotency_key', 'cancel-once-4f2a');
    await executeTool(page);

    const request = await lastCsvboxRequest(page);
    expect(request.header('idempotency-key')).toBe('cancel-once-4f2a');
  });

  test('an over-length key is refused before any request', async ({ page }) => {
    await fillField(page, 'slug', 'imp_1');
    await setCheckbox(page, 'confirm', true);
    // 192 characters: one past the backend's own MAX_IDENTIFIER_LENGTH.
    await fillField(page, 'idempotency_key', 'k'.repeat(192));
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('191');
    expect(await getCsvboxRequests(page)).toEqual([]);
  });

  test('cancelling a terminal import surfaces the refusal as a tool error', async ({
    page,
  }) => {
    await queueCsvboxResponse(page, {
      status: 422,
      body: { errors: 'Only an ongoing import can be cancelled.' },
    });

    await fillField(page, 'slug', 'imp_done');
    await setCheckbox(page, 'confirm', true);
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('422');
    expect(result.text).toContain('Only an ongoing import can be cancelled.');
  });

  test('a hostile slug stays inside one path segment', async ({ page }) => {
    await queueCsvboxResponse(page, { status: 200, body: { ok: true } });

    await fillField(page, 'slug', 'imp_1?confirm=1#x');
    await setCheckbox(page, 'confirm', true);
    await executeTool(page);

    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/import/imp_1%3Fconfirm%3D1%23x/cancel');
    expect(request.query).toEqual({});
  });
});
