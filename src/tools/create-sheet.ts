import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createSheet } from "../services/csvbox-api.js";

const inputShape = {
  sheet: z
    .record(z.string(), z.unknown())
    .describe("The full CSVBox sheet object to create."),
};

export function registerCreateSheet(server: McpServer): void {
  server.registerTool(
    "create_sheet",
    {
      title: "Create CSVBox Sheet",
      description:
        "Create a new CSVBox sheet via POST /1.1/sheet. Input: { sheet }. Returns the API response. The sheet needs a `title` and its columns go in `sheet_columns` (NOT `columns`), e.g. { title: \"Contacts\", sheet_columns: [{ column_name: \"email\", display_label: \"Email\", position: 1 }] }. Run validate_schema first.",
      inputSchema: inputShape,
    },
    async ({ sheet }) => {
      // The API ignores unknown keys, so a misnamed `columns` would create an empty sheet silently.
      if ("columns" in sheet && !("sheet_columns" in sheet)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: false, error: "Use `sheet_columns` for the columns, not `columns`. Nothing was created." },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
      try {
        const result = await createSheet(sheet);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: !result.ok,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: false, error: err instanceof Error ? err.message : String(err) },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
    }
  );
}
