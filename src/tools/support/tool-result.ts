/**
 * Shared MCP tool-result shaping for the API-backed tools.
 *
 * Every API-backed tool answers with one text block carrying the normalized
 * `ApiResult` envelope, and flags `isError` when and only when the operation
 * failed. That shape was duplicated per tool file; it lives here so the
 * envelope — including the `status` field on a self-detected failure — cannot
 * drift between tools.
 */

import type { ApiResult } from "../../services/csvbox-api.js";

/** One text block carrying the normalized API envelope. */
export function apiResult(result: ApiResult, compact = false) {
  return {
    content: [
      {
        type: "text" as const,
        // List responses are unbounded, so they are serialized compactly —
        // 2-space indentation inflates array-heavy payloads by ~30-40% for no
        // benefit to a model reading them.
        text: compact ? JSON.stringify(result) : JSON.stringify(result, null, 2),
      },
    ],
    isError: !result.ok,
  };
}

/**
 * A failure the tool detected itself (a guard, or a serialization error),
 * shaped like `ApiFailure` so a caller can parse one envelope for both.
 */
export function errorResult(message: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          { ok: false, status: null, error: message },
          null,
          2
        ),
      },
    ],
    isError: true,
  };
}

/**
 * Run an API call and shape whatever comes back.
 *
 * `request()` in the API client already normalizes transport errors, HTTP
 * errors and missing credentials into an `ApiResult`, so `call` is not
 * expected to reject. The catch is still load-bearing for the one failure
 * that happens on this side of the boundary: `JSON.stringify` throwing
 * `RangeError: Invalid string length` on a response too large to serialize.
 */
export async function respondWithApi(
  call: () => Promise<ApiResult>,
  options: { compact?: boolean } = {}
) {
  try {
    const result = await call();
    return apiResult(result, options.compact);
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}
