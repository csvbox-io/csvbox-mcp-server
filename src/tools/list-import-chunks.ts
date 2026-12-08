import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { listImportChunks } from "../services/csvbox-api.js";
import { respondWithApi } from "./support/tool-result.js";
import {
  MAX_PAGE_SIZE,
  paginationShape,
  toQuery,
} from "./support/pagination.js";

const inputShape = {
  slug: z
    .string()
    .trim()
    .min(1)
    .describe("The master import's slug (importer_license_key)."),
  // Same 100 as the import listing — the chunks endpoint shares MAX_PER_PAGE.
  ...paginationShape(MAX_PAGE_SIZE),
};

export function registerListImportChunks(server: McpServer): void {
  server.registerTool(
    "list_import_chunks",
    {
      title: "List CSVBox Import Chunks",
      description:
        "List the chunks of a split import via GET /1.1/import/{slug}/chunks. Input: { slug, page?, per_page?, params? }. Check the master import's chunk_count first — a zero means there is nothing to list. Returns the paginated API response ({ data, links, meta }).",
      inputSchema: inputShape,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        // See the note in list-imports.ts.
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ slug, ...pagination }) =>
      respondWithApi(() => listImportChunks(slug, toQuery(pagination, MAX_PAGE_SIZE)), {
        compact: true,
      })
  );
}
