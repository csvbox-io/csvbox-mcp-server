import { test, expect } from './support/fixtures';
import { connectAndOpenTools } from './support/connect';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/index.js';

const EXPECTED_TOOLS = [
  'Create CSVBox Sheet',
  'Update (Replace) CSVBox Sheet',
  'Patch CSVBox Sheet',
  'Generate CSVBox Sheet JSON',
  'Create Importer From Prompt',
  'Generate CSVBox Integration Code',
  'Generate CSVBox Sheet Functions',
  'Validate CSVBox Schema',
  'Submit File via CSVBox REST File API',
  'List CSVBox Imports',
  'Get CSVBox Import',
  'List CSVBox Import Chunks',
  'List CSVBox Import Errors',
  'Retry CSVBox Import',
  'Cancel CSVBox Import',
  'Get CSVBox Account Usage',
];

const EXPECTED_PROMPTS = [
  'Create CSVBox Sheet',
  'Author CSVBox Sheet Functions',
  'Recover a Failed CSVBox Import',
];

test('lists every registered tool and prompt through the Inspector UI', async ({ page }) => {
  await connectAndOpenTools(page);

  for (const name of EXPECTED_TOOLS) {
    await expect(page.getByRole('button', { name })).toBeVisible();
  }

  const tabs = page.getByRole('radiogroup').first();
  await tabs.getByText('Prompts', { exact: true }).click();
  // The Tools panel unmounts asynchronously after the tab switch; wait for it
  // to be gone so its tool buttons can't ambiguously match a prompt lookup.
  await expect(page.getByRole('heading', { name: 'Tools', level: 3 })).toHaveCount(0);

  for (const name of EXPECTED_PROMPTS) {
    await expect(page.getByRole('button', { name })).toBeVisible();
  }
});

/**
 * The UI assertions above are presence-only — they cannot fail when a tool is
 * ADDED to the server and never listed here, which is exactly how this list
 * fell five tools behind. This pins the list against the built server the
 * Inspector is actually running (`dist/index.js`, already a prerequisite of
 * the e2e run), so a new or renamed tool fails here until the list is updated.
 */
test('the expected-tool list matches every tool the built server registers', async () => {
  const server = createServer();
  const client = new Client({ name: 'tool-discovery-crosscheck', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const titles = (await client.listTools()).tools
      .map((tool) => tool.title ?? tool.name)
      .sort();
    expect(titles).toEqual([...EXPECTED_TOOLS].sort());

    // Same reasoning, same blind spot: EXPECTED_PROMPTS is presence-only too,
    // so a prompt added to the server and never listed here would pass
    // unnoticed exactly as five tools once did.
    const promptTitles = (await client.listPrompts()).prompts
      .map((prompt) => prompt.title ?? prompt.name)
      .sort();
    expect(promptTitles).toEqual([...EXPECTED_PROMPTS].sort());
  } finally {
    await client.close();
    await server.close();
  }
});
