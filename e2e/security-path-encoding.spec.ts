import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import {
  selectTool,
  fillField,
  setCheckbox,
  executeTool,
  closeResults,
} from './support/tool-page';
import { queueCsvboxResponse, lastCsvboxRequest } from './support/queue-mock';

/**
 * A slug can never leave its path segment.
 *
 * Every tool that interpolates an identifier into a request path is checked
 * against the same hostile set, and the assertion is on the path the mock
 * ACTUALLY received — not on what the client intended to send. That is the
 * only form of this test worth having: the mock's own routing spec proves it
 * does not decode before matching, so a value arriving as one segment here
 * means it stayed one segment on the wire.
 */

/**
 * Every slug-taking tool, with the path shape it builds.
 *
 * `paginated` matters for the assertion: those tools legitimately carry
 * `per_page` in the query, so "the query is empty" is the wrong invariant for
 * them. What has to hold everywhere is that nothing from the SLUG appears in
 * the query — that is the leak a `?` in a slug would cause.
 */
const SLUG_TOOLS: {
  title: string;
  path: (slug: string) => string;
  write?: boolean;
  paginated?: boolean;
}[] = [
  { title: 'Get CSVBox Import', path: (slug) => `/1.1/import/${slug}` },
  {
    title: 'List CSVBox Import Chunks',
    path: (slug) => `/1.1/import/${slug}/chunks`,
    paginated: true,
  },
  {
    title: 'List CSVBox Import Errors',
    path: (slug) => `/1.1/import/${slug}/errors`,
    paginated: true,
  },
  { title: 'Retry CSVBox Import', path: (slug) => `/1.1/import/${slug}/retry`, write: true },
  { title: 'Cancel CSVBox Import', path: (slug) => `/1.1/import/${slug}/cancel`, write: true },
];

/** Query keys a tool may legitimately send on its own behalf. */
const ALLOWED_QUERY_KEYS = ['page', 'per_page'];

/** Hostile slug, and the single encoded segment it must become. */
const HOSTILE: [string, string][] = [
  ['../sheet', '..%2Fsheet'],
  ['../../account/usage', '..%2F..%2Faccount%2Fusage'],
  ['imp_1?per_page=99999', 'imp_1%3Fper_page%3D99999'],
  ['imp_1#fragment', 'imp_1%23fragment'],
  ['imp_1%2e%2e', 'imp_1%252e%252e'],
  ['imp 1', 'imp%201'],
  ['imp_é', 'imp_%C3%A9'],
  ['imp_1&x=2', 'imp_1%26x%3D2'],
];

test.describe('a slug stays inside one path segment', () => {
  test.beforeEach(async ({ page }) => {
    await connectAndOpenTools(page);
  });

  for (const tool of SLUG_TOOLS) {
    test(`${tool.title} encodes every hostile slug`, async ({ page }) => {
      for (const [slug, encoded] of HOSTILE) {
        await selectTool(page, tool.title);
        await queueCsvboxResponse(page, { status: 200, body: { ok: true } });
        await fillField(page, 'slug', slug);
        if (tool.write) {
          await setCheckbox(page, 'confirm', true);
        }
        await executeTool(page);

        const request = await lastCsvboxRequest(page);
        expect(request.path, `${tool.title} with slug ${JSON.stringify(slug)}`).toBe(
          tool.path(encoded)
        );

        // Nothing from the slug leaked into the query string either, which is
        // the other way a `?` in a slug could change the request. A paginated
        // tool's own `per_page` is expected; anything else is not.
        const unexpected = Object.keys(request.query).filter(
          (key) => !ALLOWED_QUERY_KEYS.includes(key)
        );
        expect(
          unexpected,
          `${tool.title} with slug ${JSON.stringify(slug)} leaked query keys`
        ).toEqual([]);
        if (tool.paginated) {
          // And the page size is still the server's own, not one smuggled in
          // through the slug (`imp_1?per_page=99999`).
          expect(request.query.per_page).toBe('100');
        }
        await closeResults(page);
      }
    });
  }

  test('the double-encoding case is not decoded twice anywhere', async ({ page }) => {
    // `imp_1%2e%2e` is the case a single layer of decoding somewhere in the
    // chain would turn back into `imp_1..`. Asserting the fully-encoded form
    // arrived proves no layer helpfully decoded it.
    await selectTool(page, 'Get CSVBox Import');
    await queueCsvboxResponse(page, { status: 200, body: { ok: true } });
    await fillField(page, 'slug', 'imp_1%2e%2e');
    await executeTool(page);

    const request = await lastCsvboxRequest(page);
    expect(request.path).toBe('/1.1/import/imp_1%252e%252e');
    expect(request.path).not.toContain('imp_1..');
  });
});
