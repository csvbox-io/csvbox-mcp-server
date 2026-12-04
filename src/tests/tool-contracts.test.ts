/**
 * Per-tool response envelopes, driven through a real MCP client.
 *
 * The contract under test is `{ content, isError }` — that `isError` is set
 * when and only when the operation failed, that the body is the documented
 * shape, and that the argument guards that need no network refuse before any
 * request is attempted.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { connectHarness, type Harness } from "./support/mcp-harness.js";
import { createHttpStub, type HttpStub } from "./support/http-stub.js";
import { withCleanEnv } from "./support/env.js";
import { baseSheet } from "./support/fixtures.js";
import { DEFAULT_PAGE_SIZE } from "../tools/support/pagination.js";

const CREDS = { CSVBOX_API_KEY: "key-abc", CSVBOX_API_SECRET: "secret-xyz" };

/** A connected harness plus an installed axios stub, both torn down after. */
async function setup(t: { after(fn: () => unknown): void }): Promise<{
  h: Harness;
  stub: HttpStub;
}> {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });
  return { h, stub };
}

/** Read one header off a recorded request, whatever axios stored it as. */
function headerOf(config: { headers: unknown }, name: string): unknown {
  const headers = config.headers as { get?: (n: string) => unknown } & Record<
    string,
    unknown
  >;
  return typeof headers.get === "function" ? headers.get(name) : headers[name];
}

/**
 * Assert a call was refused by the declared input schema.
 *
 * The SDK does not throw for this — it answers with an error result carrying
 * JSON-RPC code -32602 and the Zod issue, so the handler never runs. Asserting
 * on that shape is what pins "refused at the boundary".
 */
async function assertInvalidArgs(
  h: Harness,
  name: string,
  args: Record<string, unknown>,
  detail: RegExp
): Promise<void> {
  const result = await h.callRaw(name, args);
  assert.equal(result.isError, true, `${name} accepted invalid arguments`);
  assert.match(result.text, /-32602/, `${name} failed for the wrong reason`);
  assert.match(result.text, /Input validation error/);
  assert.match(result.text, detail);
}

const WRITE_TOOLS: { name: string; args: Record<string, unknown> }[] = [
  { name: "create_sheet", args: { sheet: baseSheet } },
  { name: "update_sheet", args: { sheet_license_key: "lic", sheet: baseSheet } },
  { name: "patch_sheet", args: { sheet_license_key: "lic", changes: { title: "X" } } },
];

const IMPORT_WRITE_TOOLS: { name: string; args: Record<string, unknown> }[] = [
  { name: "retry_import", args: { slug: "imp_1", confirm: true } },
  { name: "cancel_import", args: { slug: "imp_1", confirm: true } },
];

const READ_TOOLS: { name: string; args: Record<string, unknown> }[] = [
  { name: "list_imports", args: {} },
  { name: "get_import", args: { slug: "imp_1" } },
  { name: "list_import_chunks", args: { slug: "imp_1" } },
  { name: "list_import_errors", args: { slug: "imp_1" } },
  { name: "get_account_usage", args: {} },
];

// --- 5.1 Success and failure envelopes ------------------------------------

test("write tools report success without the error flag", async (t) => {
  const { h, stub } = await setup(t);

  for (const tool of WRITE_TOOLS) {
    stub.script({ kind: "response", status: 200, data: { id: tool.name } });
    const { json, isError } = await withCleanEnv(CREDS, () =>
      h.callJson(tool.name, tool.args)
    );
    assert.equal(isError, false, `${tool.name} flagged a success as an error`);
    assert.equal(json.ok, true);
    assert.equal(json.status, 200);
    assert.deepEqual(json.data, { id: tool.name });
  }
});

test("write tools set the error flag and preserve status and details on failure", async (t) => {
  const { h, stub } = await setup(t);

  for (const tool of WRITE_TOOLS) {
    stub.script({ kind: "httpError", status: 422, data: { errors: "bad payload" } });
    const { json, isError } = await withCleanEnv(CREDS, () =>
      h.callJson(tool.name, tool.args)
    );
    assert.equal(isError, true, `${tool.name} did not flag a 422 as an error`);
    assert.equal(json.ok, false);
    assert.equal(json.status, 422);
    assert.deepEqual(json.details, { errors: "bad payload" });
  }
});

test("a 5xx is reported as an error too", async (t) => {
  const { h, stub } = await setup(t);
  stub.script({ kind: "httpError", status: 503, data: "unavailable" });

  const { json, isError } = await withCleanEnv(CREDS, () =>
    h.callJson("create_sheet", { sheet: baseSheet })
  );
  assert.equal(isError, true);
  assert.equal(json.status, 503);
});

// --- 5.1b Import-read success and failure envelopes -----------------------

test("import-read tools report success without the error flag", async (t) => {
  const { h, stub } = await setup(t);

  for (const tool of READ_TOOLS) {
    stub.script({ kind: "response", status: 200, data: { data: [], tool: tool.name } });
    const { json, isError } = await withCleanEnv(CREDS, () =>
      h.callJson(tool.name, tool.args)
    );
    assert.equal(isError, false, `${tool.name} flagged a success as an error`);
    assert.equal(json.ok, true);
    assert.equal(json.status, 200);
    assert.deepEqual(json.data, { data: [], tool: tool.name });
  }
});

test("import-read tools set the error flag and preserve status and details on failure", async (t) => {
  const { h, stub } = await setup(t);

  for (const tool of READ_TOOLS) {
    stub.script({ kind: "httpError", status: 404, data: { message: "not found" } });
    const { json, isError } = await withCleanEnv(CREDS, () =>
      h.callJson(tool.name, tool.args)
    );
    assert.equal(isError, true, `${tool.name} did not flag a 404 as an error`);
    assert.equal(json.ok, false);
    assert.equal(json.status, 404);
    assert.deepEqual(json.details, { message: "not found" });
  }
});

// --- 5.1b2 Import-write envelopes and request shape -----------------------

test("import-write tools report success without the error flag", async (t) => {
  const { h, stub } = await setup(t);

  for (const tool of IMPORT_WRITE_TOOLS) {
    stub.script({ kind: "response", status: 200, data: { tool: tool.name } });
    const { json, isError } = await withCleanEnv(CREDS, () =>
      h.callJson(tool.name, tool.args)
    );
    assert.equal(isError, false, `${tool.name} flagged a success as an error`);
    assert.equal(json.ok, true);
    assert.equal(json.status, 200);
    assert.deepEqual(json.data, { tool: tool.name });
  }
});

test("import-write tools set the error flag and preserve status and details on failure", async (t) => {
  const { h, stub } = await setup(t);

  // 409 is the realistic rejection here — retrying an import that did not
  // fail, or cancelling one that already finished.
  for (const tool of IMPORT_WRITE_TOOLS) {
    stub.script({ kind: "httpError", status: 409, data: { message: "wrong state" } });
    const { json, isError } = await withCleanEnv(CREDS, () =>
      h.callJson(tool.name, tool.args)
    );
    assert.equal(isError, true, `${tool.name} did not flag a 409 as an error`);
    assert.equal(json.ok, false);
    assert.equal(json.status, 409);
    assert.deepEqual(json.details, { message: "wrong state" });
  }
});

/**
 * These two tools differ from each other only by one path segment, so a
 * copy-paste slip would swap a retry for a cancel — a silent, destructive
 * mix-up that no envelope assertion above could catch. This pins the verb and
 * the exact path each one builds.
 */
test("each import-write tool POSTs to its own endpoint with the slug it was given", async (t) => {
  const { h, stub } = await setup(t);

  const cases = [
    { name: "retry_import", url: "/1.1/import/imp_1/retry" },
    { name: "cancel_import", url: "/1.1/import/imp_1/cancel" },
  ];

  for (const { name, url } of cases) {
    await withCleanEnv(CREDS, () =>
      h.callJson(name, { slug: "imp_1", confirm: true })
    );
    assert.equal(stub.last().url, url, `${name} called the wrong endpoint`);
    assert.equal(stub.last().method?.toUpperCase(), "POST");
  }
});

/**
 * Both endpoints refuse with 422 and change nothing unless `confirm` is true,
 * so the flag has to survive the tool layer verbatim. Defaulting it to true
 * anywhere here would silently defeat the API's own guard against an
 * unintended retry or cancel, which is the one thing these tests must catch.
 */
test("confirm and dry_run are forwarded to the API, never defaulted", async (t) => {
  const { h, stub } = await setup(t);

  for (const name of ["retry_import", "cancel_import"]) {
    await withCleanEnv(CREDS, () =>
      h.callJson(name, { slug: "imp_1", confirm: true })
    );
    assert.deepEqual(JSON.parse(stub.last().data), { confirm: true });

    // A caller that explicitly declines must reach the API declining, so the
    // API — not this server — decides what an unconfirmed call does.
    await withCleanEnv(CREDS, () =>
      h.callJson(name, { slug: "imp_1", confirm: false })
    );
    assert.deepEqual(JSON.parse(stub.last().data), { confirm: false });

    await withCleanEnv(CREDS, () =>
      h.callJson(name, { slug: "imp_1", confirm: true, dry_run: true })
    );
    assert.deepEqual(JSON.parse(stub.last().data), {
      confirm: true,
      dry_run: true,
    });
  }
});

test("an idempotency key reaches the request as a header, and is absent otherwise", async (t) => {
  const { h, stub } = await setup(t);

  for (const name of ["retry_import", "cancel_import"]) {
    await withCleanEnv(CREDS, () =>
      h.callJson(name, {
        slug: "imp_1",
        confirm: true,
        idempotency_key: "9f1c2e4a-7b63-4d18-9a52-0c3f8e5d6b71",
      })
    );
    assert.equal(
      headerOf(stub.last(), "Idempotency-Key"),
      "9f1c2e4a-7b63-4d18-9a52-0c3f8e5d6b71"
    );
    // It is a header, not a body field: the API hashes the body to detect a
    // key reused with different arguments, so a key leaking into the body
    // would change that hash and make every reuse a 409.
    assert.deepEqual(JSON.parse(stub.last().data), { confirm: true });

    // Omitted means omitted — an empty header would claim a key named "".
    await withCleanEnv(CREDS, () =>
      h.callJson(name, { slug: "imp_1", confirm: true })
    );
    assert.equal(headerOf(stub.last(), "Idempotency-Key"), undefined);
  }
});

test("retry_import and cancel_import require an explicit confirm", async (t) => {
  const { h, stub } = await setup(t);

  // Omitting it must fail at the schema rather than reach the API as an
  // unconfirmed call, so the model is forced to state the intent.
  for (const name of ["retry_import", "cancel_import"]) {
    await assertInvalidArgs(h, name, { slug: "imp_1" }, /invalid_type/);
  }

  assert.deepEqual(stub.requests, [], "a refused call still reached the API");
});

test("a hostile slug is encoded by the import-write tools too", async (t) => {
  const { h, stub } = await setup(t);
  const hostile = "a/b#c?d e";
  const encoded = encodeURIComponent(hostile);

  for (const [name, suffix] of [
    ["retry_import", "/retry"],
    ["cancel_import", "/cancel"],
  ] as const) {
    await withCleanEnv(CREDS, () =>
      h.callJson(name, { slug: hostile, confirm: true })
    );
    assert.equal(stub.last().url, `/1.1/import/${encoded}${suffix}`);
  }
});

test("retry_import and cancel_import require a non-empty slug", async (t) => {
  const { h, stub } = await setup(t);

  // Without the guard an empty slug would POST to "/1.1/import//retry" and
  // whatever the backend does with that is not worth finding out.
  for (const name of ["retry_import", "cancel_import"]) {
    await assertInvalidArgs(h, name, { confirm: true }, /invalid_type/);
    await assertInvalidArgs(h, name, { slug: "", confirm: true }, /too_small/);
    await assertInvalidArgs(h, name, { slug: "   ", confirm: true }, /too_small/);
  }

  assert.deepEqual(stub.requests, [], "a refused call still reached the API");
});

// --- 5.1d Import-read request shape --------------------------------------

/**
 * The envelope tests above pass no matter which endpoint a tool calls, so a
 * copy-paste slip across these five near-identical files — a wrong service
 * function, or a dropped pagination argument — would not fail any of them.
 * These assert the request the tool layer actually built.
 */
test("each import-read tool calls its own endpoint with the slug it was given", async (t) => {
  const { h, stub } = await setup(t);

  const cases: { name: string; args: Record<string, unknown>; url: string }[] = [
    { name: "list_imports", args: {}, url: "/1.1/import" },
    { name: "get_import", args: { slug: "imp_1" }, url: "/1.1/import/imp_1" },
    {
      name: "list_import_chunks",
      args: { slug: "imp_1" },
      url: "/1.1/import/imp_1/chunks",
    },
    {
      name: "list_import_errors",
      args: { slug: "imp_1" },
      url: "/1.1/import/imp_1/errors",
    },
    { name: "get_account_usage", args: {}, url: "/1.1/account/usage" },
  ];

  for (const { name, args, url } of cases) {
    await withCleanEnv(CREDS, () => h.callJson(name, args));
    assert.equal(stub.last().url, url, `${name} called the wrong endpoint`);
    assert.equal(stub.last().method?.toUpperCase(), "GET");
  }
});

/**
 * The retry affordance, asserted on the advertised descriptions.
 *
 * A host model reads these before it calls anything, so what the description
 * claims decides whether the API is ever reached. It used to say a widget
 * import "cannot be retried", which made a model refuse on its own — and the
 * backend has since dropped that restriction entirely: retry is gated on the
 * stored raw file now, not on where the import came from. A description that
 * reintroduces the origin restriction would make the tool refuse work the API
 * would happily do, which is the more expensive failure of the two, because
 * nothing surfaces it. These assertions are what stands between a future edit
 * and either mistake.
 */
test("retry_import's description gates on the stored file, not the import's origin", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const tools = (await h.client.listTools()).tools;
  const retry = tools.find((tool) => tool.name === "retry_import");
  assert.ok(retry, "retry_import is not advertised");
  const description = String(retry.description);

  assert.match(description, /embed widget/, "the widget case is not addressed at all");
  assert.doesNotMatch(
    description,
    /cannot be retried/i,
    "the origin restriction is back — the backend dropped it; retry is gated on the stored raw file"
  );
  assert.match(
    description,
    /raw_file_url/,
    "the actual precondition (a retained raw file) is not named"
  );
  assert.match(description, /get_import/, "the caller is not told how to check eligibility");

  // Re-submitting as a separate import is still a real choice, just no longer
  // the only route for a widget import.
  assert.match(description, /submit_file/, "the re-submit alternative is not named");
  assert.match(
    description,
    /recover_widget_import/,
    "the guided workflow is not pointed at"
  );
  // A retry starts another attempt against the destination either way, so the
  // duplicate-record caution has to survive any rewording.
  assert.match(description, /duplicate records/);
});

test("get_import's description names the raw-file field and the retention consequence", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const tools = (await h.client.listTools()).tools;
  const get = tools.find((tool) => tool.name === "get_import");
  assert.ok(get, "get_import is not advertised");
  const description = String(get.description);

  assert.match(description, /raw_file_url/);
  assert.match(description, /31 days/);
  assert.match(description, /retention/i);
});

/**
 * The errors envelope, asserted on the advertised description.
 *
 * `/errors` is the one import-read endpoint that does not answer with the
 * `{ data, links, meta }` paginator its two neighbours use. It returns
 * `{ importer_license_key, summary, errors, meta }`, where `summary` carries
 * the backend's own plain-language account of the failure. This description
 * claimed the paginator shape for its whole life — copied from
 * list_import_chunks, whose claim is correct — which sends a model to `data`
 * (undefined) and leaves `summary` invisible. Pin the right container names
 * and the absence of the wrong one.
 */
test("list_import_errors' description names the errors envelope, not the paginator", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const tools = (await h.client.listTools()).tools;
  const errors = tools.find((tool) => tool.name === "list_import_errors");
  assert.ok(errors, "list_import_errors is not advertised");
  const description = String(errors.description);

  assert.match(
    description,
    /\{ importer_license_key, summary, errors, meta \}/,
    "the actual top-level envelope is not spelled out"
  );
  // Naming the right envelope is not enough on its own: the two neighbouring
  // list tools do return the paginator, so a model carrying that expectation
  // across has to be told explicitly that it does not hold here. Asserting
  // the disclaimer rather than banning the phrase is also what makes this
  // survive rewording — the old description failed precisely because it
  // claimed the paginator with nothing contradicting it.
  assert.match(
    description,
    /does not use the \{ data, links, meta \}/i,
    "nothing tells a model the paginator shape does not apply here"
  );
  assert.match(
    description,
    /no `?data`? to read/i,
    "the field a model would reach for first is not ruled out by name"
  );

  // The explainer block is the reason this endpoint has its own shape. A
  // description that names the envelope but not what is inside `summary`
  // still leaves a model with no reason to read it.
  assert.match(description, /likely_cause/, "the field a model reads first is not named");
  assert.match(description, /causes/, "the per-category breakdown is not named");
  assert.match(description, /external_validation/, "the server-side-validation signal is not named");

  // Rows live under `errors`, not `data`, and are paged by `meta`.
  assert.match(description, /meta\.last_page/, "how to page through the rows is not stated");
});

/**
 * Untrusted text, asserted on the advertised descriptions.
 *
 * `message`, and the `likely_cause`/`causes[].example` sentences built from
 * it, quote the uploaded file and the destination's own error responses — a
 * destination that echoes a cell value back lands attacker-chosen text in a
 * model's context verbatim. The backend's CSV export defends the spreadsheet
 * threat (a leading `'` on `=+-@`); nothing defends the model-context threat,
 * and nothing can, so the description has to say what the text is. Same for
 * `file_name`, which the uploader chooses.
 */
test("the import-read descriptions label caller-supplied text as untrusted", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const tools = (await h.client.listTools()).tools;

  for (const name of ["list_import_errors", "get_import"]) {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, `${name} is not advertised`);
    const description = String(tool.description);

    assert.match(description, /untrusted/i, `${name} does not label its untrusted text`);
    assert.match(
      description,
      /instruction/i,
      `${name} names the text as untrusted without saying not to follow it`
    );
  }
});

/**
 * The description above is only true if the tool really does hand the
 * envelope back untouched. `summary` is modeled by no schema in this repo, so
 * a future reshaping of the payload would silently drop exactly the block the
 * description now tells a model to read first.
 */
test("list_import_errors returns the summary block unchanged", async (t) => {
  const { h, stub } = await setup(t);

  const payload = {
    importer_license_key: "imp_1",
    summary: {
      status: "partial",
      total_errors: 2,
      message: null,
      likely_cause:
        "The destination rejected these rows. Recorded: row 4 — HTTP 422: email already taken (2 errors of this kind)",
      causes: [
        {
          category: "destination_rejected",
          hint: "The destination rejected these rows.",
          count: 2,
          example: "row 4 — HTTP 422: email already taken",
        },
      ],
      note: "All rows were sent, yet errors were recorded for some of them (see errors).",
      external_validation: { rejected_rows: 2, table_error: false },
    },
    errors: [
      {
        row: 4,
        chunk: null,
        column: "email",
        message: "HTTP 422: email already taken",
        source: "api",
        type: "destination",
        category: "destination_rejected",
        hint: "The destination rejected these rows.",
      },
    ],
    meta: { current_page: 1, last_page: 1, per_page: DEFAULT_PAGE_SIZE, total: 2 },
  };
  stub.script({ kind: "response", status: 200, data: payload });

  const { json, isError } = await withCleanEnv(CREDS, () =>
    h.callJson("list_import_errors", { slug: "imp_1" })
  );
  assert.equal(isError, false);
  assert.equal(json.ok, true);
  assert.deepEqual(json.data, payload, "the errors payload was reshaped");
});

/**
 * The whole design rests on `respondWithApi` serializing the API envelope
 * verbatim: that is why surfacing a new backend field costs no code here. If a
 * tool ever starts reshaping `data`, the raw-file URL recovery depends on would
 * be the field it drops, so pin the property with a field no schema models.
 */
test("get_import returns an unmodeled raw-file field unchanged", async (t) => {
  const { h, stub } = await setup(t);

  const payload = {
    importer_license_key: "imp_1",
    status: "failed",
    upload_via: "Embed Widget",
    sheet: { sheet_license_key: "sheet_abc", title: "Customers" },
    raw_file_url: "https://app.csvbox.io/download-rawfile/useast1-abc123",
    created_at: "2026-11-02T10:00:00+00:00",
  };
  stub.script({ kind: "response", status: 200, data: payload });

  const { json, isError } = await withCleanEnv(CREDS, () =>
    h.callJson("get_import", { slug: "imp_1" })
  );
  assert.equal(isError, false);
  assert.equal(json.ok, true);
  assert.deepEqual(json.data, payload, "the import payload was reshaped");

  // A purged file is reported as null rather than omitted, so "unrecoverable"
  // is readable without inferring it from an absent key.
  stub.script({
    kind: "response",
    status: 200,
    data: { ...payload, raw_file_url: null },
  });
  const purged = await withCleanEnv(CREDS, () =>
    h.callJson("get_import", { slug: "imp_1" })
  );
  assert.equal(
    (purged.json.data as { raw_file_url: unknown }).raw_file_url,
    null
  );
});

test("a hostile slug is encoded by the tool layer, not just the service", async (t) => {
  const { h, stub } = await setup(t);
  const hostile = "a/b#c?d e";
  const encoded = encodeURIComponent(hostile);

  for (const [name, suffix] of [
    ["get_import", ""],
    ["list_import_chunks", "/chunks"],
    ["list_import_errors", "/errors"],
  ] as const) {
    await withCleanEnv(CREDS, () => h.callJson(name, { slug: hostile }));
    assert.equal(stub.last().url, `/1.1/import/${encoded}${suffix}`);
  }
});

test("pagination arguments reach the request, with a default page size", async (t) => {
  const { h, stub } = await setup(t);

  // Declared arguments are forwarded...
  await withCleanEnv(CREDS, () =>
    h.callJson("list_imports", { page: 3, per_page: 25 })
  );
  assert.deepEqual(stub.last().params, { page: 3, per_page: 25 });

  // ...the `params` escape hatch is merged in...
  await withCleanEnv(CREDS, () =>
    h.callJson("list_import_errors", {
      slug: "imp_1",
      page: 2,
      params: { status: "failed" },
    })
  );
  assert.deepEqual(stub.last().params, {
    status: "failed",
    page: 2,
    per_page: DEFAULT_PAGE_SIZE,
  });

  // ...and an unbounded list request is capped rather than left open-ended.
  await withCleanEnv(CREDS, () => h.callJson("list_import_chunks", { slug: "imp_1" }));
  assert.deepEqual(stub.last().params, { per_page: DEFAULT_PAGE_SIZE });

  // An explicit per_page inside the escape hatch still wins over the default.
  await withCleanEnv(CREDS, () =>
    h.callJson("list_imports", { params: { per_page: 7 } })
  );
  assert.deepEqual(stub.last().params, { per_page: 7 });
});

test("list responses are serialized compactly, single-record reads are not", async (t) => {
  const { h, stub } = await setup(t);
  const body = { data: [{ importer_license_key: "imp_1" }] };

  stub.script({ kind: "response", status: 200, data: body });
  const list = await withCleanEnv(CREDS, () => h.callRaw("list_imports", {}));
  assert.equal(list.text.includes("\n"), false, "list body was pretty-printed");
  assert.deepEqual(JSON.parse(list.text).data, body);

  stub.script({ kind: "response", status: 200, data: body });
  const single = await withCleanEnv(CREDS, () =>
    h.callRaw("get_import", { slug: "imp_1" })
  );
  assert.ok(single.text.includes("\n"), "single-record body was not indented");
});

// --- 5.1c Import-read slug is required at the schema boundary -------------

test("get_import, list_import_chunks and list_import_errors require a slug", async (t) => {
  const { h, stub } = await setup(t);

  await assertInvalidArgs(h, "get_import", {}, /invalid_type/);
  await assertInvalidArgs(h, "list_import_chunks", {}, /invalid_type/);
  await assertInvalidArgs(h, "list_import_errors", {}, /invalid_type/);

  // An empty or whitespace-only slug would otherwise request the collection
  // endpoint ("/1.1/import/") and read as "no such import" rather than a bad
  // argument, so both are refused before any request.
  await assertInvalidArgs(h, "get_import", { slug: "" }, /too_small/);
  await assertInvalidArgs(h, "get_import", { slug: "   " }, /too_small/);

  assert.deepEqual(stub.requests, [], "a refused call still reached the API");
});

// --- 5.2 Missing credentials ----------------------------------------------

test("write tools fail with the missing-variable message and issue no request", async (t) => {
  const { h, stub } = await setup(t);

  for (const tool of WRITE_TOOLS) {
    const { json, isError } = await withCleanEnv({}, () =>
      h.callJson(tool.name, tool.args)
    );
    assert.equal(isError, true, `${tool.name} did not flag missing credentials`);
    assert.equal(json.status, null);
    assert.match(json.error, /CSVBOX_API_KEY/);
  }

  assert.deepEqual(stub.requests, [], "a request was attempted without credentials");
});

test("import-read tools fail with the missing-variable message and issue no request", async (t) => {
  const { h, stub } = await setup(t);

  for (const tool of [...READ_TOOLS, ...IMPORT_WRITE_TOOLS]) {
    const { json, isError } = await withCleanEnv({}, () =>
      h.callJson(tool.name, tool.args)
    );
    assert.equal(isError, true, `${tool.name} did not flag missing credentials`);
    assert.equal(json.status, null);
    assert.match(json.error, /CSVBOX_API_KEY/);
  }

  assert.deepEqual(stub.requests, [], "a request was attempted without credentials");
});

// --- 5.3 submit_file argument guards --------------------------------------

test("submit_file refuses both, neither, and an unnamed upload", async (t) => {
  const { h, stub } = await setup(t);

  const both = await withCleanEnv(CREDS, () =>
    h.callJson("submit_file", {
      sheet_license_key: "lic",
      public_file_url: "https://x.test/a.csv",
      file_base64: Buffer.from("a,b").toString("base64"),
      file_name: "a.csv",
    })
  );
  assert.equal(both.isError, true);
  assert.match(both.json.error, /exactly one/);

  const neither = await withCleanEnv(CREDS, () =>
    h.callJson("submit_file", { sheet_license_key: "lic" })
  );
  assert.equal(neither.isError, true);
  assert.match(neither.json.error, /exactly one/);

  const unnamed = await withCleanEnv(CREDS, () =>
    h.callJson("submit_file", {
      sheet_license_key: "lic",
      file_base64: Buffer.from("a,b").toString("base64"),
    })
  );
  assert.equal(unnamed.isError, true);
  assert.match(unnamed.json.error, /file_name is required/);

  assert.deepEqual(stub.requests, [], "a guard failure still issued a request");
});

// --- 5.4 submit_file payload assembly -------------------------------------

test("a URL submission sends only the fields that were supplied", async (t) => {
  const { h, stub } = await setup(t);

  await withCleanEnv(CREDS, () =>
    h.callJson("submit_file", {
      sheet_license_key: "lic",
      public_file_url: "https://x.test/a.csv",
    })
  );

  assert.deepEqual(JSON.parse(stub.last().data), {
    import: { sheet_license_key: "lic", public_file_url: "https://x.test/a.csv" },
  });
});

test("optional submission fields appear only when supplied", async (t) => {
  const { h, stub } = await setup(t);

  await withCleanEnv(CREDS, () =>
    h.callJson("submit_file", {
      sheet_license_key: "lic",
      public_file_url: "https://x.test/a.csv",
      file_sheet_name: "Sheet2",
      user: { user_id: "u1" },
      options: { has_header: 1, max_rows: 500 },
      dynamic_columns: [{ column_name: "extra" }],
    })
  );

  const sent = JSON.parse(stub.last().data).import;
  assert.deepEqual(sent, {
    sheet_license_key: "lic",
    file_sheet_name: "Sheet2",
    user: { user_id: "u1" },
    options: { has_header: 1, max_rows: 500 },
    dynamic_columns: [{ column_name: "extra" }],
    public_file_url: "https://x.test/a.csv",
  });
});

test("a base64 submission reaches the client as multipart form data", async (t) => {
  const { h, stub } = await setup(t);
  const content = "id,name\n1,Ada\n";

  await withCleanEnv(CREDS, () =>
    h.callJson("submit_file", {
      sheet_license_key: "lic",
      file_base64: Buffer.from(content).toString("base64"),
      file_name: "people.csv",
    })
  );

  const body = stub.last().data;
  assert.ok(body instanceof FormData, "upload body is not FormData");
  assert.equal(
    body.get("import"),
    JSON.stringify({ sheet_license_key: "lic" })
  );

  const file = body.get("file");
  assert.ok(file instanceof Blob, "file part is not a Blob");
  assert.equal(await (file as File).text(), content);
  assert.equal((file as File).name, "people.csv");
});

// --- 5.5 generate_import_code ---------------------------------------------

test("every framework template is emitted and an unknown one is rejected", async (t) => {
  const { h } = await setup(t);

  for (const framework of [
    "vanilla-js",
    "react",
    "vuejs2",
    "vuejs3",
    "angular",
    "angular2",
  ]) {
    const result = await h.callRaw("generate_import_code", { framework });
    assert.equal(result.isError, false, `${framework} was flagged an error`);
    assert.ok(result.text.length > 0, `${framework} returned nothing`);
    assert.match(result.text, /YOUR_SHEET_LICENSE_KEY/);
    assert.match(result.text, new RegExp(`Framework: ${framework}`));
  }

  // The enum is enforced at the schema boundary, so the handler never runs.
  await assertInvalidArgs(
    h,
    "generate_import_code",
    { framework: "svelte" },
    /invalid_enum_value/
  );
});

// --- 5.6 validate_schema --------------------------------------------------

test("validate_schema flags invalid sheets and passes valid ones", async (t) => {
  const { h } = await setup(t);

  const ok = await h.callJson("validate_schema", { sheet: baseSheet });
  assert.equal(ok.isError, false);
  assert.equal(ok.json.valid, true);
  assert.deepEqual(ok.json.errors, []);

  const bad = await h.callJson("validate_schema", {
    sheet: { sheet_columns: [{ column_name: "a" }] },
  });
  assert.equal(bad.isError, true);
  assert.equal(bad.json.valid, false);
  assert.ok(bad.json.errors.length > 0);
});

test("the mode argument changes the verdict for an empty collection", async (t) => {
  const { h } = await setup(t);
  const sheet = { ...baseSheet, virtual_columns: [] };

  const put = await h.callJson("validate_schema", { sheet, mode: "put" });
  assert.equal(put.json.valid, false);
  assert.ok(put.json.errors.some((e: string) => e.includes("virtual_columns")));

  const patch = await h.callJson("validate_schema", { sheet, mode: "patch" });
  assert.equal(patch.json.valid, true);
  assert.ok(patch.json.warnings.some((w: string) => w.includes("virtual_columns")));

  const create = await h.callJson("validate_schema", { sheet });
  assert.equal(create.json.valid, true);
});

test("an unknown mode is rejected at the schema boundary", async (t) => {
  const { h } = await setup(t);
  await assertInvalidArgs(
    h,
    "validate_schema",
    { sheet: baseSheet, mode: "delete" },
    /invalid_enum_value/
  );
});

// --- 5.7 Generation tools without a provider ------------------------------

test("generation tools without a provider name their MCP prompt and issue no request", async (t) => {
  const { h, stub } = await setup(t);

  const sheetJson = await withCleanEnv({}, () =>
    h.callJson("generate_sheet_json", { prompt: "customer importer" })
  );
  assert.equal(sheetJson.isError, true);
  assert.equal(sheetJson.json.reason, "NO_LLM_PROVIDER");
  assert.match(sheetJson.json.message, /create_csvbox_sheet/);

  const functions = await withCleanEnv({}, () =>
    h.callJson("generate_sheet_functions", { prompt: "trim whitespace" })
  );
  assert.equal(functions.isError, true);
  assert.equal(functions.json.reason, "NO_LLM_PROVIDER");
  assert.match(functions.json.message, /csvbox_sheet_functions/);

  const importer = await withCleanEnv({}, () =>
    h.callJson("create_importer_from_prompt", { prompt: "customer importer" })
  );
  assert.equal(importer.isError, true);
  assert.equal(importer.json.reason, "NO_LLM_PROVIDER");
  assert.equal(importer.json.api_response, null);

  assert.deepEqual(stub.requests, [], "a generation tool called the API");
});

// --- 5.8 Schema enforcement at the boundary -------------------------------

test("missing and wrong-typed arguments are refused before any handler runs", async (t) => {
  const { h, stub } = await setup(t);

  // Missing required argument.
  await assertInvalidArgs(h, "create_sheet", {}, /invalid_type/);
  await assertInvalidArgs(
    h,
    "update_sheet",
    { sheet: baseSheet },
    /sheet_license_key/
  );

  // Wrong type where the schema is specific.
  await assertInvalidArgs(
    h,
    "create_sheet",
    { sheet: "not an object" },
    /"expected": "object"/
  );
  await assertInvalidArgs(
    h,
    "generate_sheet_json",
    { prompt: 42 },
    /"expected": "string"/
  );

  // Empty string violates the documented min length.
  await assertInvalidArgs(h, "generate_sheet_json", { prompt: "" }, /too_small/);

  assert.deepEqual(stub.requests, [], "a refused call still reached the API");
});
