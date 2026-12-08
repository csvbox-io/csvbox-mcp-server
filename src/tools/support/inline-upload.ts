/**
 * Bounds on the inline (base64) upload path of `submit_file`.
 *
 * Base64 here is the MCP transport's encoding for binary content, not a
 * payload format to forward — the server decodes it and sends CSVBox true
 * multipart bytes. Two properties of that decode need guarding:
 *
 *  - `Buffer.from(value, "base64")` CANNOT fail. It silently discards every
 *    character outside the alphabet and returns whatever the remainder
 *    decodes to. So a single typo in a 5 MB payload is not an error, it is a
 *    successfully-submitted corrupt file, discovered later as a parse failure
 *    against an import row that should never have existed. "Valid base64" has
 *    to be decided before the call or it is not decided at all.
 *  - The decoded size is unbounded. A large payload is buffered whole, on top
 *    of the ~1.34x larger JSON string the transport already holds.
 *
 * The order in `readInlineUpload` is load-bearing: charset first, then size
 * computed ARITHMETICALLY from the encoded length, and only then may the
 * caller decode. Checking the size after decoding would mean allocating the
 * payload in order to reject it, which is the thing being prevented.
 */

/**
 * 10 MiB decoded.
 *
 * Fixed, with no environment override, on purpose. The whole payload arrives
 * as one JSON string over stdio regardless of what any setting said, so a
 * knob here would not change the memory profile — it would only move the point
 * at which a caller should have used `public_file_url` instead. The refusal
 * message names that path, which is the actionable part.
 */
export const MAX_INLINE_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * The standard base64 alphabet, as a plain character class.
 *
 * A single char class with one `*`, NOT the obvious
 * `/^(?:[A-Za-z0-9+/]{4})*(?:..==|...=)?$/` grouping. That grouped form throws
 * `RangeError: Maximum call stack size exceeded` on a multi-megabyte string in
 * V8 — measured, at ~14 M characters, which is exactly the size this module
 * exists to handle. A validator that crashes on large input is not a bound, so
 * the group structure is checked arithmetically below instead.
 *
 * Deliberately not the URL-safe alphabet (`-`/`_`). This argument carries file
 * content produced by a `base64` tool or an SDK, all of which emit the
 * standard alphabet; accepting both would mean guessing which one a mixed
 * string meant.
 */
const BASE64_BODY = /^[A-Za-z0-9+/]*$/;

/** Canonical base64: length a multiple of four, padding only at the very end. */
function isCanonicalBase64(compact: string): boolean {
  if (compact.length % 4 !== 0) return false;

  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const body = padding === 0 ? compact : compact.slice(0, -padding);

  // Any `=` left in the body means padding appeared somewhere it cannot, which
  // covers "aGV=sbG8=", "aGVsbG8====" and "====" alike.
  return BASE64_BODY.test(body);
}

/** Base64 is commonly line-wrapped; the newlines are not content. */
function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, "");
}

/** Decoded byte length of a canonical base64 string, without decoding it. */
function decodedSize(compact: string): number {
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return (compact.length / 4) * 3 - padding;
}

export interface InlineUpload {
  /** The decoded bytes, safe to send. */
  content: Buffer;
}

/**
 * Validate, size, then decode — in that order.
 *
 * Returns either the decoded bytes or the message to refuse with, so the
 * caller shapes one envelope for both and never has to decide what counts as
 * a failure.
 */
export function readInlineUpload(
  value: string
): { ok: true; upload: InlineUpload } | { ok: false; error: string } {
  const compact = stripWhitespace(value);

  if (compact.length === 0) {
    return {
      ok: false,
      error:
        "file_base64 is empty, so there is no content to import. Supply the " +
        "file's bytes base64-encoded, or use public_file_url instead.",
    };
  }

  if (!isCanonicalBase64(compact)) {
    return {
      ok: false,
      error:
        "file_base64 is not valid base64. Expected the standard alphabet " +
        "(A-Z, a-z, 0-9, + and /) in groups of four, with padding only at the " +
        "end. Decoding it anyway would silently drop the characters that do " +
        "not belong and submit a corrupt file.",
    };
  }

  const size = decodedSize(compact);
  if (size > MAX_INLINE_UPLOAD_BYTES) {
    return {
      ok: false,
      error:
        `file_base64 decodes to ${size} bytes, over the inline upload limit ` +
        `of ${MAX_INLINE_UPLOAD_BYTES} bytes (10 MiB). Submit the file with ` +
        "public_file_url instead, which streams it server-side and has no " +
        "such limit.",
    };
  }

  // Only now is it safe to allocate.
  return { ok: true, upload: { content: Buffer.from(compact, "base64") } };
}
