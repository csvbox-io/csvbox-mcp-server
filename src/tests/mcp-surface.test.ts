/**
 * The MCP surface a host actually sees: the tool and prompt inventory, the
 * input schemas advertised for each tool, and the properties of `createServer()`
 * itself (no credentials, no I/O, independent instances, no transport on import).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { createServer } from "../index.js";
import { VERSION } from "../version.js";
import { connectHarness } from "./support/mcp-harness.js";
import { createHttpStub } from "./support/http-stub.js";
import { withCleanEnv } from "./support/env.js";
import { baseSheet } from "./support/fixtures.js";
import { SHEET_SYSTEM_PROMPT } from "../prompts/sheet-system-prompt.js";
import { FUNCTIONS_SYSTEM_PROMPT } from "../prompts/functions-system-prompt.js";
import { RECOVERY_WORKFLOW } from "../prompts/recover-widget-import.js";

const TOOL_NAMES = [
  "cancel_import",
  "create_importer_from_prompt",
  "create_sheet",
  "generate_import_code",
  "generate_sheet_functions",
  "generate_sheet_json",
  "get_account_usage",
  "get_import",
  "list_import_chunks",
  "list_import_errors",
  "list_imports",
  "patch_sheet",
  "retry_import",
  "submit_file",
  "update_sheet",
  "validate_schema",
];

const PROMPT_NAMES = [
  "create_csvbox_sheet",
  "csvbox_sheet_functions",
  "recover_widget_import",
];

/** Documented arguments per tool, and which of them are required. */
const TOOL_ARGS: Record<string, { all: string[]; required: string[] }> = {
  create_sheet: { all: ["sheet"], required: ["sheet"] },
  update_sheet: {
    all: ["sheet_license_key", "sheet"],
    required: ["sheet_license_key", "sheet"],
  },
  patch_sheet: {
    all: ["sheet_license_key", "changes"],
    required: ["sheet_license_key", "changes"],
  },
  generate_sheet_json: { all: ["prompt"], required: ["prompt"] },
  create_importer_from_prompt: { all: ["prompt"], required: ["prompt"] },
  generate_import_code: { all: ["framework"], required: ["framework"] },
  generate_sheet_functions: { all: ["prompt", "sheet"], required: ["prompt"] },
  validate_schema: { all: ["sheet", "mode"], required: ["sheet"] },
  submit_file: {
    all: [
      "sheet_license_key",
      "public_file_url",
      "file_base64",
      "file_name",
      "file_sheet_name",
      "user",
      "options",
      "dynamic_columns",
    ],
    required: ["sheet_license_key"],
  },
  list_imports: { all: ["page", "per_page", "params"], required: [] },
  get_import: { all: ["slug"], required: ["slug"] },
  list_import_chunks: {
    all: ["slug", "page", "per_page", "params"],
    required: ["slug"],
  },
  list_import_errors: {
    all: ["slug", "page", "per_page", "params"],
    required: ["slug"],
  },
  retry_import: {
    all: ["slug", "confirm", "dry_run", "idempotency_key"],
    required: ["slug", "confirm"],
  },
  cancel_import: {
    all: ["slug", "confirm", "dry_run", "idempotency_key"],
    required: ["slug", "confirm"],
  },
  get_account_usage: { all: [], required: [] },
};

/** Import-write tools: mutating, so they must not advertise a read-only hint. */
const IMPORT_WRITE_TOOLS = ["retry_import", "cancel_import"];

/** Tools whose reads must be advertised as non-mutating. */
const READ_ONLY_TOOLS = [
  "list_imports",
  "get_import",
  "list_import_chunks",
  "list_import_errors",
  "get_account_usage",
];

/**
 * The capability annotations every tool must advertise.
 *
 * Exhaustive on purpose. A client that gates consent on these hints falls back
 * to the protocol defaults for a tool that declares none — and those defaults
 * are `destructiveHint: true`, `openWorldHint: true`, which describes
 * `validate_schema` (pure local computation) exactly as badly as it describes
 * `submit_file`. Declaring them is how the two become distinguishable.
 *
 * `openWorldHint: false` on the two local tools is the one entry no other test
 * could infer: it is the only signal that the tool reaches nothing at all.
 */
const TOOL_ANNOTATIONS: Record<
  string,
  {
    readOnlyHint: boolean;
    idempotentHint: boolean;
    destructiveHint: boolean;
    openWorldHint: boolean;
  }
> = {
  // Pure local computation — no network of any kind.
  validate_schema: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
  generate_import_code: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
  // Calls an LLM: reaches outside, writes nothing, and the same prompt can
  // return a different sheet twice.
  generate_sheet_json: {
    readOnlyHint: true,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  generate_sheet_functions: {
    readOnlyHint: true,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  // Creates a new sheet each call; destroys nothing.
  create_sheet: {
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  create_importer_from_prompt: {
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  // Overwrite prior sheet state that nothing in this server can recover —
  // there is no delete_sheet and no history endpoint — so both are
  // destructive, and sending the same body twice lands on the same state.
  update_sheet: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: true,
    openWorldHint: true,
  },
  patch_sheet: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: true,
    openWorldHint: true,
  },
  // Creates an import; destroys nothing. Two submissions are two imports.
  submit_file: {
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  // Import reads — already declared on this branch, pinned here so the whole
  // surface lives in one table.
  list_imports: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
  get_import: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
  list_import_chunks: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
  list_import_errors: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
  get_account_usage: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
  retry_import: {
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  cancel_import: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: true,
    openWorldHint: true,
  },
};

// --- 4.1 / 4.2 Inventory --------------------------------------------------

test("the server advertises exactly the sixteen documented tools", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const names = (await h.client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, TOOL_NAMES);
  assert.equal(new Set(names).size, names.length, "duplicate tool name");
});

test("the server advertises exactly the three documented prompts", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const names = (await h.client.listPrompts()).prompts.map((p) => p.name).sort();
  assert.deepEqual(names, PROMPT_NAMES);
  assert.equal(new Set(names).size, names.length, "duplicate prompt name");
});

// --- 4.3 Self-description -------------------------------------------------

test("every tool carries a description and a usable input schema", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const { tools } = await h.client.listTools();

  for (const tool of tools) {
    assert.ok(
      typeof tool.description === "string" && tool.description.length > 0,
      `${tool.name} has no description`
    );

    const schema = tool.inputSchema as {
      type?: string;
      properties?: Record<string, unknown>;
      required?: string[];
    };
    assert.equal(schema.type, "object", `${tool.name} schema is not an object`);

    const expected = TOOL_ARGS[tool.name];
    assert.ok(expected, `${tool.name} is not covered by TOOL_ARGS`);

    const advertised = Object.keys(schema.properties ?? {}).sort();
    assert.deepEqual(
      advertised,
      [...expected.all].sort(),
      `${tool.name} advertises unexpected arguments`
    );
    assert.deepEqual(
      [...(schema.required ?? [])].sort(),
      [...expected.required].sort(),
      `${tool.name} marks the wrong arguments required`
    );
  }
});

// --- 4.3b Read-only annotations -------------------------------------------

test("every tool declares its capability annotations", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const { tools } = await h.client.listTools();

  // Driven off the server's own inventory, never a hard-coded name list, so a
  // tool added later is swept in automatically and fails here until its
  // annotations are both declared and recorded in TOOL_ANNOTATIONS.
  for (const tool of tools) {
    const annotations = tool.annotations;
    assert.ok(annotations, `${tool.name} carries no annotations at all`);

    const expected = TOOL_ANNOTATIONS[tool.name];
    assert.ok(expected, `${tool.name} is not covered by TOOL_ANNOTATIONS`);

    for (const hint of [
      "readOnlyHint",
      "idempotentHint",
      "destructiveHint",
      "openWorldHint",
    ] as const) {
      assert.equal(
        annotations[hint],
        expected[hint],
        `${tool.name}.${hint} is ${annotations[hint]}, expected ${expected[hint]}`
      );
    }
  }

  assert.equal(
    tools.length,
    Object.keys(TOOL_ANNOTATIONS).length,
    "TOOL_ANNOTATIONS covers a different number of tools than the server registers"
  );
});

test("the two purely local tools are the only ones advertised as closed-world", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const { tools } = await h.client.listTools();
  const closedWorld = tools
    .filter((tool) => tool.annotations?.openWorldHint === false)
    .map((tool) => tool.name)
    .sort();

  // This is the claim a client acts on when deciding whether a tool can reach
  // anything, so the set is pinned exactly rather than spot-checked: a
  // network-calling tool that drifted into it would be advertised as inert.
  assert.deepEqual(closedWorld, ["generate_import_code", "validate_schema"]);
});

test("a tool claiming to be read-only issues no request when called", async (t) => {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });

  // The annotation is a promise about behavior, so it is checked against
  // behavior and not only read back off the inventory. Read-only here means
  // "changes nothing", which for these tools means no POST, PUT or PATCH —
  // a GET is a read and is expected.
  const readOnlyArgs: Record<string, Record<string, unknown>> = {
    validate_schema: { sheet: baseSheet },
    generate_import_code: { framework: "react" },
    generate_sheet_json: { prompt: "a sheet" },
    generate_sheet_functions: { prompt: "a function" },
    list_imports: {},
    get_import: { slug: "imp_1" },
    list_import_chunks: { slug: "imp_1" },
    list_import_errors: { slug: "imp_1" },
    get_account_usage: {},
  };

  const { tools } = await h.client.listTools();
  const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint === true);
  assert.ok(readOnly.length > 0, "no tool advertises itself as read-only");

  for (const tool of readOnly) {
    const args = readOnlyArgs[tool.name];
    assert.ok(args, `${tool.name} claims readOnlyHint but has no args here`);

    stub.script({ kind: "response", status: 200, data: {} });
    await withCleanEnv(
      { CSVBOX_API_KEY: "key-abc", CSVBOX_API_SECRET: "secret-xyz" },
      () => h.client.callTool({ name: tool.name, arguments: args })
    );

    const writes = stub.requests.filter((request) =>
      ["post", "put", "patch", "delete"].includes(
        (request.method ?? "get").toLowerCase()
      )
    );
    assert.deepEqual(
      writes.map((request) => `${request.method} ${request.url}`),
      [],
      `${tool.name} claims readOnlyHint but issued a write request`
    );
  }
});

test("the import-read tools advertise themselves as read-only", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const { tools } = await h.client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  for (const name of READ_ONLY_TOOLS) {
    const annotations = byName.get(name)?.annotations;
    assert.ok(annotations, `${name} carries no annotations`);
    assert.equal(annotations.readOnlyHint, true, `${name} is not readOnlyHint`);
    assert.equal(annotations.idempotentHint, true, `${name} is not idempotent`);
    assert.equal(annotations.openWorldHint, true, `${name} is not openWorld`);
  }

  // The mutating tools must not claim read-only, or the hint is worthless.
  for (const name of [
    "create_sheet",
    "update_sheet",
    "patch_sheet",
    "submit_file",
    ...IMPORT_WRITE_TOOLS,
  ]) {
    assert.notEqual(
      byName.get(name)?.annotations?.readOnlyHint,
      true,
      `${name} wrongly claims to be read-only`
    );
  }
});

test("cancel_import is the only import tool flagged destructive", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const { tools } = await h.client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  // A host that gates destructive calls behind confirmation reads this hint.
  // Cancelling cannot be undone, so it must carry it; retrying starts a fresh
  // attempt and must not, or every retry prompts for nothing.
  assert.equal(byName.get("cancel_import")?.annotations?.destructiveHint, true);
  assert.equal(byName.get("retry_import")?.annotations?.destructiveHint, false);

  // Retrying twice runs two attempts, so it cannot claim idempotence.
  assert.equal(byName.get("retry_import")?.annotations?.idempotentHint, false);
});

// --- 4.3c A no-argument tool is callable without an `arguments` field -----

test("get_account_usage is invokable when the call omits arguments entirely", async (t) => {
  const stub = createHttpStub();
  stub.install();
  const h = await connectHarness();
  t.after(async () => {
    await h.close();
    stub.restore();
  });

  // `params.arguments` is optional in the MCP spec. Declaring an empty
  // `inputSchema` used to make the SDK parse `undefined` against `z.object({})`
  // and answer -32602, so this tool could never be called by a client that
  // omits the field. Driving the request through the raw client protects the
  // fix — `callRaw` always sends `arguments`, so it cannot catch this.
  const result = await withCleanEnv(
    { CSVBOX_API_KEY: "k", CSVBOX_API_SECRET: "s" },
    () =>
      h.client.request(
        { method: "tools/call", params: { name: "get_account_usage" } },
        CallToolResultSchema
      )
  );

  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(stub.requests.length, 1, "the handler never ran");
  assert.equal(stub.last().url, "/1.1/account/usage");
});

// --- 4.4 No credentials, no I/O -------------------------------------------

test("constructing a server needs no credentials and issues no request", async (t) => {
  const stub = createHttpStub();
  stub.install();
  t.after(() => stub.restore());

  const writes: string[] = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: any, ...rest: any[]) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  t.after(() => {
    process.stdout.write = realWrite;
  });

  await withCleanEnv({}, async () => {
    const server = createServer();
    assert.ok(server, "createServer returned nothing");
    await server.close();
  });

  assert.deepEqual(stub.requests, [], "construction issued a request");
  assert.deepEqual(writes, [], "construction wrote to stdout");
});

// --- 4.5 Independent instances --------------------------------------------

test("two servers are independent and closing one leaves the other usable", async (t) => {
  const a = await connectHarness();
  const b = await connectHarness();
  t.after(() => b.close());

  assert.notEqual(a.server, b.server);
  await a.close();

  // b must still answer after a is gone.
  const names = (await b.client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, TOOL_NAMES);
});

// --- 4.6 Import does not start a server -----------------------------------

test("a freshly constructed server is not connected to anything", async () => {
  const server = createServer();
  assert.equal(server.isConnected(), false);
  await server.close();
});

test("importing the entry module starts no server", async () => {
  // Run in a child process: importing must not emit the startup notice, must
  // not hold the event loop open on stdin, and must expose createServer.
  const entry = pathToFileURL(
    fileURLToPath(new URL("../index.js", import.meta.url))
  ).href;

  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const m = await import(${JSON.stringify(entry)}); process.stdout.write(typeof m.createServer);`,
    ],
    { encoding: "utf8", timeout: 20_000 }
  );

  assert.equal(child.status, 0, `child exited ${child.status}: ${child.stderr}`);
  assert.equal(child.signal, null, "child had to be killed — it did not exit");
  assert.equal(child.stdout, "function");
  assert.doesNotMatch(
    child.stderr,
    /running on stdio/,
    "importing the module started a stdio server"
  );
});

test("executing the entry module does start a stdio server", async () => {
  // The other half of the guard: the binary path must still work.
  const entry = fileURLToPath(new URL("../index.js", import.meta.url));
  const child = spawnSync(process.execPath, [entry], {
    encoding: "utf8",
    input: "",
    timeout: 20_000,
  });

  assert.equal(child.status, 0, `binary exited ${child.status}`);
  assert.match(child.stderr, /csvbox-mcp-server running on stdio/);
  assert.equal(child.stdout, "", "the binary wrote non-protocol data to stdout");
});

// --- 4.7 Prompt round-trip ------------------------------------------------

test("the sheet prompt returns its system prompt plus the request", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const result = await h.client.getPrompt({
    name: "create_csvbox_sheet",
    arguments: { request: "employee importer with name and email" },
  });

  assert.equal(result.messages.length, 1);
  const text = String((result.messages[0].content as { text: string }).text);
  assert.ok(text.includes(SHEET_SYSTEM_PROMPT), "system prompt missing");
  assert.match(text, /employee importer with name and email/);
  assert.match(text, /validate_schema/);
  assert.match(text, /create_sheet/);
});

test("the functions prompt returns its system prompt, request and sheet", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const withSheet = await h.client.getPrompt({
    name: "csvbox_sheet_functions",
    arguments: { request: "trim whitespace", sheet: '{"title":"Customers"}' },
  });
  const withSheetText = String(
    (withSheet.messages[0].content as { text: string }).text
  );
  assert.ok(withSheetText.includes(FUNCTIONS_SYSTEM_PROMPT), "system prompt missing");
  assert.match(withSheetText, /trim whitespace/);
  assert.match(withSheetText, /\{"title":"Customers"\}/);
  assert.match(withSheetText, /patch_sheet/);
  assert.match(withSheetText, /never with `update_sheet`/);

  const withoutSheet = await h.client.getPrompt({
    name: "csvbox_sheet_functions",
    arguments: { request: "trim whitespace" },
  });
  const withoutSheetText = String(
    (withoutSheet.messages[0].content as { text: string }).text
  );
  assert.match(withoutSheetText, /Not supplied/);
  assert.match(withoutSheetText, /do not invent others/);
});

test("the recovery prompt carries the ordered workflow and its stop condition", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  const result = await h.client.getPrompt({
    name: "recover_widget_import",
    arguments: { slug: "imp_widget_1" },
  });

  assert.equal(result.messages.length, 1);
  const text = String((result.messages[0].content as { text: string }).text);
  assert.ok(text.includes(RECOVERY_WORKFLOW), "workflow text missing");
  assert.match(text, /imp_widget_1/);

  // Order is the contract: reading the import has to precede re-submitting it,
  // because the URL submit_file needs only exists in get_import's response.
  const readAt = text.indexOf("get_import");
  const submitAt = text.indexOf("submit_file");
  assert.ok(readAt >= 0 && submitAt > readAt, "get_import must precede submit_file");

  // The stop condition is the reason this is a prompt and not a description:
  // a model that skips it calls submit_file with an empty URL.
  assert.match(text, /If `raw_file_url` is null, STOP/);
  assert.match(text, /31 days/);
  // The workflow must steer toward an in-place retry, not away from it. It used
  // to say "Never call retry_import on the original widget slug", which was
  // right while the backend refused widget imports and is now the opposite of
  // the cheapest correct action.
  assert.match(text, /Prefer `retry_import` on the original slug/);
  assert.doesNotMatch(
    text,
    /Never call `retry_import`/,
    "the workflow forbids the in-place retry the backend now supports"
  );
  assert.match(text, /has_header: 1/);

  // Without the override argument the workflow must not name a second sheet.
  assert.ok(
    !/Re-submit into sheet/.test(text),
    "omitted sheet_license_key still produced a re-target instruction"
  );

  const retargeted = await h.client.getPrompt({
    name: "recover_widget_import",
    arguments: { slug: "imp_widget_1", sheet_license_key: "sheet_abc" },
  });
  assert.match(
    String((retargeted.messages[0].content as { text: string }).text),
    /Re-submit into sheet sheet_abc/
  );
});

// --- 4.9 Version identity -------------------------------------------------

test("the advertised server version is the one sent to CSVBox", async (t) => {
  const h = await connectHarness();
  t.after(() => h.close());

  // One source, two consumers. A client's advertised version and the version
  // CSVBox observes in x-csvbox-client-version must never disagree — otherwise
  // a support ticket quoting one cannot be matched against the other.
  assert.equal(h.client.getServerVersion()?.version, VERSION);
  assert.equal(h.client.getServerVersion()?.name, "csvbox-mcp-server");
});
