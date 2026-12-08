/**
 * The bound on a caller-supplied idempotency key.
 *
 * This value becomes an outbound HTTP header, and two different things go
 * wrong unguarded — verified against Node 22, not assumed:
 *
 *  - CR, LF, NUL and DEL are rejected by Node's header writer with
 *    `ERR_INVALID_CHAR: Invalid character in header content`. That is not an
 *    Axios error, so `request()` in `services/csvbox-api.ts` catches it in its
 *    generic branch and answers with no `code`, no `hint` and
 *    `retryable: false` — the caller learns "something failed" about an input
 *    that was decidably wrong before anything was sent.
 *  - A non-ASCII character is ACCEPTED by Node and written to the wire
 *    latin1-encoded. Nothing fails, and the key the backend stores is not the
 *    key the caller sent, so the replay guarantee the argument exists to
 *    provide quietly stops holding.
 *
 * Both are refused here instead, with the constraint named, and no request
 * issued. The second case is why this is a charset check and not merely a
 * control-character check.
 *
 * The length is MIRRORED from the backend on purpose:
 * `csvbox/app/Http/Middleware/EnforceIdempotencyKey.php:57` declares
 * `MAX_IDENTIFIER_LENGTH = 191`, and a key over that is rejected there. Being
 * stricter than the server is the safe direction for a coupling like this: if
 * the backend ever relaxes the bound, this one is merely conservative for a
 * release, whereas being laxer would send a request that cannot succeed.
 */

/** Printable ASCII, space excluded. Matches what an HTTP header can carry. */
const KEY_PATTERN = /^[\x21-\x7E]+$/;

/** See the header comment: this number comes from the backend middleware. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 191;

/** Prose for the schema's `.describe()`, so the bound is advertised too. */
export const IDEMPOTENCY_KEY_CONSTRAINT =
  `Printable ASCII without spaces, at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`;

/**
 * `null` when the key is acceptable, otherwise the message to refuse with.
 *
 * Returns the reason rather than throwing so the two call sites can shape it
 * into the same `ApiFailure`-like envelope every other caller-side refusal
 * uses.
 */
export function idempotencyKeyProblem(key: string): string | null {
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return (
      `idempotency_key is ${key.length} characters; the maximum is ` +
      `${MAX_IDEMPOTENCY_KEY_LENGTH}. ${IDEMPOTENCY_KEY_CONSTRAINT}`
    );
  }

  if (!KEY_PATTERN.test(key)) {
    return (
      "idempotency_key contains a character that cannot be sent in an HTTP " +
      `header. ${IDEMPOTENCY_KEY_CONSTRAINT}`
    );
  }

  return null;
}
