/**
 * The check on `submit_file`'s `public_file_url`.
 *
 * This value is relayed to CSVBox, which then FETCHES it server-side. That
 * makes it the one argument in this server whose content causes a request from
 * a machine the caller does not control, so a value that cannot plausibly be a
 * public web resource is refused here rather than passed on.
 *
 * SYNTACTIC ONLY, AND DELIBERATELY SO. There is no DNS lookup here and no
 * private-address check, and adding one would be a mistake:
 *
 *  - The backend already has `App\Services\PublicUrlGuard` (added 2026-12-07,
 *    `csvbox@b2462fcc6`), which resolves the host and requires every A/AAAA
 *    record to be public, with redirects disabled so a guarded host cannot
 *    bounce to a private target. That is the authoritative check, because it
 *    runs in the process that performs the fetch.
 *  - A second resolver here would answer a DIFFERENT question: two lookups at
 *    two moments, with a TOCTOU window between them. A caller would then see
 *    two different refusal messages for the same URL depending on which layer
 *    happened to win, and the weaker of the two guards would become the
 *    de-facto contract.
 *
 * So this layer rejects what is decidable locally and stably — a scheme that
 * is not http(s), credentials in the URL, a missing host, a string that is not
 * a URL — and leaves reachability, privacy and trust to the layer that fetches.
 *
 * It also never normalizes the URL. A signed URL is one query-string edit away
 * from a 403, so an accepted value is forwarded byte-for-byte.
 */

/** The only two schemes a public web fetch can use. */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * An explicit authority: `http(s)://` followed by something that is not
 * another slash, a `?` or a `#`.
 *
 * This exists because the accepted URL is forwarded as the caller wrote it,
 * and two parsers then read the same bytes. `https:///f.csv` is read by
 * WHATWG/Node as host `f.csv` — extra slashes in a special scheme are
 * discarded — while PHP's `parse_url`, which is what the backend uses, reads
 * the host as empty. Accepting a string whose meaning depends on who parses it
 * would mean this layer approved one URL and the backend fetched another.
 */
const EXPLICIT_AUTHORITY = /^https?:\/\/[^/?#]/i;

/**
 * `null` when the URL is acceptable, otherwise the message to refuse with.
 *
 * Every message names the argument, so a caller that supplied several fields
 * knows which one to fix.
 */
export function publicFileUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Covers the empty string, a bare host, a relative path, and a
    // scheme-relative `//host/f.csv` — none of which name a fetchable
    // resource without a base URL that this server does not have.
    return (
      `public_file_url is not an absolute URL: ${JSON.stringify(url)}. ` +
      "Supply a complete http:// or https:// URL that CSVBox can fetch."
    );
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    // file:, data:, gopher:, ftp:, and anything else a fetcher might be
    // talked into treating as a local or non-HTTP resource.
    return (
      `public_file_url uses the ${parsed.protocol} scheme; only http and ` +
      "https are accepted, because CSVBox fetches this URL from its own " +
      "server."
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    // Credentials in a URL end up in logs, in import records, and in MCP
    // transcripts, and CSVBox has no use for them.
    return (
      "public_file_url carries credentials in the URL (user:password@host). " +
      "Remove them and use a signed URL or a public link instead."
    );
  }

  if (parsed.hostname === "" || !EXPLICIT_AUTHORITY.test(url)) {
    return (
      "public_file_url names no host, or has extra slashes before it. Supply " +
      "a complete http:// or https:// URL with the host immediately after the " +
      "scheme, so CSVBox fetches the same host this server validated."
    );
  }

  return null;
}
