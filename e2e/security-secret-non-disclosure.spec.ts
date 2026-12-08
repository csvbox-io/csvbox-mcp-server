import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import {
  selectTool,
  fillField,
  executeTool,
  readResult,
  closeResults,
} from './support/tool-page';
import { queueCsvboxResponse } from './support/queue-mock';
import { PINNED_CREDENTIALS, NO_CREDS_URL } from '../playwright.config';

/**
 * Credential non-disclosure, at the level where only a browser can check it.
 *
 * The EXHAUSTIVE sweep — every registered tool across success, HTTP error,
 * transport failure and missing-credential paths, with sentinel credentials —
 * lives in `src/tests/secret-non-disclosure.test.ts`. That property is about
 * the CONTENT of the envelope, not about rendering, and at the unit level all
 * four paths can be induced for all sixteen tools in about a second.
 *
 * What is left here is what the unit level cannot see: that the value reaching
 * the rendered panel is also clean, through the real Inspector, the real
 * stdio transport and a real socket. The sentinels are the values
 * `playwright.config.ts` pins into the spawned server, imported from there so
 * the two cannot drift.
 */

function expectNoSentinel(text: string, where: string): void {
  for (const [label, value] of Object.entries(PINNED_CREDENTIALS)) {
    expect(text.includes(value), `${where} disclosed the ${label}`).toBe(false);
  }
}

test.describe('no rendered result discloses a credential', () => {
  test('on a success and on an authentication failure', async ({ page }) => {
    await connectAndOpenTools(page);

    for (const outcome of [
      { status: 200, body: { data: [{ importer_license_key: 'imp_1' }] } },
      { status: 401, body: { errors: 'Invalid API credentials.' } },
    ]) {
      await selectTool(page, 'List CSVBox Imports');
      await queueCsvboxResponse(page, outcome);
      await executeTool(page);
      const result = await readResult(page);

      expectNoSentinel(result.text, `the rendered result for ${outcome.status}`);
      // Closed between iterations: an open results panel covers the form, and
      // the next `selectTool` then fails on a hidden Execute button rather
      // than on anything to do with credentials.
      await closeResults(page);
    }
  });

  test("when the API echoes the request's own credential headers back", async ({
    page,
  }) => {
    // The channel this closes: `details` is the upstream body, passed through
    // verbatim before this change. `CSVBOX_API_BASE_URL` is
    // operator-configurable, so whatever answers that socket decides what
    // lands in a tool result — and from there in the model's context and the
    // session transcript.
    await connectAndOpenTools(page);
    await selectTool(page, 'List CSVBox Imports');
    await queueCsvboxResponse(page, {
      status: 400,
      body: {
        errors: 'Bad request',
        received_headers: {
          'x-csvbox-api-key': PINNED_CREDENTIALS.csvboxApiKey,
          'x-csvbox-secret-api-key': PINNED_CREDENTIALS.csvboxApiSecret,
        },
      },
    });

    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expectNoSentinel(result.text, 'an error body echoing the credential headers');
    // Redacted, not dropped: the caller can still see that the upstream
    // echoed its headers back, which is itself worth knowing.
    expect(result.text).toContain('redacted');
  });

  test('on an unscripted-endpoint failure, and without proposing an unsafe remedy', async ({
    page,
  }) => {
    await connectAndOpenTools(page);
    await selectTool(page, 'Get CSVBox Account Usage');
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expectNoSentinel(result.text, 'the unscripted-endpoint failure');
    // Whatever this server says about a failed connection, it must never
    // propose disabling certificate verification: that setting is
    // process-wide and would send these credentials to whatever answers.
    expect(result.text).not.toContain('NODE_TLS_REJECT_UNAUTHORIZED');
  });

  test('and the missing-credential message names the variable, nothing else', async ({
    page,
  }) => {
    // The zero-credential Inspector instance, started with no `-e` flags and
    // a cwd containing no `.env`, so the server there genuinely has no key.
    await connectAndOpenTools(page, NO_CREDS_URL);
    await selectTool(page, 'Get CSVBox Import');
    await fillField(page, 'slug', 'imp_1');
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError).toBe(true);
    expect(result.text).toContain('CSVBOX_API_KEY');
    expectNoSentinel(result.text, 'the missing-credential failure');
  });
});
