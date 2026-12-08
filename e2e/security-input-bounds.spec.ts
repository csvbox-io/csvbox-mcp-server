import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import {
  selectTool,
  fillField,
  setCheckbox,
  executeTool,
  readResult,
  closeResults,
} from './support/tool-page';
import { getCsvboxRequests } from './support/queue-mock';

/**
 * Every caller-side refusal, driven through the real client, asserting two
 * things each time: the refusal names its constraint, and nothing was sent.
 *
 * The unit suite covers the same matrix faster. This exists because "no
 * request was issued" is the half that matters for a relay, and a stubbed
 * axios adapter cannot prove it about a real socket — here the mock server's
 * request log is the witness.
 */
test.describe('caller-side refusals never reach the API', () => {
  test.beforeEach(async ({ page }) => {
    await connectAndOpenTools(page);
  });

  test('a public_file_url that is not a public web fetch target', async ({ page }) => {
    const refused: [string, RegExp][] = [
      ['file:///etc/passwd', /only http and https/],
      ['gopher://127.0.0.1:11211/_stats', /only http and https/],
      ['data:text/csv;base64,YSxiCg==', /only http and https/],
      ['https://user:pass@files.test/a.csv', /credentials in the URL/],
      ['files.test/a.csv', /not an absolute URL/],
      ['https:///a.csv', /names no host|extra slashes/],
    ];

    for (const [url, expected] of refused) {
      await selectTool(page, 'Submit File via CSVBox REST File API');
      await fillField(page, 'sheet_license_key', 'lic-1');
      await fillField(page, 'public_file_url', url);
      await executeTool(page);
      const result = await readResult(page);

      expect(result.isError, `${url} was accepted`).toBe(true);
      expect(result.text).toMatch(expected);
      // The point of the guard: this URL would have been fetched by CSVBox's
      // own server.
      expect(await getCsvboxRequests(page), `${url} reached the API`).toEqual([]);
      await closeResults(page);
    }
  });

  test('file content that is not valid base64, or is too large', async ({ page }) => {
    const refused: [string, string, RegExp][] = [
      ['characters outside the alphabet', 'not-!!valid-base64-@@@', /not valid base64/],
      ['a truncated group', 'aGVsbG8', /not valid base64/],
      ['padding in the middle', 'aGV=sbG8=', /not valid base64/],
      // An empty string IS sent by the client rather than omitted, so this is
      // the zero-byte-upload refusal, not the "provide exactly one" guard.
      ['nothing at all', '', /file_base64 is empty/],
    ];

    for (const [label, content, expected] of refused) {
      await selectTool(page, 'Submit File via CSVBox REST File API');
      await fillField(page, 'sheet_license_key', 'lic-1');
      await fillField(page, 'file_base64', content);
      await fillField(page, 'file_name', 'data.csv');
      await executeTool(page);
      const result = await readResult(page);

      expect(result.isError, `${label} was accepted`).toBe(true);
      expect(result.text).toMatch(expected);
      expect(await getCsvboxRequests(page), `${label} reached the API`).toEqual([]);
      await closeResults(page);
    }
  });

  test('an idempotency key that cannot be sent as a header', async ({ page }) => {
    const refused: [string, string][] = [
      ['a non-ASCII character', 'clé-9f1c2e4a'],
      ['an inner space', 'key with spaces'],
      ['192 characters', 'k'.repeat(192)],
    ];

    for (const tool of ['Retry CSVBox Import', 'Cancel CSVBox Import']) {
      for (const [label, key] of refused) {
        await selectTool(page, tool);
        await fillField(page, 'slug', 'imp_1');
        await setCheckbox(page, 'confirm', true);
        await fillField(page, 'idempotency_key', key);
        await executeTool(page);
        const result = await readResult(page);

        expect(result.isError, `${tool} accepted ${label}`).toBe(true);
        expect(result.text).toMatch(/Printable ASCII|maximum is/);
        expect(await getCsvboxRequests(page)).toEqual([]);
        await closeResults(page);
      }
    }
  });

  test('a mutating import call cannot even be executed without confirm', async ({
    page,
  }) => {
    // `confirm` is required by the schema and not defaulted, and the Inspector
    // will not let a required argument go unset: Execute Tool stays disabled.
    // So the refusal is asserted where it actually happens — a client that
    // cannot construct the call is a stronger guarantee than one whose call
    // gets rejected, and it is why this is NOT written as "execute and expect
    // an error" (which simply times out waiting for a disabled button).
    //
    // The protocol-level rejection for a client that does send it anyway is
    // covered in `src/tests/tool-contracts.test.ts`.
    for (const tool of ['Retry CSVBox Import', 'Cancel CSVBox Import']) {
      await selectTool(page, tool);
      await fillField(page, 'slug', 'imp_1');

      await expect(
        page.getByRole('button', { name: 'Execute Tool' }),
        `${tool} was executable with confirm unset`
      ).toBeDisabled();
      expect(await getCsvboxRequests(page)).toEqual([]);
    }
  });

  test('a whitespace-only slug is refused, and an empty one cannot be executed', async ({
    page,
  }) => {
    // An empty or blank slug would otherwise request the collection endpoint
    // ("/1.1/import/") and read as "no such import" rather than as a bad
    // argument.
    await selectTool(page, 'Get CSVBox Import');
    await expect(
      page.getByRole('button', { name: 'Execute Tool' }),
      'get_import was executable with no slug at all'
    ).toBeDisabled();

    // A blank string IS executable — it is a non-empty value as far as the
    // form is concerned — so this one reaches the schema and is refused there.
    await fillField(page, 'slug', '   ');
    await executeTool(page);
    const result = await readResult(page);

    expect(result.isError, 'a whitespace-only slug was accepted').toBe(true);
    expect(await getCsvboxRequests(page)).toEqual([]);
    await closeResults(page);
  });
});
