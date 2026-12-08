import { readdirSync, readFileSync } from 'node:fs';
import { test, expect } from './support/fixtures';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/index.js';

/**
 * Anti-drift guard: every tool and prompt the built server registers must be
 * exercised by a spec in this directory.
 *
 * `tool-discovery.spec.ts` already pins the NAME list against the server, so a
 * new tool cannot go unlisted. It cannot catch a new tool going untested,
 * which is the gap that let seven import tools ship with unit coverage only.
 * This closes it by reading the inventory from the server and requiring a
 * named spec file for each entry.
 *
 * Deliberately a mapping rather than a filename convention: three tools are
 * covered by a matrix spec whose name does not match the tool, and silently
 * accepting "some file mentions this string" would pass on a comment.
 */
const COVERED_BY: Record<string, string> = {
  create_sheet: 'create-sheet-tool.spec.ts',
  update_sheet: 'update-sheet-tool.spec.ts',
  patch_sheet: 'patch-sheet-tool.spec.ts',
  generate_sheet_json: 'generate-sheet-json-tool.spec.ts',
  create_importer_from_prompt: 'create-importer-from-prompt-tool.spec.ts',
  generate_import_code: 'generate-import-code-tool.spec.ts',
  generate_sheet_functions: 'generate-sheet-functions-tool.spec.ts',
  validate_schema: 'validate-schema-tool.spec.ts',
  submit_file: 'submit-file-tool.spec.ts',
  list_imports: 'list-imports-tool.spec.ts',
  get_import: 'get-import-tool.spec.ts',
  list_import_chunks: 'list-import-chunks-tool.spec.ts',
  list_import_errors: 'list-import-errors-tool.spec.ts',
  retry_import: 'retry-import-tool.spec.ts',
  cancel_import: 'cancel-import-tool.spec.ts',
  get_account_usage: 'get-account-usage-tool.spec.ts',
};

const PROMPTS_COVERED_BY: Record<string, string> = {
  create_csvbox_sheet: 'create-csvbox-sheet-prompt.spec.ts',
  csvbox_sheet_functions: 'csvbox-sheet-functions-prompt.spec.ts',
  recover_widget_import: 'recover-widget-import-prompt.spec.ts',
};

/** The tool titles each spec file is expected to drive, by `selectTool`. */
function specFiles(): Map<string, string> {
  const dir = new URL('.', import.meta.url);
  const files = new Map<string, string>();
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.spec.ts')) {
      files.set(name, readFileSync(new URL(name, dir), 'utf8'));
    }
  }
  return files;
}

/**
 * The hermetic suite must never be able to reach a real backend.
 *
 * Asserted rather than assumed, because the mechanism is easy to break by
 * accident and silent when broken: MCP Inspector does not forward its own
 * environment to the stdio child, so the base URL and the credentials only
 * reach the server through `-e` flags. Drop one and `dotenv/config` in
 * `src/index.ts` fills the gap from the repo's real `.env` — which has
 * already caused a real, billed LLM call once (see the note in
 * `playwright.config.ts`).
 *
 * A text assertion on the config is crude, but it catches exactly the edit
 * that would reintroduce that: removing a pin.
 */
test('the hermetic config pins every outbound base URL at loopback', () => {
  const config = readFileSync(new URL('../playwright.config.ts', import.meta.url), 'utf8');

  for (const pin of [
    '-e CSVBOX_API_BASE_URL=${MOCK_CSVBOX_URL}',
    '-e ANTHROPIC_BASE_URL=${MOCK_LLM_URL}',
  ]) {
    expect(
      config.includes(pin),
      `playwright.config.ts no longer pins ${pin} — the spawned server can reach the real API`
    ).toBe(true);
  }

  // And those two constants must be loopback, not a hostname that could
  // resolve anywhere.
  for (const url of ['MOCK_CSVBOX_URL', 'MOCK_LLM_URL']) {
    const match = config.match(new RegExp(`${url} = '([^']+)'`));
    expect(match, `${url} is no longer a literal in the config`).toBeTruthy();
    expect(match![1]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  }

  // The zero-credential instance must keep its empty `--cwd`, or dotenv finds
  // the repo's real `.env` and the "no credentials" tests pass with real keys.
  expect(config).toContain('--cwd ${NO_ENV_CWD}');
});

test('every registered tool and prompt is claimed by a spec that drives it', async () => {
  const server = createServer();
  const client = new Client({ name: 'coverage-guard', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const files = specFiles();
    const tools = (await client.listTools()).tools;
    const prompts = (await client.listPrompts()).prompts;

    for (const tool of tools) {
      const file = COVERED_BY[tool.name];
      expect(
        file,
        `tool "${tool.name}" is registered but no spec claims it. Add one and list it in COVERED_BY.`
      ).toBeTruthy();

      const content = files.get(file);
      expect(content, `${file} does not exist, but is claimed to cover ${tool.name}`).toBeTruthy();

      // The spec must actually select the tool by the title the server
      // advertises, so a renamed title fails here rather than at run time.
      const title = tool.title ?? tool.name;
      expect(
        content!.includes(title),
        `${file} never selects "${title}" — a rename or a stale claim`
      ).toBe(true);
    }

    for (const prompt of prompts) {
      const file = PROMPTS_COVERED_BY[prompt.name];
      expect(
        file,
        `prompt "${prompt.name}" is registered but no spec claims it`
      ).toBeTruthy();
      const content = files.get(file);
      expect(content, `${file} does not exist, but is claimed to cover ${prompt.name}`).toBeTruthy();
      const title = prompt.title ?? prompt.name;
      expect(
        content!.includes(title),
        `${file} never selects "${title}" — a rename or a stale claim`
      ).toBe(true);
    }

    // The reverse direction: a claim for a tool that no longer exists is dead
    // weight that would quietly stop meaning anything.
    const registered = new Set(tools.map((tool) => tool.name));
    for (const name of Object.keys(COVERED_BY)) {
      expect(registered.has(name), `COVERED_BY claims "${name}", which is not registered`).toBe(
        true
      );
    }
  } finally {
    await client.close();
    await server.close();
  }
});
