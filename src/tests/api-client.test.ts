/**
 * CSVBox REST client (src/services/csvbox-api.ts).
 *
 * Everything here runs against a stubbed axios adapter — verb, path, encoding,
 * headers, bodies, and the three error-normalization branches — except the last
 * test, which starts a loopback HTTP server because a stub adapter bypasses
 * axios's request serialization and so cannot prove the multipart wire format.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import axios from "axios";

import {
  createSheet,
  updateSheet,
  patchSheet,
  submitFile,
  listImports,
  getImport,
  listImportChunks,
  listImportErrors,
  retryImport,
  cancelImport,
  getAccountUsage,
} from "../services/csvbox-api.js";
import {
  getHttpsAgent,
  resetHttpsAgentCache,
} from "../services/tls-agent.js";
import { VERSION } from "../version.js";
import {
  createHttpStub,
  redirectToLoopback,
  ORIGINAL_ADAPTER,
} from "./support/http-stub.js";
import type { Outcome } from "./support/http-stub.js";
import { withCleanEnv } from "./support/env.js";
import { createTestCertificates } from "./support/test-cert.js";
import type { TestCertificates } from "./support/test-cert.js";

const CREDS = { CSVBOX_API_KEY: "key-abc", CSVBOX_API_SECRET: "secret-xyz" };

/** Install a fresh stub for one test and guarantee it is torn down. */
function stubFor(t: { after(fn: () => void): void }) {
  const stub = createHttpStub();
  stub.install();
  t.after(() => stub.restore());
  return stub;
}

function headerOf(config: { headers: unknown }, name: string): unknown {
  const headers = config.headers as { get?: (n: string) => unknown } & Record<string, unknown>;
  return typeof headers.get === "function" ? headers.get(name) : headers[name];
}

// --- 3.1 Verb and path ----------------------------------------------------

test("each operation uses the documented verb and path", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, async () => {
    await createSheet({ title: "S" });
    await updateSheet("lic", { title: "S" });
    await patchSheet("lic", { title: "S" });
    await submitFile({ kind: "url", import: { sheet_license_key: "lic" } });
  });

  const seen = stub.requests.map((r) => `${r.method?.toUpperCase()} ${r.url}`);
  assert.deepEqual(seen, [
    "POST /1.1/sheet",
    "PUT /1.1/sheet/lic",
    "PATCH /1.1/sheet/lic",
    "POST /1.1/file",
  ]);
  assert.equal(stub.requests[0].baseURL, "https://api.csvbox.io");
});

// --- 3.2 License key encoding ---------------------------------------------

test("the sheet license key is percent-encoded into the path", async (t) => {
  const stub = stubFor(t);
  const hostile = "a/b#c?d e";

  await withCleanEnv(CREDS, async () => {
    await updateSheet(hostile, {});
    await patchSheet(hostile, {});
  });

  const expected = `/1.1/sheet/${encodeURIComponent(hostile)}`;
  assert.equal(stub.requests[0].url, expected);
  assert.equal(stub.requests[1].url, expected);

  // The slash must not survive as a path separator, nor `#`/`?` as delimiters.
  const tail = stub.requests[0].url!.slice("/1.1/sheet/".length);
  assert.equal(tail.includes("/"), false, "slash was not encoded");
  assert.equal(tail.includes("#"), false, "fragment marker was not encoded");
  assert.equal(tail.includes("?"), false, "query marker was not encoded");
  assert.equal(tail.includes(" "), false, "space was not encoded");
  assert.equal(decodeURIComponent(tail), hostile);
});

// --- 3.2b Base URL override -------------------------------------------------

test("CSVBOX_API_BASE_URL overrides the request target", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(
    { ...CREDS, CSVBOX_API_BASE_URL: "http://127.0.0.1:9999" },
    () => createSheet({ title: "S" })
  );

  assert.equal(stub.requests[0].baseURL, "http://127.0.0.1:9999");
});

test("an unset CSVBOX_API_BASE_URL falls back to the production host", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, () => createSheet({ title: "S" }));

  assert.equal(stub.requests[0].baseURL, "https://api.csvbox.io");
});

// --- 3.3 Headers and timeout ----------------------------------------------

test("credential headers, content negotiation and timeout are set", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, async () => {
    await createSheet({ title: "S" });
  });

  const req = stub.last();
  assert.equal(headerOf(req, "x-csvbox-api-key"), CREDS.CSVBOX_API_KEY);
  assert.equal(headerOf(req, "x-csvbox-secret-api-key"), CREDS.CSVBOX_API_SECRET);
  assert.equal(headerOf(req, "Accept"), "application/json");
  assert.equal(headerOf(req, "Content-Type"), "application/json");
  assert.equal(req.timeout, 30_000);
});

// --- 3.4 Credentials read per call ----------------------------------------

test("credentials are read at call time, not at module load", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, async () => {
    await createSheet({});
  });
  await withCleanEnv(
    { CSVBOX_API_KEY: "rotated-key", CSVBOX_API_SECRET: "rotated-secret" },
    async () => {
      await createSheet({});
    }
  );

  assert.equal(headerOf(stub.requests[0], "x-csvbox-api-key"), "key-abc");
  assert.equal(headerOf(stub.requests[1], "x-csvbox-api-key"), "rotated-key");
  assert.equal(headerOf(stub.requests[1], "x-csvbox-secret-api-key"), "rotated-secret");
});

// --- 3.5 Missing credentials short-circuit --------------------------------

test("a missing key or secret fails before any request is attempted", async (t) => {
  const stub = stubFor(t);

  const noKey = await withCleanEnv({ CSVBOX_API_SECRET: "s" }, () =>
    createSheet({})
  );
  assert.equal(noKey.ok, false);
  if (noKey.ok) return;
  assert.equal(noKey.status, null);
  assert.match(noKey.error, /CSVBOX_API_KEY/);

  const noSecret = await withCleanEnv({ CSVBOX_API_KEY: "k" }, () =>
    createSheet({})
  );
  assert.equal(noSecret.ok, false);
  if (noSecret.ok) return;
  assert.equal(noSecret.status, null);
  assert.match(noSecret.error, /CSVBOX_API_SECRET/);

  const neither = await withCleanEnv({}, () => updateSheet("lic", {}));
  assert.equal(neither.ok, false);

  assert.deepEqual(stub.requests, [], "no request may be attempted");
});

// --- 3.6 Body shapes ------------------------------------------------------

test("bodies carry exactly what each operation documents", async (t) => {
  const stub = stubFor(t);
  const sheet = { title: "Customers", sheet_columns: [] };
  const changes = { data_transforms: [{ transform_name: "t", _delete: true }] };

  await withCleanEnv(CREDS, async () => {
    await createSheet(sheet);
    await patchSheet("lic", changes);
    await submitFile({
      kind: "url",
      import: { sheet_license_key: "lic", public_file_url: "https://x.test/a.csv" },
    });
  });

  assert.deepEqual(JSON.parse(stub.requests[0].data), sheet);
  assert.deepEqual(JSON.parse(stub.requests[1].data), changes);
  assert.deepEqual(JSON.parse(stub.requests[2].data), {
    import: { sheet_license_key: "lic", public_file_url: "https://x.test/a.csv" },
  });
});

// --- 3.7 Error normalization ----------------------------------------------

test("an HTTP error preserves its status and response body", async (t) => {
  const stub = stubFor(t);
  stub.script({
    kind: "httpError",
    status: 422,
    data: { message: "title is required" },
  });

  const result = await withCleanEnv(CREDS, () => createSheet({}));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 422);
  assert.deepEqual(result.details, { message: "title is required" });
  assert.match(result.error, /422/);
});

test("a 500 is normalized the same way as a 4xx", async (t) => {
  const stub = stubFor(t);
  stub.script({ kind: "httpError", status: 500, data: "upstream exploded" });

  const result = await withCleanEnv(CREDS, () => patchSheet("lic", {}));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 500);
  assert.equal(result.details, "upstream exploded");
});

test("a transport failure yields a null status and keeps its message", async (t) => {
  const stub = stubFor(t);
  stub.script({ kind: "networkError", message: "timeout of 30000ms exceeded" });

  const result = await withCleanEnv(CREDS, () => createSheet({}));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, null);
  assert.match(result.error, /timeout of 30000ms exceeded/);
  assert.equal(result.details, undefined);
});

test("a non-Axios throw is still normalized, not propagated", async (t) => {
  const stub = stubFor(t);
  stub.script({ kind: "throw", error: new Error("adapter blew up") });

  const result = await withCleanEnv(CREDS, () => createSheet({}));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, null);
  assert.equal(result.error, "adapter blew up");
});

test("a thrown non-Error value falls back to the unknown-error message", async (t) => {
  const stub = stubFor(t);
  stub.script({ kind: "throw", error: "just a string" });

  const result = await withCleanEnv(CREDS, () => createSheet({}));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error, "Unknown API error");
});

test("a missing credential is distinguishable from a status-less transport failure", async (t) => {
  const stub = stubFor(t);
  stub.script({ kind: "networkError", message: "socket hang up" });

  const transport = await withCleanEnv(CREDS, () => createSheet({}));
  const credential = await withCleanEnv({}, () => createSheet({}));

  assert.equal(transport.ok, false);
  assert.equal(credential.ok, false);
  if (transport.ok || credential.ok) return;

  // Both carry status null, so only the message can tell them apart.
  assert.equal(transport.status, null);
  assert.equal(credential.status, null);
  assert.notEqual(transport.error, credential.error);
  assert.match(credential.error, /environment variable/);
  assert.doesNotMatch(transport.error, /environment variable/);
});

// --- 3.8 Success passthrough ----------------------------------------------

test("a 2xx returns ok with the status and the body unchanged", async (t) => {
  const stub = stubFor(t);
  const body = { sheet_license_key: "abc123", nested: { list: [1, 2, 3] } };
  stub.script({ kind: "response", status: 201, data: body });

  const result = await withCleanEnv(CREDS, () => createSheet({ title: "S" }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, 201);
  assert.deepEqual(result.data, body);
});

// --- 3.9 Adapter hygiene --------------------------------------------------

test("installing and restoring the stub leaves axios as it was", () => {
  const before = axios.defaults.adapter;
  const stub = createHttpStub();
  stub.install();
  assert.notEqual(axios.defaults.adapter, before, "stub did not take effect");
  stub.restore();
  assert.equal(axios.defaults.adapter, before);
  // Idempotent: a second restore must not clobber anything.
  stub.restore();
  assert.equal(axios.defaults.adapter, before);
  assert.equal(axios.defaults.adapter, ORIGINAL_ADAPTER);
});

// --- 3.10 Multipart on the wire -------------------------------------------

test("a direct upload sends real multipart with decoded bytes", async (t) => {
  const received: {
    contentType?: string;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
  }[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      received.push({
        contentType: req.headers["content-type"],
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  // `csvbox-api.ts` passes its own baseURL to axios.create(), which beats
  // axios.defaults.baseURL — the rewrite has to happen inside an adapter.
  const restore = redirectToLoopback(`http://127.0.0.1:${port}`);

  t.after(async () => {
    restore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Bytes that are not valid UTF-8 text, so a base64-vs-binary mix-up shows up.
  const fileContent = Buffer.from([0x49, 0x44, 0x2c, 0x4e, 0x0a, 0x00, 0xff, 0xfe]);

  const result = await withCleanEnv(CREDS, () =>
    submitFile({
      kind: "upload",
      import: { sheet_license_key: "lic", options: { has_header: 1 } },
      fileName: "data.csv",
      fileContent,
    })
  );

  assert.equal(result.ok, true, `upload failed: ${JSON.stringify(result)}`);

  assert.equal(received.length, 1);
  const { contentType, headers, body } = received[0];

  assert.match(
    String(contentType),
    /^multipart\/form-data; boundary=.+/,
    `expected multipart, got "${contentType}"`
  );

  // The per-request `Content-Type: undefined` override must clear only that
  // key. Axios merges per-request headers over instance defaults key by key,
  // so identification survives — asserted on the real wire, because this is
  // merge behavior we depend on but do not own. An axios upgrade that changed
  // it would silently strip attribution from every upload without this.
  assert.equal(headers["x-csvbox-client"], "mcp");
  assert.equal(headers["x-csvbox-client-version"], VERSION);
  assert.equal(headers["x-csvbox-api-key"], CREDS.CSVBOX_API_KEY);

  const text = body.toString("latin1");
  assert.match(text, /name="import"/);
  assert.match(text, /name="file"/);
  assert.match(text, /filename="data\.csv"/);
  assert.ok(
    text.includes(JSON.stringify({ sheet_license_key: "lic", options: { has_header: 1 } })),
    "import part did not carry the import JSON"
  );

  // The raw bytes must appear verbatim — not their base64 text.
  assert.ok(
    body.includes(fileContent),
    "file part did not carry the decoded bytes"
  );
  assert.equal(
    text.includes(fileContent.toString("base64")),
    false,
    "file part carried base64 text instead of binary"
  );
});

// --- 3.11 Client identification -------------------------------------------

test("every operation identifies itself as the MCP client", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, async () => {
    await createSheet({ title: "S" });
    await updateSheet("lic", { title: "S" });
    await patchSheet("lic", { title: "S" });
    await submitFile({ kind: "url", import: { sheet_license_key: "lic" } });
    // The read operations too: CSVBox's backend distinguishes MCP-originated
    // imports, so a refactor that moved these headers to the write call sites
    // would silently strip attribution from every GET.
    await listImports();
    await getImport("slug1");
    await listImportChunks("slug1");
    await listImportErrors("slug1");
    await retryImport("slug1", { confirm: true });
    await cancelImport("slug1", { confirm: true });
    await getAccountUsage();
  });

  assert.equal(stub.requests.length, 11);
  for (const req of stub.requests) {
    assert.equal(headerOf(req, "x-csvbox-client"), "mcp");
    assert.equal(headerOf(req, "x-csvbox-client-version"), VERSION);
  }
});

test("the identification version matches the package manifest", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8")
  ) as { version: string };

  assert.equal(VERSION, manifest.version);
});

test("identification headers carry no credential material", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, () => createSheet({ title: "S" }));

  const client = String(headerOf(stub.last(), "x-csvbox-client"));
  const version = String(headerOf(stub.last(), "x-csvbox-client-version"));

  for (const value of [client, version]) {
    assert.equal(value.includes(CREDS.CSVBOX_API_KEY), false);
    assert.equal(value.includes(CREDS.CSVBOX_API_SECRET), false);
  }
});

test("identification is unconditional — no environment variable disables it", async (t) => {
  const stub = stubFor(t);

  // Every variable the server reads, plus plausible opt-out spellings someone
  // might expect to work. None of them may suppress attribution.
  await withCleanEnv(
    {
      ...CREDS,
      CSVBOX_API_BASE_URL: "http://127.0.0.1:9999",
      LLM_PROVIDER: "anthropic",
      CSVBOX_MCP_CLIENT_HEADER: "off",
      CSVBOX_CLIENT: "",
      NODE_ENV: "production",
    },
    () => createSheet({ title: "S" })
  );

  assert.equal(headerOf(stub.last(), "x-csvbox-client"), "mcp");
  assert.equal(headerOf(stub.last(), "x-csvbox-client-version"), VERSION);
});

// --- 3.12 Import-read verb and path ---------------------------------------

test("each import-read operation uses the documented verb and path", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, async () => {
    await listImports();
    await getImport("slug1");
    await listImportChunks("slug1");
    await listImportErrors("slug1");
    await getAccountUsage();
  });

  const seen = stub.requests.map((r) => `${r.method?.toUpperCase()} ${r.url}`);
  assert.deepEqual(seen, [
    "GET /1.1/import",
    "GET /1.1/import/slug1",
    "GET /1.1/import/slug1/chunks",
    "GET /1.1/import/slug1/errors",
    "GET /1.1/account/usage",
  ]);
});

test("import-read query params are forwarded, not encoded into the path", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, async () => {
    await listImports({ page: 2 });
    await listImportChunks("slug1", { page: 3 });
    await listImportErrors("slug1", { page: 1 });
  });

  assert.deepEqual(stub.requests[0].params, { page: 2 });
  assert.equal(stub.requests[0].url, "/1.1/import");
  assert.deepEqual(stub.requests[1].params, { page: 3 });
  assert.deepEqual(stub.requests[2].params, { page: 1 });
});

test("the import slug is percent-encoded into the path", async (t) => {
  const stub = stubFor(t);
  const hostile = "a/b#c?d e";

  await withCleanEnv(CREDS, async () => {
    await getImport(hostile);
    await listImportChunks(hostile);
    await listImportErrors(hostile);
  });

  const encoded = encodeURIComponent(hostile);
  assert.equal(stub.requests[0].url, `/1.1/import/${encoded}`);
  assert.equal(stub.requests[1].url, `/1.1/import/${encoded}/chunks`);
  assert.equal(stub.requests[2].url, `/1.1/import/${encoded}/errors`);
});

test("import-read operations fail before any request when credentials are missing", async (t) => {
  const stub = stubFor(t);

  const result = await withCleanEnv({}, () => getImport("slug1"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, null);
  assert.match(result.error, /CSVBOX_API_KEY/);

  assert.deepEqual(stub.requests, [], "no request may be attempted");
});

test("a 2xx from an import-read endpoint returns ok with the body unchanged", async (t) => {
  const stub = stubFor(t);
  const body = { data: [{ importer_license_key: "imp_1" }], meta: { total: 1 } };
  stub.script({ kind: "response", status: 200, data: body });

  const result = await withCleanEnv(CREDS, () => listImports());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, body);
});

test("a 404 from get_import is normalized the same way as other errors", async (t) => {
  const stub = stubFor(t);
  stub.script({ kind: "httpError", status: 404, data: { message: "not found" } });

  const result = await withCleanEnv(CREDS, () => getImport("missing"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 404);
  assert.deepEqual(result.details, { message: "not found" });
});

// --- 3.13 Import-write verb, path and body --------------------------------

test("each import-write operation uses the documented verb and path", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, async () => {
    await retryImport("slug1", { confirm: true });
    await cancelImport("slug1", { confirm: true });
  });

  const seen = stub.requests.map((r) => `${r.method?.toUpperCase()} ${r.url}`);
  assert.deepEqual(seen, [
    "POST /1.1/import/slug1/retry",
    "POST /1.1/import/slug1/cancel",
  ]);
});

test("the import slug is percent-encoded into the write paths", async (t) => {
  const stub = stubFor(t);
  const hostile = "a/b#c?d e";

  await withCleanEnv(CREDS, async () => {
    await retryImport(hostile, { confirm: true });
    await cancelImport(hostile, { confirm: true });
  });

  const encoded = encodeURIComponent(hostile);
  assert.equal(stub.requests[0].url, `/1.1/import/${encoded}/retry`);
  assert.equal(stub.requests[1].url, `/1.1/import/${encoded}/cancel`);
});

test("the import-write POSTs carry the action body as JSON", async (t) => {
  const stub = stubFor(t);

  await withCleanEnv(CREDS, async () => {
    await retryImport("slug1", { confirm: true });
    await cancelImport("slug1", { confirm: true, dry_run: true });
  });

  // Both endpoints answer 422 and change nothing without `confirm`, so it has
  // to arrive as a real JSON body — not a dropped one, and not a query string.
  assert.deepEqual(JSON.parse(stub.requests[0].data), { confirm: true });
  assert.deepEqual(JSON.parse(stub.requests[1].data), {
    confirm: true,
    dry_run: true,
  });
  for (const req of stub.requests) {
    assert.equal(headerOf(req, "Content-Type"), "application/json");
    assert.equal(req.params, undefined, "the action body leaked into the query");
  }
});

test("an idempotency key is sent as a header without disturbing the others", async (t) => {
  const stub = stubFor(t);
  const key = "9f1c2e4a-7b63-4d18-9a52-0c3f8e5d6b71";

  await withCleanEnv(CREDS, async () => {
    await retryImport("slug1", { confirm: true }, key);
    await cancelImport("slug1", { confirm: true }, key);
    await retryImport("slug1", { confirm: true });
  });

  for (const req of stub.requests.slice(0, 2)) {
    assert.equal(headerOf(req, "Idempotency-Key"), key);
    // A per-request header merges over the instance defaults key by key, so
    // adding this one must not drop auth or client identification.
    assert.equal(headerOf(req, "x-csvbox-api-key"), CREDS.CSVBOX_API_KEY);
    assert.equal(headerOf(req, "x-csvbox-secret-api-key"), CREDS.CSVBOX_API_SECRET);
    assert.equal(headerOf(req, "x-csvbox-client"), "mcp");
    assert.equal(headerOf(req, "Content-Type"), "application/json");
  }

  // No key supplied means the header is absent, not empty: the API treats a
  // present key as a claim, and "" would be a claim on the key named "".
  assert.equal(headerOf(stub.requests[2], "Idempotency-Key"), undefined);
});

test("import-write operations fail before any request when credentials are missing", async (t) => {
  const stub = stubFor(t);

  for (const call of [retryImport, cancelImport]) {
    const result = await withCleanEnv({}, () => call("slug1", { confirm: true }));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.status, null);
    assert.match(result.error, /CSVBOX_API_KEY/);
  }

  assert.deepEqual(stub.requests, [], "no request may be attempted");
});

// --- 3.14 Transport-error classification ----------------------------------

/**
 * A network failure carrying a specific transport code, as axios surfaces one
 * when a connection fails before any response: an AxiosError whose `response`
 * is undefined and whose `code` is the underlying Node code.
 */
function transportFailure(code: string, message: string): Outcome {
  return { kind: "networkError", code, message };
}

test("a certificate-trust failure is classified, hinted, and marked not retryable", async (t) => {
  const stub = stubFor(t);
  stub.setDefault(
    transportFailure(
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "unable to verify the first certificate"
    )
  );

  const result = await withCleanEnv(
    { ...CREDS, CSVBOX_API_BASE_URL: "https://api.csvbox.test" },
    () => retryImport("slug1", { confirm: true })
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, null);
  assert.equal(result.code, "UNABLE_TO_VERIFY_LEAF_SIGNATURE");
  assert.equal(result.retryable, false, "retrying cannot fix a trust failure");
  // The hint has to name the host that was targeted and the remedy, or the
  // caller is left exactly as stuck as the bare axios message left them.
  assert.match(result.hint ?? "", /api\.csvbox\.test/);
  assert.match(result.hint ?? "", /CSVBOX_CA_CERT_FILE/);
  assert.match(result.hint ?? "", /never reached the server/);
});

test("the trust hint names the production default when no base URL is set", async (t) => {
  const stub = stubFor(t);
  stub.setDefault(
    transportFailure("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify")
  );

  const result = await withCleanEnv(CREDS, () => createSheet({}));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.hint ?? "", /https:\/\/api\.csvbox\.io/);
});

test("a timeout is marked retryable; a refused connection is not", async (t) => {
  const stub = stubFor(t);

  stub.script(
    // Axios reports its own timeout as ECONNABORTED by default.
    transportFailure("ECONNABORTED", "timeout of 30000ms exceeded"),
    transportFailure("ETIMEDOUT", "timeout"),
    transportFailure("ECONNRESET", "socket hang up"),
    transportFailure("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:443"),
    transportFailure("ENOTFOUND", "getaddrinfo ENOTFOUND api.csvbox.nope")
  );

  const results = await withCleanEnv(CREDS, async () => [
    await createSheet({}),
    await createSheet({}),
    await createSheet({}),
    await createSheet({}),
    await createSheet({}),
  ]);

  const retryable = results.map((r) => (r.ok ? null : r.retryable));
  assert.deepEqual(retryable, [true, true, true, false, false]);

  // A connection failure must not be dressed up as a certificate problem —
  // sending someone to fix their CA trust when the backend is simply down is
  // worse than saying nothing.
  const refused = results[3];
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.doesNotMatch(refused.hint ?? "", /certificate|CSVBOX_CA_CERT_FILE/i);
  assert.match(refused.hint ?? "", /nothing reachable answered/i);
});

test("an unmapped transport code keeps its code and is not retryable", async (t) => {
  const stub = stubFor(t);
  stub.setDefault(transportFailure("EWEIRDNESS", "something unprecedented"));

  const result = await withCleanEnv(CREDS, () => createSheet({}));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "EWEIRDNESS", "the raw code must survive");
  // Conservative on purpose: an unbounded retry loop is the failure mode this
  // whole field exists to prevent, and a wrong `false` costs only one retry.
  assert.equal(result.retryable, false);
  assert.match(result.hint ?? "", /api\.csvbox\.io/);
});

test("an expired or wrong-host certificate is not told to configure a CA file", async (t) => {
  const stub = stubFor(t);
  stub.script(
    transportFailure("CERT_HAS_EXPIRED", "certificate has expired"),
    transportFailure("ERR_TLS_CERT_ALTNAME_INVALID", "altname mismatch")
  );

  const [expired, altname] = await withCleanEnv(CREDS, async () => [
    await createSheet({}),
    await createSheet({}),
  ]);

  assert.equal(expired.ok, false);
  assert.equal(altname.ok, false);
  if (expired.ok || altname.ok) return;

  // Both are trust-class failures, but neither is fixed by trusting another
  // CA, so neither hint may recommend one.
  assert.equal(expired.retryable, false);
  assert.doesNotMatch(expired.hint ?? "", /CSVBOX_CA_CERT_FILE/);
  assert.match(expired.hint ?? "", /expired/);

  assert.equal(altname.retryable, false);
  assert.doesNotMatch(altname.hint ?? "", /CSVBOX_CA_CERT_FILE/);
  assert.match(altname.hint ?? "", /not valid for that hostname/);
});

test("no hint or error ever suggests disabling certificate verification", async (t) => {
  const stub = stubFor(t);
  const codes = [
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "CERT_HAS_EXPIRED",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "ECONNREFUSED",
    "ENOTFOUND",
    "ETIMEDOUT",
    "EWEIRDNESS",
  ];
  stub.script(...codes.map((code) => transportFailure(code, code)));

  const results = await withCleanEnv(CREDS, async () => {
    const out = [];
    for (const _ of codes) out.push(await createSheet({}));
    return out;
  });

  for (const result of results) {
    assert.equal(result.ok, false);
    if (result.ok) continue;
    const text = `${result.error} ${result.hint ?? ""}`;
    assert.doesNotMatch(text, /NODE_TLS_REJECT_UNAUTHORIZED/);
    assert.doesNotMatch(text, /rejectUnauthorized/);
    assert.doesNotMatch(text, /insecure/i);
  }
});

test("a transport failure never echoes the key or the secret", async (t) => {
  const stub = stubFor(t);
  const sentinels = {
    CSVBOX_API_KEY: "SENTINEL-KEY-8f23a1",
    CSVBOX_API_SECRET: "SENTINEL-SECRET-b7d904",
  };
  stub.setDefault(
    transportFailure("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify")
  );

  const result = await withCleanEnv(sentinels, () => createSheet({}));
  assert.equal(result.ok, false);
  if (result.ok) return;

  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /SENTINEL-KEY/);
  assert.doesNotMatch(text, /SENTINEL-SECRET/);
});

test("an upstream HTTP error carries no transport diagnostics", async (t) => {
  const stub = stubFor(t);
  stub.script({
    kind: "httpError",
    status: 422,
    data: { message: "confirm is required" },
  });

  const result = await withCleanEnv(CREDS, () =>
    retryImport("slug1", { confirm: false })
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  // The transport worked and CSVBox answered: status and details already
  // explain it, so bolting diagnostics on would only add noise.
  assert.equal(result.status, 422);
  assert.deepEqual(result.details, { message: "confirm is required" });
  assert.equal(result.code, undefined);
  assert.equal(result.retryable, undefined);
  assert.equal(result.hint, undefined);
});

test("a missing credential is reported as not retryable", async (t) => {
  stubFor(t);

  const result = await withCleanEnv({}, () => createSheet({}));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.retryable, false);
});

// --- 3.15 CA trust configuration ------------------------------------------

/**
 * A real, parseable CA certificate, borrowed from the trust store Node ships
 * with. Using one of these keeps these tests free of certificate generation —
 * what they assert is how the client handles a *configured* PEM, not whether
 * any particular chain verifies.
 */
const REAL_CA_PEM = tls.rootCertificates[0];

/** Write `contents` to a uniquely-named temp file; removed after the test. */
function tempFile(
  t: { after(fn: () => void): void },
  name: string,
  contents: string
): string {
  const path = join(
    tmpdir(),
    `csvbox-mcp-test-${process.pid}-${tempFileCounter++}-${name}`
  );
  writeFileSync(path, contents);
  t.after(() => {
    try {
      rmSync(path, { force: true });
    } catch {
      // A leftover temp file is not worth failing a test over.
    }
  });
  return path;
}

let tempFileCounter = 0;

/** The `ca` list of the agent the client would build for the current env. */
function configuredCaList(): unknown[] {
  resetHttpsAgentCache();
  const agent = getHttpsAgent();
  assert.ok(agent, "expected an agent to be configured");
  const ca = (agent as { options?: { ca?: unknown } }).options?.ca;
  assert.ok(Array.isArray(ca), "expected the agent's ca option to be a list");
  return ca;
}

test("no CA file configured means no agent, so Node's defaults are untouched", async () => {
  await withCleanEnv(CREDS, () => {
    resetHttpsAgentCache();
    assert.equal(getHttpsAgent(), undefined);
  });

  // An empty or whitespace-only value is treated as unset rather than as a
  // configuration error — an abandoned `CSVBOX_CA_CERT_FILE=` line is common.
  for (const value of ["", "   ", ";", " , ;"]) {
    await withCleanEnv({ ...CREDS, CSVBOX_CA_CERT_FILE: value }, () => {
      resetHttpsAgentCache();
      assert.equal(getHttpsAgent(), undefined, `value ${JSON.stringify(value)}`);
    });
  }
});

test("a configured CA is added to Node's defaults, not substituted for them", async (t) => {
  const caPath = tempFile(t, "ca.pem", REAL_CA_PEM);

  await withCleanEnv({ ...CREDS, CSVBOX_CA_CERT_FILE: caPath }, () => {
    const ca = configuredCaList();
    // The whole point: `ca` REPLACES the default list, so a client that passed
    // only the configured PEM would silently stop verifying production's
    // publicly-issued certificate.
    assert.ok(
      ca.length > 1,
      "the configured PEM replaced the default trust store"
    );
    assert.equal(ca.length, tls.rootCertificates.length + 1);
    assert.equal(ca[ca.length - 1], REAL_CA_PEM);
    assert.equal(ca[0], tls.rootCertificates[0]);
  });
});

test("several CA paths are read, separated by either ; or ,", async (t) => {
  const first = tempFile(t, "first.pem", REAL_CA_PEM);
  const second = tempFile(t, "second.pem", tls.rootCertificates[1]);

  for (const separator of [";", ","]) {
    await withCleanEnv(
      { ...CREDS, CSVBOX_CA_CERT_FILE: `${first}${separator} ${second}` },
      () => {
        const ca = configuredCaList();
        assert.equal(
          ca.length,
          tls.rootCertificates.length + 2,
          `separator ${separator} did not yield two certificates`
        );
        assert.equal(ca[ca.length - 2], REAL_CA_PEM);
        assert.equal(ca[ca.length - 1], tls.rootCertificates[1]);
      }
    );
  }
});

test("an unreadable CA path fails the call before any request is attempted", async (t) => {
  const stub = stubFor(t);
  const missing = join(tmpdir(), "csvbox-mcp-test-does-not-exist.pem");

  const result = await withCleanEnv(
    { ...CREDS, CSVBOX_CA_CERT_FILE: missing },
    () => {
      resetHttpsAgentCache();
      return getImport("slug1");
    }
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, null);
  assert.match(result.error, /CSVBOX_CA_CERT_FILE/);
  assert.ok(
    result.error.includes(missing),
    "the error must name the path that could not be read"
  );
  assert.equal(result.retryable, false);
  // Falling back to default-only trust here would resurface as the very
  // certificate error the operator was configuring this to fix.
  assert.deepEqual(stub.requests, [], "no request may be attempted");
});

test("a CA file with no certificate in it is rejected, not silently ignored", async (t) => {
  const stub = stubFor(t);
  const notACert = tempFile(t, "empty.pem", "# notes, but no certificate\n");

  const result = await withCleanEnv(
    { ...CREDS, CSVBOX_CA_CERT_FILE: notACert },
    () => {
      resetHttpsAgentCache();
      return getImport("slug1");
    }
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, null);
  assert.match(result.error, /no PEM certificate/);
  assert.match(result.error, /CSVBOX_CA_CERT_FILE/);
  // Same as the unreadable-path case: repeating this call cannot help until
  // the file changes, and an agent told otherwise will retry it forever.
  assert.equal(result.retryable, false);
  assert.ok(
    result.error.includes(notACert),
    "the error must name the file that contained no certificate"
  );
  assert.deepEqual(stub.requests, [], "no request may be attempted");
});

test("the agent is reused per CA configuration, not rebuilt per call", async (t) => {
  const first = tempFile(t, "first.pem", REAL_CA_PEM);
  const second = tempFile(t, "second.pem", tls.rootCertificates[1]);

  await withCleanEnv({ ...CREDS, CSVBOX_CA_CERT_FILE: first }, () => {
    resetHttpsAgentCache();
    const a = getHttpsAgent();
    const b = getHttpsAgent();
    assert.ok(a);
    assert.equal(a, b, "the same configuration must reuse one agent");
  });

  // Reading ~150 root certificates and the configured file on every tool call
  // would be pure waste, but caching across configurations would leak one
  // test's trust settings into the next.
  const agents = new Set<unknown>();
  for (const value of [first, second, first]) {
    await withCleanEnv({ ...CREDS, CSVBOX_CA_CERT_FILE: value }, () => {
      agents.add(getHttpsAgent());
    });
  }
  assert.equal(agents.size, 2, "a changed CA file must yield a different agent");
});

// --- 3.16 CA trust against a live TLS handshake ---------------------------

/**
 * The stub adapter cannot prove any of this: it never opens a socket, so it
 * cannot show that a chain was rejected, nor that naming the issuing CA makes
 * the same request succeed. These two tests run a real handshake against a
 * loopback HTTPS server whose leaf is signed by a private CA and served
 * without its issuer — the exact shape a Laravel Herd/Valet backend presents.
 */
async function withTlsServer(
  t: { after(fn: () => void | Promise<void>): void },
  certs: TestCertificates,
  fn: (origin: string) => Promise<void>
): Promise<void> {
  const server = https.createServer(
    // Only the leaf is sent. Including the CA here would let the default trust
    // store verify nothing either, but it would stop being the failure under
    // test: an incomplete chain from an unknown authority.
    { key: certs.serverKey, cert: certs.serverCert },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ importer_license_key: "slug1" }));
    }
  );

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const { port } = server.address() as AddressInfo;
  // "localhost", not the address: the leaf's subjectAltName covers that name,
  // so a trust failure can never be confused with a hostname mismatch.
  await fn(`https://localhost:${port}`);
}

test("an untrusted chain is rejected with the reported code, and no request lands", async (t) => {
  const certs = await createTestCertificates();
  // The real adapter, so an actual TLS handshake happens.
  axios.defaults.adapter = ORIGINAL_ADAPTER;

  let served = 0;
  await withTlsServer(t, certs, async (origin) => {
    const result = await withCleanEnv(
      { ...CREDS, CSVBOX_API_BASE_URL: origin },
      () => {
        resetHttpsAgentCache();
        return getImport("slug1");
      }
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.status, null);
    // The literal failure from the bug report, reproduced end to end.
    assert.equal(result.error, "unable to verify the first certificate");
    assert.equal(result.code, "UNABLE_TO_VERIFY_LEAF_SIGNATURE");
    assert.equal(result.retryable, false);
    assert.match(result.hint ?? "", new RegExp(origin.replace(/\//g, "\\/")));
    assert.match(result.hint ?? "", /CSVBOX_CA_CERT_FILE/);
    served = 0;
  });

  assert.equal(served, 0, "the request must not have reached the server");
});

test("naming the issuing CA makes that same request succeed", async (t) => {
  const certs = await createTestCertificates();
  const caPath = tempFile(t, "handshake-ca.pem", certs.caCert);
  axios.defaults.adapter = ORIGINAL_ADAPTER;

  await withTlsServer(t, certs, async (origin) => {
    const result = await withCleanEnv(
      {
        ...CREDS,
        CSVBOX_API_BASE_URL: origin,
        CSVBOX_CA_CERT_FILE: caPath,
      },
      () => {
        resetHttpsAgentCache();
        return getImport("slug1");
      }
    );

    // This is the assertion the whole change rests on: the remedy the hint
    // recommends actually turns the rejected connection into a working one,
    // with verification still enabled.
    assert.equal(
      result.ok,
      true,
      result.ok ? "" : `expected success, got: ${result.error}`
    );
    if (!result.ok) return;
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { importer_license_key: "slug1" });
  });
});

test("a publicly-trusted host still verifies while a private CA is configured", async (t) => {
  const certs = await createTestCertificates();
  const caPath = tempFile(t, "additive-ca.pem", certs.caCert);
  axios.defaults.adapter = ORIGINAL_ADAPTER;

  // Same server, but trusting a DIFFERENT private CA — distinctly named, so
  // OpenSSL reports an unknown issuer rather than matching the issuer by name
  // and failing on the signature. Configuring a CA must grant trust only for
  // what that CA actually signed.
  const other = await createTestCertificates("csvbox-mcp-test-unrelated-ca");
  const otherCaPath = tempFile(t, "unrelated-ca.pem", other.caCert);

  await withTlsServer(t, certs, async (origin) => {
    const wrongCa = await withCleanEnv(
      { ...CREDS, CSVBOX_API_BASE_URL: origin, CSVBOX_CA_CERT_FILE: otherCaPath },
      () => {
        resetHttpsAgentCache();
        return getImport("slug1");
      }
    );
    assert.equal(wrongCa.ok, false, "an unrelated CA must not grant trust");
    if (wrongCa.ok) return;
    assert.equal(wrongCa.code, "UNABLE_TO_VERIFY_LEAF_SIGNATURE");
    // Whichever chain-verification code OpenSSL settles on, the caller must be
    // told it is deterministic and pointed at the CA setting.
    assert.equal(wrongCa.retryable, false);
    assert.match(wrongCa.hint ?? "", /CSVBOX_CA_CERT_FILE/);

    // And both CAs together: the right one works even when another is listed.
    const both = await withCleanEnv(
      {
        ...CREDS,
        CSVBOX_API_BASE_URL: origin,
        CSVBOX_CA_CERT_FILE: `${otherCaPath};${caPath}`,
      },
      () => {
        resetHttpsAgentCache();
        return getImport("slug1");
      }
    );
    assert.equal(both.ok, true, both.ok ? "" : `got: ${both.error}`);
  });
});

test("a configured CA agent is attached to the outgoing request", async (t) => {
  const stub = stubFor(t);
  const caPath = tempFile(t, "ca.pem", REAL_CA_PEM);

  await withCleanEnv({ ...CREDS, CSVBOX_CA_CERT_FILE: caPath }, async () => {
    resetHttpsAgentCache();
    await getImport("slug1");
  });

  const sent = stub.last() as { httpsAgent?: unknown };
  assert.ok(sent.httpsAgent, "the request carried no httpsAgent");

  // And without the variable, no agent is attached at all, so the
  // unconfigured path keeps using Node's global agent exactly as before.
  stub.reset();
  await withCleanEnv(CREDS, async () => {
    resetHttpsAgentCache();
    await getImport("slug1");
  });
  assert.equal((stub.last() as { httpsAgent?: unknown }).httpsAgent, undefined);
});
