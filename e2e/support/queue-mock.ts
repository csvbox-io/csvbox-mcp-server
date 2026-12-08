import type { Page } from '@playwright/test';
import { MOCK_CSVBOX_URL, MOCK_LLM_URL } from '../../playwright.config';

export interface CsvboxResponse {
  status?: number;
  body?: unknown;
}

export interface LlmResponse {
  text?: string;
  stopReason?: string;
  raw?: unknown;
  status?: number;
}

export interface CapturedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
}

async function post(page: Page, url: string, data: unknown): Promise<void> {
  const res = await page.request.post(url, { data });
  if (!res.ok()) {
    throw new Error(`mock admin call to ${url} failed: ${res.status()}`);
  }
}

export function queueCsvboxResponse(page: Page, response: CsvboxResponse): Promise<void> {
  return post(page, `${MOCK_CSVBOX_URL}/__mock__/queue`, response);
}

export function queueLlmResponse(page: Page, response: LlmResponse): Promise<void> {
  return post(page, `${MOCK_LLM_URL}/__mock__/queue`, response);
}

export async function resetMocks(page: Page): Promise<void> {
  await post(page, `${MOCK_CSVBOX_URL}/__mock__/reset`, {});
  await post(page, `${MOCK_LLM_URL}/__mock__/reset`, {});
}

async function getRequests(page: Page, base: string): Promise<CapturedRequest[]> {
  const res = await page.request.get(`${base}/__mock__/requests`);
  return res.json();
}

export function getCsvboxRequests(page: Page): Promise<CapturedRequest[]> {
  return getRequests(page, MOCK_CSVBOX_URL);
}

export function getLlmRequests(page: Page): Promise<CapturedRequest[]> {
  return getRequests(page, MOCK_LLM_URL);
}

/**
 * One captured request, taken apart so specs can assert on structure.
 *
 * `path` keeps the query string off, `query` carries it parsed, `json` is the
 * body parsed when it was JSON (and `undefined` when it was not — a multipart
 * upload, or an empty body). The raw `bodyText` stays available for the
 * multipart cases, where there is nothing to parse but there is something to
 * look for.
 *
 * The point of this shape is that `expect(query.per_page).toBe('200')` fails
 * for one legible reason, where a substring assertion against a whole URL can
 * pass on a coincidence (`per_page=2000` contains `per_page=200`).
 */
export interface ParsedRequest extends CapturedRequest {
  /** Path with the query string removed, byte-identical otherwise. */
  path: string;
  /** Query parameters, decoded. Repeated keys keep their last value. */
  query: Record<string, string>;
  /** The body parsed as JSON, or `undefined` when it was not JSON. */
  json?: Record<string, unknown>;
  /** One header, lower-cased name, or `undefined` when absent. */
  header(name: string): string | undefined;
}

function parse(captured: CapturedRequest): ParsedRequest {
  const cut = captured.path.search(/[?#]/);
  const path = cut === -1 ? captured.path : captured.path.slice(0, cut);
  const search = cut === -1 ? '' : captured.path.slice(cut + 1);

  const query: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(search)) {
    query[key] = value;
  }

  let json: Record<string, unknown> | undefined;
  try {
    const parsed = captured.bodyText ? JSON.parse(captured.bodyText) : undefined;
    json = parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    // Not JSON — a multipart upload or a malformed body. `bodyText` is still there.
    json = undefined;
  }

  return {
    ...captured,
    path,
    query,
    json,
    header(name: string) {
      const value = captured.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    },
  };
}

/**
 * The last request the CSVBox mock received, taken apart.
 *
 * Throws rather than returning undefined when nothing was recorded: a spec
 * reaching for "the request that was made" when none was is a failed
 * assertion, and an undefined that flows into `.query.page` would report as a
 * confusing property-of-undefined error several lines later.
 */
export async function lastCsvboxRequest(page: Page): Promise<ParsedRequest> {
  const requests = await getCsvboxRequests(page);
  const last = requests[requests.length - 1];
  if (!last) {
    throw new Error(
      'expected the CSVBox mock to have recorded a request, but its log is empty'
    );
  }
  return parse(last);
}

/** Every request the CSVBox mock received, each taken apart. */
export async function csvboxRequests(page: Page): Promise<ParsedRequest[]> {
  return (await getCsvboxRequests(page)).map(parse);
}
