import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getAccountUsage } from "../services/csvbox-api.js";
import { respondWithApi } from "./support/tool-result.js";

/**
 * No `inputSchema` is declared, deliberately.
 *
 * This tool takes no arguments, and `params.arguments` is optional in a
 * `tools/call` request. Declaring an empty shape (`inputSchema: {}`) makes the
 * SDK build `z.object({})` and parse `arguments` against it — which rejects
 * `undefined` with `-32602`, so a spec-compliant client that omits the field
 * could never invoke this tool. Omitting `inputSchema` makes the SDK skip
 * validation entirely and advertise an empty object schema, which is correct.
 */
export function registerGetAccountUsage(server: McpServer): void {
  server.registerTool(
    "get_account_usage",
    {
      title: "Get CSVBox Account Usage",
      description:
        "Fetch account usage via GET /1.1/account/usage. Input: none. Returns the API response.",
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        // See the note in list-imports.ts.
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async () => respondWithApi(() => getAccountUsage())
  );
}
