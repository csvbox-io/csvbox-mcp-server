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

/**
 * The maximum page size each endpoint actually honors.
 *
 * These are NOT a local preference — they mirror the backend's own constants
 * in `app/Http/Controllers/ImportApiController.php`:
 *
 *   DEFAULT_PER_PAGE = 25,         MAX_PER_PAGE = 100          // list, chunks
 *   DEFAULT_ERRORS_PER_PAGE = 50,  MAX_ERRORS_PER_PAGE = 200    // errors
 *
 * and the backend applies them with `min()`, silently. That silence is why the
 * split matters: a single 200 for everything — which is what this module
 * declared until the live-backend leg caught it — advertises a page size that
 * two of the three endpoints will not give you. A model asking for 200 imports
 * received 100 with nothing anywhere saying so, and concluded the account had
 * 100 imports.
 *
 * Declaring the real number per endpoint means an over-ask is answered here,
 * where the message can say what the limit is, instead of being quietly
 * rewritten one layer later.
 */
export const MAX_PAGE_SIZE = 100;
export const MAX_ERRORS_PAGE_SIZE = 200;

/**
 * The pagination arguments for one endpoint, bounded by what it honors.
 *
 * A function rather than a constant because the bound differs per endpoint and
 * it belongs in the schema the caller reads, not in a comment.
 */
export function paginationShape(maxPageSize: number) {
  return {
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
      .max(maxPageSize)
      .optional()
      .describe(
        `Rows per page (max ${maxPageSize}, which is what this endpoint honors — a larger value is reduced by the API without saying so). Defaults to ${Math.min(
          DEFAULT_PAGE_SIZE,
          maxPageSize
        )}.`
      ),
    params: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Escape hatch for any other query parameter, forwarded to CSVBox as-is."
      ),
  };
}

export interface PaginationInput {
  page?: number;
  per_page?: number;
  params?: Record<string, unknown>;
}

/**
 * Collapse the declared arguments and the escape hatch into one query object.
 * An explicit `page`/`per_page` wins over the same key inside `params`; a
 * `per_page` supplied either way suppresses the default.
 *
 * `maxPageSize` is then applied to whatever value survived, from whichever
 * argument carried it. The declared `per_page` is already held to it by its
 * schema, so this exists for the `params` escape hatch, which was otherwise a
 * complete way around the cap — and the cap is not a preference: an unbounded
 * list response can exhaust a model's context, or exceed V8's maximum string
 * length inside `JSON.stringify` and fail the tool outright.
 *
 * Clamped rather than refused, unlike the declared argument. A caller naming
 * `per_page` was reading the schema and is better served by being told the
 * bound; a value arriving through the escape hatch had no schema to read, so
 * refusing it would turn a harmless over-ask into a dead end. A non-numeric
 * value is passed through untouched — inventing a number for it is not this
 * layer's call, and CSVBox ignores a query parameter it cannot read.
 */
export function toQuery(
  input: PaginationInput,
  maxPageSize: number
): Record<string, unknown> {
  const { page, per_page, params } = input;
  const query: Record<string, unknown> = { ...params };
  if (page !== undefined) query.page = page;
  if (per_page !== undefined) query.per_page = per_page;
  if (query.per_page === undefined) {
    query.per_page = Math.min(DEFAULT_PAGE_SIZE, maxPageSize);
  }
  if (typeof query.per_page === "number" && query.per_page > maxPageSize) {
    query.per_page = maxPageSize;
  }
  return query;
}
