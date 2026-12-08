import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import { selectTool, executeTool, readResult } from './support/tool-page';
import { queueCsvboxResponse, lastCsvboxRequest } from './support/queue-mock';
import { expectMcpIdentification } from './support/identification';

test.describe('get_account_usage tool', () => {
  test.beforeEach(async ({ page }) => {
    await connectAndOpenTools(page);
    await selectTool(page, 'Get CSVBox Account Usage');
  });

  test('usage is fetched with no arguments at all', async ({ page }) => {
    // The only tool here with an empty argument schema, so this is also the
    // end-to-end check that a no-argument call is invokable through a real
    // client without an `arguments` field.
    await queueCsvboxResponse(page, {
      status: 200,
      body: { plan: 'growth', rows_used: 12_500, rows_limit: 100_000 },
    });

    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(false);
    expect(result.text).toContain('rows_used');

    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/account/usage');
    expect(request.method).toBe('GET');
    expectMcpIdentification(request);
  });

  test('an auth failure surfaces as a tool error with its status and body', async ({
    page,
  }) => {
    await queueCsvboxResponse(page, {
      status: 403,
      body: { errors: 'This API key cannot read account usage.' },
    });

    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('403');
    expect(result.text).toContain('cannot read account usage');
  });
});
