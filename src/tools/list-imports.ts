import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { listImports } from "../services/csvbox-api.js";
import { respondWithApi } from "./support/tool-result.js";
import {
  MAX_PAGE_SIZE,
  paginationShape,
  toQuery,
} from "./support/pagination.js";

/**
 * Declaring the arguments means the SDK validates `params.arguments` against
 * this shape, which rejects a `tools/call` that omits the field entirely with
 * `-32602`. That is upstream behavior and not fixable from here: the only way
 * to accept a bare call is to wrap the schema, which makes the SDK advertise
 * no `properties` at all and leaves pagination invisible to the model. Hosts
 * send `arguments: {}` in practice, so discoverability is the better trade.
 */
// 100 is what GET /1.1/import honors (ImportApiController::MAX_PER_PAGE).
const inputShape = paginationShape(MAX_PAGE_SIZE);

export function registerListImports(server: McpServer): void {
  server.registerTool(
    "list_imports",
    {
      title: "List CSVBox Imports",
      description:
        "List CSVBox imports via GET /1.1/import. Input: { page?, per_page?, params? }. Returns the paginated API response ({ data, links, meta }).",
      inputSchema: inputShape,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        // Declared even though it is only meaningful alongside
        // readOnlyHint: false — the protocol default is true, so a client
        // reading this hint without checking readOnlyHint first would
        // otherwise gate a plain read behind a destructive-action prompt.
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (input) =>
      respondWithApi(() => listImports(toQuery(input, MAX_PAGE_SIZE)), {
        compact: true,
        untrustedFields: [
          "data.data[].file_name — named by whoever uploaded the file",
          "data.data[].user — supplied by the embedding application or the submitter",
        ],
      })
  );
}
