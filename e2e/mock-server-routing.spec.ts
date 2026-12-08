import { test, expect } from './support/fixtures';
import { queueCsvboxResponse, lastCsvboxRequest } from './support/queue-mock';
import { MOCK_CSVBOX_URL } from '../playwright.config';

/**
 * The mock CSVBox server's own routing, tested directly over HTTP with no
 * Inspector and no MCP server in the way.
 *
 * This exists because every other spec's assertions are only worth what this
 * mock's route matching is worth. Two properties in particular:
 *
 *  - A hostile slug must stay inside ONE path segment. The tool layer encodes
 *    it with `encodeURIComponent`, and the whole point of that encoding is
 *    that `a/b` becomes `a%2Fb` and cannot address a different endpoint. If
 *    this mock decoded the path before matching, `/1.1/import/..%2Fsheet`
 *    would be matched as `/1.1/sheet` and a spec asserting "the encoding
 *    protects the path" would pass while production was unprotected.
 *  - A routed-but-unqueued request must be loudly distinct from an unrouted
 *    one, so a spec that forgot to queue fails differently from a tool that
 *    called an endpoint nobody taught this mock about.
 */

test.describe('mock CSVBox server routing', () => {
  test('a percent-encoded slug stays one segment and reaches the import route', async ({
    page,
  }) => {
    await queueCsvboxResponse(page, { status: 200, body: { reached: 'import' } });

    const response = await page.request.get(
      `${MOCK_CSVBOX_URL}/1.1/import/..%2Fsheet`
    );

    expect(response.status(), 'the encoded slug did not reach the import route').toBe(
      200
    );
    expect(await response.json()).toEqual({ reached: 'import' });

    // And it arrived undecoded, so the next assertion in any other spec is
    // reading the same bytes the server sent.
    const recorded = await lastCsvboxRequest(page);
    expect(recorded.path).toBe('/1.1/import/..%2Fsheet');
  });

  test('a raw traversal slug is not routed at all', async ({ page }) => {
    // `/1.1/import/../sheet` is two segments: no import route matches it, and
    // it must NOT fall through to a sheet route either (it is a GET, and the
    // sheet routes are POST/PUT/PATCH). A 404 attributed to routing is the
    // correct answer, and it must not consume anything from the queue.
    await queueCsvboxResponse(page, { status: 200, body: { must: 'not be used' } });

    const response = await page.request.get(`${MOCK_CSVBOX_URL}/1.1/import/../sheet`);

    expect(response.status()).toBe(404);
    expect((await response.json()).error).toContain('no mock route for GET');

    // The queued response is still there, unconsumed — proof the 404 came from
    // routing rather than from a handler that answered and shifted the queue.
    const stillQueued = await page.request.get(
      `${MOCK_CSVBOX_URL}/1.1/account/usage`
    );
    expect(stillQueued.status()).toBe(200);
    expect(await stillQueued.json()).toEqual({ must: 'not be used' });
  });

  test('every endpoint the tools call is routed', async ({ page }) => {
    // One entry per endpoint the API client in src/services/csvbox-api.ts can
    // issue. A tool added later that calls something new fails here with a
    // routing 404 rather than with a confusing "no mock response queued".
    const endpoints: [string, string][] = [
      ['POST', '/1.1/sheet'],
      ['PUT', '/1.1/sheet/lic_1'],
      ['PATCH', '/1.1/sheet/lic_1'],
      ['POST', '/1.1/file'],
      ['GET', '/1.1/import'],
      ['GET', '/1.1/import/imp_1'],
      ['GET', '/1.1/import/imp_1/chunks'],
      ['GET', '/1.1/import/imp_1/errors'],
      ['POST', '/1.1/import/imp_1/retry'],
      ['POST', '/1.1/import/imp_1/cancel'],
      ['GET', '/1.1/account/usage'],
    ];

    for (const [method, path] of endpoints) {
      await queueCsvboxResponse(page, { status: 200, body: { path } });
      const response = await page.request.fetch(`${MOCK_CSVBOX_URL}${path}`, {
        method,
        data: method === 'GET' ? undefined : {},
      });
      expect(response.status(), `${method} ${path} was not routed`).toBe(200);
      expect(await response.json()).toEqual({ path });
    }
  });

  test('a routed endpoint with nothing queued answers the loud unmocked failure', async ({
    page,
  }) => {
    const response = await page.request.get(`${MOCK_CSVBOX_URL}/1.1/import`);

    expect(response.status(), 'an unqueued request did not fail loudly').toBe(599);
    expect((await response.json()).error).toBe(
      'no mock response queued for this request'
    );
  });

  test('a query string does not change which route matches', async ({ page }) => {
    await queueCsvboxResponse(page, { status: 200, body: { ok: true } });

    const response = await page.request.get(
      `${MOCK_CSVBOX_URL}/1.1/import?page=2&per_page=50`
    );

    expect(response.status()).toBe(200);

    const recorded = await lastCsvboxRequest(page);
    expect(recorded.path).toBe('/1.1/import');
    expect(recorded.query).toEqual({ page: '2', per_page: '50' });
  });
});
