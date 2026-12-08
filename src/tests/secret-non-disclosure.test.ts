/**
 * No tool result may disclose a credential, on any path.
 *
 * Driven off the server's own `listTools()` rather than a hard-coded list, so
 * a tool added later is swept automatically — an enumerated list is how
 * `tool-discovery.spec.ts` once fell five tools behind.
 *
 * This lives at the unit level on purpose. The property is about the CONTENT
 * of the envelope, not about how a client renders it, and here all four paths
 * (success, HTTP error, transport failure, missing credential) can be induced
 * deterministically for all sixteen tools in a second. The browser-level spec
 * keeps only the cases that are genuinely about the UI.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { connectHarness } from "./support/mcp-harness.js";
import { createHttpStub } from "./support/http-stub.js";
import { withCleanEnv } from "./support/env.js";
import { baseSheet } from "./support/fixtures.js";

/**
 * Sentinels, distinctive enough that an exact substring search answers "did a
 * credential leak" with no judgement involved.
 */
const SENTINELS = {
  CSVBOX_API_KEY: "SENTINEL-KEY-9f1c2e4a7b63",
  CSVBOX_API_SECRET: "SENTINEL-SECRET-0c3f8e5d6b71",
  ANTHROPIC_API_KEY: "SENTINEL-ANTHROPIC-4d189a52",
  OPENAI_API_KEY: "SENTINEL-OPENAI-7b634d18",
};

const ENV_WITH_CREDENTIALS = { ...SENTINELS, LLM_PROVIDER: "anthropic" };

/** Arguments that get each tool as far as its first real action. */
const ARGS: Record<string, Record<string, unknown>> = {
  create_sheet: { sheet: baseSheet },
  update_sheet: { sheet_license_key: "lic", sheet: baseSheet },
  patch_sheet: { sheet_license_key: "lic", changes: { title: "X" } },
  generate_sheet_json: { prompt: "a contacts sheet" },
  create_importer_from_prompt: { prompt: "a contacts sheet" },
  generate_sheet_functions: { prompt: "trim the name column" },
  generate_import_code: { framework: "react" },
  validate_schema: { sheet: baseSheet },
  submit_file: {
    sheet_license_key: "lic",
    public_file_url: "https://files.test/a.csv",
  },
  list_imports: {},
  get_import: { slug: "imp_1" },
  list_import_chunks: { slug: "imp_1" },
  list_import_errors: { slug: "imp_1" },
  retry_import: { slug: "imp_1", confirm: true },
  cancel_import: { slug: "imp_1", confirm: true },
  get_account_usage: {},
};

/** Fail with the name of the leaked credential, not a bare boolean. */
function assertNoSentinel(text: string, where: string): void {
  for (const [name, value] of Object.entries(SENTINELS)) {
    assert.ok(
      !text.includes(value),
      `${where} disclosed ${name} ("${value}") — full output: ${text.slice(0, 600)}`
    );
  }
}

test("no tool discloses a credential on any of its four outcome paths", async (t) => {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });

  const tools = (await h.client.listTools()).tools;
  assert.ok(tools.length > 0, "the server listed no tools");

  for (const tool of tools) {
    const args = ARGS[tool.name];
    assert.ok(args, `${tool.name} is not covered by ARGS`);

    // 1. Success.
    stub.script({ kind: "response", status: 200, data: { ok: true } });
    const success = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
      h.callRaw(tool.name, args)
    );
    assertNoSentinel(success.text, `${tool.name} on success`);

    // 2. An HTTP error — the response most likely to say something about the
    //    credentials that were rejected.
    stub.script({
      kind: "httpError",
      status: 401,
      data: { errors: "Invalid API credentials." },
    });
    const httpError = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
      h.callRaw(tool.name, args)
    );
    assertNoSentinel(httpError.text, `${tool.name} on a 401`);

    // 3. A transport failure — the path that GENERATES prose about the
    //    configuration (the base URL, the remedy, the retryable verdict).
    stub.script({
      kind: "networkError",
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      message: "unable to verify the first certificate",
    });
    const transport = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
      h.callRaw(tool.name, args)
    );
    assertNoSentinel(transport.text, `${tool.name} on a trust failure`);

    // 4. No credentials at all — the message must name the VARIABLE only.
    const missing = await withCleanEnv({}, () => h.callRaw(tool.name, args));
    assertNoSentinel(missing.text, `${tool.name} with no credentials`);
  }
});

test("an upstream body echoing the credential headers is redacted, not passed through", async (t) => {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });

  // The one channel the envelope passes through verbatim is `details`, which
  // is the upstream response body. `CSVBOX_API_BASE_URL` is
  // operator-configurable, so what ends up there is decided by whatever
  // answers that socket — a debug endpoint, a proxy error page, or a host
  // that was never CSVBox at all.
  stub.script({
    kind: "httpError",
    status: 400,
    data: {
      errors: "Bad request",
      received_headers: {
        "x-csvbox-api-key": SENTINELS.CSVBOX_API_KEY,
        "x-csvbox-secret-api-key": SENTINELS.CSVBOX_API_SECRET,
      },
      echo: `key=${SENTINELS.CSVBOX_API_KEY}&secret=${SENTINELS.CSVBOX_API_SECRET}`,
    },
  });

  const result = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
    h.callJson("list_imports", {})
  );

  assert.equal(result.isError, true);
  assertNoSentinel(JSON.stringify(result.json), "an echoing error body");

  // The surrounding structure is kept — redaction replaces the value, it does
  // not drop the field, so the caller can still see that the upstream echoed
  // its headers back.
  const details = result.json.details;
  assert.equal(details.errors, "Bad request");
  assert.match(details.received_headers["x-csvbox-api-key"], /redacted/);
  assert.match(details.echo, /key=\[redacted/);
});

test("a 2xx body echoing a credential is redacted too", async (t) => {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });

  // A 200 carrying this process's own secret is an echo by definition: no
  // legitimate CSVBox payload contains it.
  stub.script({
    kind: "response",
    status: 200,
    data: { debug: { sent_secret: SENTINELS.CSVBOX_API_SECRET } },
  });

  const result = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
    h.callJson("get_account_usage", {})
  );

  assert.equal(result.isError, false);
  assertNoSentinel(JSON.stringify(result.json), "an echoing success body");
});

test("a credential appearing as an object KEY is redacted as well", async (t) => {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });

  // Scrubbing values only would leave the credential in plain sight here.
  stub.script({
    kind: "httpError",
    status: 400,
    data: { [SENTINELS.CSVBOX_API_KEY]: "rejected" },
  });

  const result = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
    h.callJson("list_imports", {})
  );

  assertNoSentinel(JSON.stringify(result.json), "a credential used as a key");
});

test("redaction leaves ordinary payloads untouched", async (t) => {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });

  // Nothing is guessed from shape: only the exact values this process holds
  // are replaced, so a payload full of key-LIKE strings is returned as it is.
  const body = {
    data: [
      {
        importer_license_key: "J88R3Y9l4r05WLMoxixaSHHI4FeFLI",
        sheet: { sheet_license_key: "l88ESVzSXhQHj8Hi2biilsI40Lq3yJ" },
        file_name: "contacts.csv",
      },
    ],
  };
  stub.script({ kind: "response", status: 200, data: body });

  const result = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
    h.callJson("list_imports", {})
  );

  assert.deepEqual(result.json.data, body, "an ordinary payload was altered");
});

test("a deeply nested body does not overflow the scrubber", async (t) => {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });

  // The body is attacker-influenced and this is the ERROR path, which is the
  // one that must not itself fail. 2,000 levels is far past the scrubber's
  // depth bound of 12.
  let nested: unknown = SENTINELS.CSVBOX_API_SECRET;
  for (let depth = 0; depth < 2_000; depth += 1) {
    nested = { next: nested };
  }
  stub.script({ kind: "httpError", status: 400, data: nested });

  const result = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
    h.callJson("list_imports", {})
  );

  // A clean failure, and no sentinel in it.
  assert.equal(result.isError, true);
  assertNoSentinel(JSON.stringify(result.json), "a deeply nested error body");

  // NOT a 400: `JSON.stringify` itself overflows at this depth (measured at
  // ~2,000 levels on Node 22), so the result comes from the catch in
  // `respondWithApi` — status null, carrying the RangeError's message. That
  // catch is documented as load-bearing for exactly this, and this is the
  // test that exercises it. The status is lost, which is a real if minor
  // degradation; what matters is that it is a reported failure rather than an
  // unhandled throw that would take the stdio transport down with it.
  assert.equal(result.json.status, null);
  assert.match(String(result.json.error), /call stack|Invalid string length/);

  // And the server is still usable afterwards, which is the property that
  // would actually hurt if it failed.
  stub.script({ kind: "response", status: 200, data: { ok: true } });
  const after = await withCleanEnv(ENV_WITH_CREDENTIALS, () =>
    h.callJson("get_account_usage", {})
  );
  assert.equal(after.isError, false, "the server did not survive the nested body");
});
