#!/usr/bin/env node
import "dotenv/config";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { VERSION } from "./version.js";

import { registerCreateSheet } from "./tools/create-sheet.js";
import { registerUpdateSheet } from "./tools/update-sheet.js";
import { registerPatchSheet } from "./tools/patch-sheet.js";
import { registerGenerateSheetJson } from "./tools/generate-sheet-json.js";
import { registerCreateImporterFromPrompt } from "./tools/create-importer-from-prompt.js";
import { registerGenerateImportCode } from "./tools/generate-import-code.js";
import { registerGenerateSheetFunctions } from "./tools/generate-sheet-functions.js";
import { registerValidateSchema } from "./tools/validate-schema.js";
import { registerSubmitFile } from "./tools/submit-file.js";
import { registerListImports } from "./tools/list-imports.js";
import { registerGetImport } from "./tools/get-import.js";
import { registerListImportChunks } from "./tools/list-import-chunks.js";
import { registerListImportErrors } from "./tools/list-import-errors.js";
import { registerRetryImport } from "./tools/retry-import.js";
import { registerCancelImport } from "./tools/cancel-import.js";
import { registerGetAccountUsage } from "./tools/get-account-usage.js";
import { registerCsvboxSheetPrompt } from "./prompts/csvbox-sheet-prompt.js";
import { registerCsvboxFunctionsPrompt } from "./prompts/csvbox-functions-prompt.js";
import { registerRecoverWidgetImport } from "./prompts/recover-widget-import.js";

/**
 * Build a fully registered server without attaching a transport.
 *
 * Registration reads no credentials and performs no I/O, so this is safe to
 * call in-process — tests drive it over an in-memory transport, and an
 * embedding host can connect it to a transport of its own. Each call returns
 * an independent instance.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "csvbox-mcp-server",
    version: VERSION,
  });

  // Register all 16 tools. The sheet resource still has no GET/LIST
  // endpoints (no get_sheet/list_sheet); the import resource does, via the
  // five import-read tools below, plus the two import-write tools.
  registerCreateSheet(server);
  registerUpdateSheet(server);
  registerPatchSheet(server);
  registerGenerateSheetJson(server);
  registerCreateImporterFromPrompt(server);
  registerGenerateImportCode(server);
  registerGenerateSheetFunctions(server);
  registerValidateSchema(server);
  registerSubmitFile(server);
  registerListImports(server);
  registerGetImport(server);
  registerListImportChunks(server);
  registerListImportErrors(server);
  registerRetryImport(server);
  registerCancelImport(server);
  registerGetAccountUsage(server);

  // MCP prompts — let host LLMs do the work with no server-side LLM key. The
  // first two generate; the third carries a procedure no single tool
  // description can hold, since recovery is four calls with a stop condition.
  registerCsvboxSheetPrompt(server);
  registerCsvboxFunctionsPrompt(server);
  registerRecoverWidgetImport(server);

  return server;
}

async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // stderr only — stdout is reserved for the MCP protocol stream.
  console.error("csvbox-mcp-server running on stdio");
}

/**
 * Only start a server when this file is the process entry point. Importing it
 * as a library (tests, embedders) must not connect a transport.
 */
const isMainModule =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  main().catch((err) => {
    console.error("Fatal error starting csvbox-mcp-server:", err);
    process.exit(1);
  });
}
