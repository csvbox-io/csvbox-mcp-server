/**
 * Shared pagination input for the paginated import-read tools.
 *
 * `page` and `per_page` are declared explicitly rather than hidden inside an
 * untyped record, for two reasons: a model cannot guess parameter names it
 * cannot see (and CSVBox ignores unknown query params rather than rejecting
 * them, so a wrong guess looks like "there is only one page"), and an object
 * schema carrying `additionalProperties` but no `properties` is rejected
 * outright by strict function-calling validators. `params` stays as an escape
 * hatch for filters this server does not model.
 */

import { z } from "zod";

/**
 * Sent when the caller names no page size. A list endpoint left unbounded can
 * return an entire import's error rows in one text block, which at CSVBox's
 * row limits is large enough to exhaust a model's context — or to exceed V8's
 * maximum string length inside `JSON.stringify`.
 */
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 200;

export const paginationShape = {
  page: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("1-based page number. Defaults to the API's first page."),
  per_page: z
    .number()
    .int()
    .positive()
    .max(MAX_PAGE_SIZE)
    .optional()
    .describe(
      `Rows per page (max ${MAX_PAGE_SIZE}). Defaults to ${DEFAULT_PAGE_SIZE}.`
    ),
  params: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Escape hatch for any other query parameter, forwarded to CSVBox as-is."
    ),
};

export interface PaginationInput {
  page?: number;
  per_page?: number;
  params?: Record<string, unknown>;
}

/**
 * Collapse the declared arguments and the escape hatch into one query object.
 * An explicit `page`/`per_page` wins over the same key inside `params`; a
 * `per_page` supplied either way suppresses the default.
 */
export function toQuery(input: PaginationInput): Record<string, unknown> {
  const { page, per_page, params } = input;
  const query: Record<string, unknown> = { ...params };
  if (page !== undefined) query.page = page;
  if (per_page !== undefined) query.per_page = per_page;
  if (query.per_page === undefined) query.per_page = DEFAULT_PAGE_SIZE;
  return query;
}
