import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * The re-submission procedure, held as a constant so the prompt and its test
 * assert the same text.
 *
 * This prompt used to exist because `retry_import` refused widget-created
 * imports outright: the widget ingest path never persisted the `retry_payload`
 * an in-place relaunch needed, so re-submitting the stored raw file was the
 * only route. The backend no longer has that restriction — it reconstructs the
 * missing payload, and retry is gated on the stored file rather than on origin,
 * so a widget import is relaunched in place like any other.
 *
 * What remains is the genuinely different outcome: a retry relaunches the
 * ORIGINAL import and leaves one row, while this path creates a SECOND import.
 * That is sometimes what you want — to keep the failed import's history, or to
 * send a corrected file — so the workflow stays, reframed as the alternative it
 * now is rather than the only option.
 *
 * The steps are ordered because step 4 is a stop condition: a model that skips
 * the raw-file check calls `submit_file` with an empty URL and turns a clear
 * "this import is past retention" into a confusing validation error.
 */
export const RECOVERY_WORKFLOW = `# Re-submit a failed CSVBox import as a new import

An import created through the embed widget CAN be retried in place — call
\`retry_import\` on it directly. The old restriction, where the API answered 422
for anything that did not come from the REST File API, is gone: retry is gated
on whether the import's stored raw file is still retained, not on where the
import came from.

Use this workflow when you specifically want a SECOND import rather than a
relaunch of the original: to keep the failed import's own status and history
intact, or to send a corrected file in its place. If you just want the import to
run again, call \`retry_import\` and stop reading — it is cheaper, it leaves one
import row instead of two, and it works for every origin.

Follow these steps in order.

1. Call \`get_import\` with the slug below. Everything else reads from its
   response.

2. Check \`status\`. Only \`failed\` or \`partial\` is worth acting on. An
   \`ongoing\` import has not finished, a \`success\` import has nothing to fix,
   and a \`cancelled\` one was stopped deliberately — report the status and stop.
   \`upload_via\` (\`File API\`, \`MCP\`, \`Importer\`, or \`Embed Code\`) no
   longer decides anything here: every one of them is retryable in place, so it
   tells you where the import came from and nothing about what you can do to it.

3. Read the raw-file URL (\`raw_file_url\`) from the response.

4. If \`raw_file_url\` is null, STOP. The stored file has passed its retention
   window — 31 days from \`created_at\` in the current CSVBox deployment — and
   has been purged. The import can then be neither retried in place nor
   re-submitted: the same missing file blocks both. Report that plainly, with
   the import's \`created_at\`, and do not call \`submit_file\`.
   If the response carries no raw-file field at all, the deployment does not
   expose one yet: report that the file's location is not available from the API
   and stop. Never derive, presign, or guess a storage URL from the import's
   id, file name, or any other field — the URL comes from the API or not at all.

5. Otherwise call \`submit_file\` with:
   - \`public_file_url\`: the \`raw_file_url\` value, unchanged.
   - \`sheet_license_key\`: \`sheet.sheet_license_key\` from step 1, unless the
     caller supplied an override below.
   - \`options\`: \`{ has_header: 1, auto_map: true }\` (see the note below).
   Do not pass \`file_sheet_name\`, and do not download the file and pass it as
   \`file_base64\` — CSVBox fetches the URL itself.

6. Report the new import's \`importer_license_key\`, and say plainly that this
   is a second import rather than a resumed one: a destination that is not
   itself idempotent can now hold duplicate records for any row the original
   import had already delivered. The original import keeps its own failed status
   and is not altered by this.

Prefer \`retry_import\` on the original slug whenever a relaunch would do. It is
one call instead of two, it leaves a single import row, and it works for a
widget-created import exactly as it does for an API one.

## What the stored file actually is

It is a normalized CSV of the import's mapped rows, not a byte copy of what the
customer uploaded. Three consequences:

- \`file_sheet_name\` is meaningless. A multi-tab spreadsheet was already
  reduced to the rows of the one sheet that was imported.
- The columns are the sheet's own mapped columns, so \`auto_map\` lines up by
  name when a header row is present.
- The header row is present only if the original upload had one, and the import
  payload does not say which case it was. \`has_header: 1\` is the right default.
  If the new import comes back one row short, or its first data row was read as
  a header, or a header row was imported as data, re-submit once with
  \`options: { has_header: 0 }\` instead.`;

export function registerRecoverWidgetImport(server: McpServer): void {
  server.registerPrompt(
    "recover_widget_import",
    {
      title: "Recover a Failed CSVBox Import",
      description:
        "Re-submit a failed import's stored raw file as a SECOND import, instead of relaunching the original in place. Use it when the failed import's own history must stay intact, or when a corrected file is going in its place — otherwise prefer retry_import, which now works for every origin including the embed widget and leaves one import row instead of two. Reads the import, takes its stored raw file, and submits it with submit_file; covers the retention window that makes both routes impossible. Returns guidance for the host LLM; no server-side API key required.",
      argsSchema: {
        slug: z
          .string()
          .describe("The failed import's slug (importer_license_key)."),
        sheet_license_key: z
          .string()
          .optional()
          .describe(
            "Only to re-target a different sheet. Omit it and the workflow reads the original import's own sheet.sheet_license_key, which is what recovery normally wants."
          ),
      },
    },
    ({ slug, sheet_license_key }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `${RECOVERY_WORKFLOW}\n\n## This import\n\nSlug: ${slug}\n` +
              (sheet_license_key
                ? `Re-submit into sheet ${sheet_license_key} instead of the import's own sheet.\n`
                : ""),
          },
        },
      ],
    })
  );
}
