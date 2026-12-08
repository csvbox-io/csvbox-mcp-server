import axios, { AxiosInstance, isAxiosError } from "axios";

import { VERSION } from "../version.js";
import { getHttpsAgent } from "./tls-agent.js";

/**
 * CSVBox REST API client.
 *
 * Base URL and auth header names are centralized here. The header spelling
 * (`x-csvbox-secret-api-key`) follows the captured reference payloads under
 * `docs/`; the task brief's `x-csvbox-api-secret` is the only documented
 * alternative. If CSVBox confirms otherwise, change the constant below.
 */
const DEFAULT_BASE_URL = "https://api.csvbox.io";
const API_KEY_HEADER = "x-csvbox-api-key";
const API_SECRET_HEADER = "x-csvbox-secret-api-key";

/**
 * Client identification. CSVBox records how each sheet was created; without
 * these headers MCP traffic is indistinguishable from any other REST caller.
 * Attached to the shared instance rather than per call site, so every current
 * and future API-backed tool is attributed without doing anything.
 *
 * Advisory only. Anyone holding the API key can send the same values, so this
 * is adequate for adoption analytics and support triage but must never gate
 * billing, quota, or entitlement decisions.
 */
const CLIENT_HEADER = "x-csvbox-client";
const CLIENT_VERSION_HEADER = "x-csvbox-client-version";
const CLIENT_ID = "mcp";

/**
 * Optional replay safety on the import-write endpoints. The caller supplies
 * the value; nothing issues it and there is nothing to look up.
 */
const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

/** Normalized result shapes returned to every API-backed tool. */
export type ApiSuccess = { ok: true; status: number; data: unknown };
export type ApiFailure = {
  ok: false;
  status: number | null;
  error: string;
  details?: unknown;
  /**
   * Diagnostics for a failure where no HTTP response was received — a TLS
   * trust failure, an unreachable host, a timeout, or unusable configuration.
   * All three are absent when CSVBox answered with a non-2xx status, because
   * then the transport worked and `status`/`details` already tell the story.
   *
   * `code` is the transport-level identifier verbatim (`ECONNREFUSED`,
   * `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, ...). `retryable` says whether
   * repeating the identical call could ever succeed without changing the
   * configuration. `hint` names the host that was targeted and the remedy.
   */
  code?: string;
  retryable?: boolean;
  hint?: string;
};
export type ApiResult = ApiSuccess | ApiFailure;

/** Read credentials lazily so local-only tools work without them. */
function getCredentials(): { key: string; secret: string } {
  const key = process.env.CSVBOX_API_KEY;
  const secret = process.env.CSVBOX_API_SECRET;
  if (!key) {
    throw new Error(
      "Missing CSVBOX_API_KEY environment variable. Set it in your environment or .env file."
    );
  }
  if (!secret) {
    throw new Error(
      "Missing CSVBOX_API_SECRET environment variable. Set it in your environment or .env file."
    );
  }
  return { key, secret };
}

/** The base URL a request would target, resolved the same way `buildClient` does. */
function effectiveBaseUrl(): string {
  return process.env.CSVBOX_API_BASE_URL || DEFAULT_BASE_URL;
}

/** Build an Axios instance with auth headers attached from current env. */
function buildClient(): AxiosInstance {
  const { key, secret } = getCredentials();
  // Throws when CSVBOX_CA_CERT_FILE is set but unusable, which `request()`
  // turns into a pre-flight failure alongside the missing-credential errors.
  const httpsAgent = getHttpsAgent();
  return axios.create({
    baseURL: effectiveBaseUrl(),
    timeout: 30_000,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      [API_KEY_HEADER]: key,
      [API_SECRET_HEADER]: secret,
      [CLIENT_HEADER]: CLIENT_ID,
      [CLIENT_VERSION_HEADER]: VERSION,
    },
    // Omitted entirely when no extra CA is configured, so the unconfigured
    // path keeps using Node's global agent exactly as it did before.
    ...(httpsAgent ? { httpsAgent } : {}),
  });
}

/**
 * How a transport failure behaves, by its code.
 *
 * `trust` — the certificate chain was rejected. `connection` — nothing usable
 * answered at the configured address. `transient` — the attempt was cut short
 * and the same call may work next time. Only `transient` is retryable; the
 * other two repeat identically until the configuration or the server changes.
 */
type TransportClass = "trust" | "connection" | "transient";

const TRANSPORT_CLASSES: Record<string, TransportClass> = {
  // The chain could not be tied to a trusted authority. OpenSSL picks among
  // these by how far it got: no issuer found at all, an issuer found by name
  // whose signature does not check out (two CAs sharing a subject name), or a
  // self-signed certificate somewhere in the chain. All are answered by naming
  // the real issuing CA.
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "trust",
  UNABLE_TO_GET_ISSUER_CERT: "trust",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "trust",
  CERT_SIGNATURE_FAILURE: "trust",
  CERT_UNTRUSTED: "trust",
  SELF_SIGNED_CERT_IN_CHAIN: "trust",
  DEPTH_ZERO_SELF_SIGNED_CERT: "trust",
  // Validity-period and hostname failures are also trust-class, but no client
  // setting fixes them, so they get their own wording in `hintFor`.
  CERT_HAS_EXPIRED: "trust",
  CERT_NOT_YET_VALID: "trust",
  ERR_TLS_CERT_ALTNAME_INVALID: "trust",
  ENOTFOUND: "connection",
  ECONNREFUSED: "connection",
  // Axios reports a timeout as ECONNABORTED by default, or ETIMEDOUT when
  // `transitional.clarifyTimeoutError` is on; both mean the same thing here.
  ETIMEDOUT: "transient",
  ECONNABORTED: "transient",
  ECONNRESET: "transient",
};

/**
 * One or two sentences naming the host that was targeted and the change that
 * would address this class of failure.
 *
 * Never interpolates the key or the secret, and never suggests disabling
 * certificate verification — `NODE_TLS_REJECT_UNAUTHORIZED=0` is process-wide
 * and would send these credentials to whatever answers the socket. Trusting the
 * issuing CA fixes the same problem with verification left on.
 */
function hintFor(code: string | undefined, baseUrl: string): string {
  switch (code) {
    case "CERT_HAS_EXPIRED":
    case "CERT_NOT_YET_VALID":
      return `No response from ${baseUrl} — its certificate is outside its validity period (expired, or not yet valid), so the connection was rejected before the request was sent. Either the certificate has to be reissued on the server or this machine's clock is wrong; a client setting cannot work around it.`;
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return `No response from ${baseUrl} — the server's certificate is not valid for that hostname, so the connection was rejected before the request was sent. Check CSVBOX_API_BASE_URL against the names the certificate actually covers.`;
    default:
      break;
  }

  switch (TRANSPORT_CLASSES[code ?? ""]) {
    case "trust":
      return `No response from ${baseUrl} — the request never reached the server, because Node could not verify its certificate chain against the certificate authorities it trusts. Node ignores the OS certificate store, so a CA trusted by the rest of the machine still has to be named explicitly: set CSVBOX_CA_CERT_FILE to the PEM file of the authority that issued this certificate (for a Laravel Herd/Valet backend that is the Valet CA under ~/.config/herd/config/valet/CA; for mkcert it is rootCA.pem under "mkcert -CAROOT").`;
    case "connection":
      return `No response from ${baseUrl} — nothing reachable answered at that address. The backend may not be running, or CSVBOX_API_BASE_URL may name the wrong host or port.`;
    case "transient":
      return `No response from ${baseUrl} — the connection was cut short rather than refused, so the same call may succeed if repeated.`;
    default:
      return `No response from ${baseUrl} — the request failed before any reply was received. Check that CSVBOX_API_BASE_URL is reachable from this machine.`;
  }
}

/** Diagnostics for a failure that produced no HTTP response. */
function transportDiagnostics(code: string | undefined): {
  code?: string;
  retryable: boolean;
  hint: string;
} {
  const baseUrl = effectiveBaseUrl();
  return {
    ...(code ? { code } : {}),
    // An unrecognized code is reported as not retryable on purpose. The failure
    // this whole path exists to stop is an agent retrying a deterministic error
    // forever; a wrong `false` costs one skipped retry, a wrong `true` costs an
    // unbounded loop. The raw `code` is passed through either way, so a caller
    // that knows better can decide for itself.
    retryable: TRANSPORT_CLASSES[code ?? ""] === "transient",
    hint: hintFor(code, baseUrl),
  };
}

/**
 * Replace this process's credentials with a marker, anywhere in a value.
 *
 * The failure this closes was found by a probe, not by reading the code: an
 * upstream error body is passed through verbatim as `details`, so a response
 * that echoes the request's own authentication headers — a debug endpoint, a
 * verbose validation error, a proxy's error page — puts the API key and secret
 * straight into the tool result, and from there into the model's context, the
 * host's logs and the session transcript.
 *
 * It is not hypothetical in one specific way: `CSVBOX_API_BASE_URL` is
 * operator-configurable, so "whatever answers that socket" decides what ends
 * up in `details`. Scrubbing on the way out costs nothing and does not depend
 * on trusting the other end.
 *
 * Only the values this process actually holds are scrubbed — nothing is
 * guessed from shape — so a payload that merely looks key-like is untouched.
 * Short values are skipped: a one- or two-character secret (only ever a
 * misconfiguration) would otherwise redact unrelated text everywhere it
 * appeared and make the result unreadable.
 */
const REDACTION = "[redacted by csvbox-mcp-server]";
const MIN_REDACTABLE_LENGTH = 8;

function secretsToScrub(): string[] {
  return [process.env.CSVBOX_API_KEY, process.env.CSVBOX_API_SECRET].filter(
    (value): value is string =>
      typeof value === "string" && value.length >= MIN_REDACTABLE_LENGTH
  );
}

/**
 * Walk a parsed JSON value, replacing credential occurrences in strings and in
 * object KEYS. Non-JSON values are returned as they are.
 *
 * Depth-bounded. The input is attacker-influenced (it is an upstream response
 * body), and an unbounded walk over a deeply nested payload is a stack
 * overflow in the error path — which is the one path that must not fail.
 */
function scrub(value: unknown, secrets: string[], depth = 0): unknown {
  if (secrets.length === 0 || depth > 12) return value;

  if (typeof value === "string") {
    let out = value;
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTION);
    }
    return out;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => scrub(entry, secrets, depth + 1));
  }

  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[scrub(key, secrets, depth + 1) as string] = scrub(
        entry,
        secrets,
        depth + 1
      );
    }
    return out;
  }

  return value;
}

/** Scrub every field of a failure envelope that can carry upstream text. */
function scrubFailure(failure: ApiFailure): ApiFailure {
  const secrets = secretsToScrub();
  if (secrets.length === 0) return failure;

  return {
    ...failure,
    error: scrub(failure.error, secrets) as string,
    ...(failure.details !== undefined
      ? { details: scrub(failure.details, secrets) }
      : {}),
    ...(failure.hint !== undefined
      ? { hint: scrub(failure.hint, secrets) as string }
      : {}),
  };
}

/** Wrap a request, normalizing both transport and credential errors. */
async function request(
  fn: (client: AxiosInstance) => Promise<{ status: number; data: unknown }>
): Promise<ApiResult> {
  let client: AxiosInstance;
  try {
    client = buildClient();
  } catch (err) {
    // A missing credential or an unusable CA certificate file — surfaced
    // before any network call, and never fixed by trying again.
    return {
      ok: false,
      status: null,
      error: err instanceof Error ? err.message : "Failed to build API client",
      retryable: false,
    };
  }

  try {
    const res = await fn(client);
    // Scrubbed on the success path too. A 2xx body that contains this
    // process's own API key or secret is an echo by definition — no legitimate
    // CSVBox payload carries them — so there is nothing to lose here and the
    // same disclosure channel is closed for a 200 as for a 400.
    return {
      ok: true,
      status: res.status,
      data: scrub(res.data, secretsToScrub()),
    };
  } catch (err) {
    if (isAxiosError(err)) {
      // A response means the transport worked and CSVBox answered: that path
      // keeps exactly the envelope it has always had, with no diagnostics
      // bolted on, since `status` and `details` already carry the explanation.
      if (err.response) {
        return scrubFailure({
          ok: false,
          status: err.response.status,
          error: err.message,
          details: err.response.data,
        });
      }

      // No response: classify it. Axios's http adapter preserves the
      // underlying Node error's `code` and also exposes the original as
      // `cause`; reading both covers the wrapping differences between axios
      // versions.
      const cause = err.cause as { code?: string } | undefined;
      return scrubFailure({
        ok: false,
        status: null,
        error: err.message,
        ...transportDiagnostics(err.code ?? cause?.code),
      });
    }
    return scrubFailure({
      ok: false,
      status: null,
      error: err instanceof Error ? err.message : "Unknown API error",
      retryable: false,
    });
  }
}

/** POST /1.1/sheet — create a new sheet. */
export function createSheet(sheet: unknown): Promise<ApiResult> {
  return request((client) => client.post("/1.1/sheet", sheet));
}

/** PUT /1.1/sheet/{key} — full replace of an existing sheet. */
export function updateSheet(
  sheetLicenseKey: string,
  sheet: unknown
): Promise<ApiResult> {
  return request((client) =>
    client.put(`/1.1/sheet/${encodeURIComponent(sheetLicenseKey)}`, sheet)
  );
}

/** PATCH /1.1/sheet/{key} — partial update, sending only the changes object. */
export function patchSheet(
  sheetLicenseKey: string,
  changes: unknown
): Promise<ApiResult> {
  return request((client) =>
    client.patch(`/1.1/sheet/${encodeURIComponent(sheetLicenseKey)}`, changes)
  );
}

/** Discriminated payload for the two `submit_file` submission methods. */
export type SubmitFilePayload =
  | { kind: "url"; import: Record<string, unknown> }
  | {
      kind: "upload";
      import: Record<string, unknown>;
      fileName: string;
      fileContent: Buffer;
    };

/**
 * POST /1.1/file — submit a file for import, either by public URL (JSON) or
 * direct upload (multipart/form-data). For uploads, `Content-Type` is set to
 * `undefined` so axios's native FormData handling supplies its own
 * multipart boundary instead of the client's default `application/json`.
 */
export function submitFile(payload: SubmitFilePayload): Promise<ApiResult> {
  if (payload.kind === "url") {
    return request((client) =>
      client.post("/1.1/file", { import: payload.import })
    );
  }

  return request((client) => {
    const form = new FormData();
    form.append("import", JSON.stringify(payload.import));
    form.append(
      "file",
      new Blob([payload.fileContent]),
      payload.fileName
    );
    return client.post("/1.1/file", form, {
      // Clears the client's default "application/json" header — otherwise it
      // overrides the multipart boundary axios's FormData handling would set.
      // Axios merges per-request headers over instance defaults key by key, so
      // only Content-Type is dropped; auth and client identification survive.
      headers: { "Content-Type": undefined },
    });
  });
}

/** GET /1.1/import — list imports (paginated). */
export function listImports(params?: Record<string, unknown>): Promise<ApiResult> {
  return request((client) => client.get("/1.1/import", { params }));
}

/** GET /1.1/import/{slug} — fetch a single import. */
export function getImport(slug: string): Promise<ApiResult> {
  return request((client) => client.get(`/1.1/import/${encodeURIComponent(slug)}`));
}

/** GET /1.1/import/{slug}/chunks — list a split import's chunks (paginated). */
export function listImportChunks(
  slug: string,
  params?: Record<string, unknown>
): Promise<ApiResult> {
  return request((client) =>
    client.get(`/1.1/import/${encodeURIComponent(slug)}/chunks`, { params })
  );
}

/** GET /1.1/import/{slug}/errors — list an import's row-level errors (paginated). */
export function listImportErrors(
  slug: string,
  params?: Record<string, unknown>
): Promise<ApiResult> {
  return request((client) =>
    client.get(`/1.1/import/${encodeURIComponent(slug)}/errors`, { params })
  );
}

/**
 * Body shared by the two import-write endpoints.
 *
 * Both gate the action behind `confirm`: without it they answer 422 and change
 * nothing, so it is not optional here. `dry_run` returns the import as it
 * would look afterwards, with `dry_run: true` on the payload, and mutates
 * nothing.
 */
export type ImportActionBody = { confirm: boolean; dry_run?: boolean };

/**
 * Per-request config carrying the caller's idempotency key, or nothing when
 * none was supplied — an absent header means the request gets no replay
 * guarantee, which is the default for every other call in this client.
 *
 * Returned as a per-request config rather than folded into the instance
 * headers because axios merges per-request headers over the defaults key by
 * key, so this adds one header without disturbing auth or identification.
 */
function idempotencyConfig(key?: string) {
  return key ? { headers: { [IDEMPOTENCY_KEY_HEADER]: key } } : undefined;
}

/**
 * POST /1.1/import/{slug}/retry — re-run a failed or partial import.
 *
 * Both this and `cancelImport` address the import by its slug, the same
 * identifier the GET endpoints take; the API reference spells the path
 * parameter `importer_license_key`, which is that slug under another name.
 */
export function retryImport(
  slug: string,
  body: ImportActionBody,
  idempotencyKey?: string
): Promise<ApiResult> {
  return request((client) =>
    client.post(
      `/1.1/import/${encodeURIComponent(slug)}/retry`,
      body,
      idempotencyConfig(idempotencyKey)
    )
  );
}

/** POST /1.1/import/{slug}/cancel — mark a non-terminal import cancelled. */
export function cancelImport(
  slug: string,
  body: ImportActionBody,
  idempotencyKey?: string
): Promise<ApiResult> {
  return request((client) =>
    client.post(
      `/1.1/import/${encodeURIComponent(slug)}/cancel`,
      body,
      idempotencyConfig(idempotencyKey)
    )
  );
}

/** GET /1.1/account/usage — fetch account usage. */
export function getAccountUsage(): Promise<ApiResult> {
  return request((client) => client.get("/1.1/account/usage"));
}
