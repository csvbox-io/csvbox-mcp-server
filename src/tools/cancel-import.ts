import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cancelImport } from "../services/csvbox-api.js";
import { errorResult, respondWithApi } from "./support/tool-result.js";
import {
  IDEMPOTENCY_KEY_CONSTRAINT,
  idempotencyKeyProblem,
} from "./support/idempotency-key.js";

const inputShape = {
  slug: z
    .string()
    .trim()
    .min(1)
    .describe("The import's slug (importer_license_key)."),
  confirm: z
    .boolean()
    .describe(
      "Must be true to actually cancel. The API refuses with 422 otherwise and changes nothing. Not defaulted: the caller has to state the intent."
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      "Preview the outcome without cancelling. Returns the import as it would look, with dry_run: true on the payload. Still requires confirm."
    ),
  idempotency_key: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      `Optional replay guard, sent as the Idempotency-Key header. Any unique string you choose (a UUID is the usual pick), one per action you intend to perform — nothing issues it. ${IDEMPOTENCY_KEY_CONSTRAINT} Re-sending the same key with the same arguments after a timeout or dropped connection replays the original response instead of running the cancel a second time. Scoped per API key and endpoint, and kept for 24 hours. Reusing a key with different arguments returns 409, as does reusing one while the first request is still running. Only successful calls are remembered, so a 422 does not burn the key — but a dry run succeeds and therefore does: use a fresh key for the real cancel. Omit it and the call is treated as a fresh action.`
    ),
};

export function registerCancelImport(server: McpServer): void {
  server.registerTool(
    "cancel_import",
    {
      title: "Cancel CSVBox Import",
      description:
        "Mark a non-terminal CSVBox import as cancelled via POST /1.1/import/{slug}/cancel, so it stops being reported as ongoing. Input: { slug, confirm, dry_run?, idempotency_key? }. This changes the reported status only — it does NOT interrupt processing that may still be running, and rows already delivered to destinations are not rolled back. Irreversible once applied. Only an import whose status is 'ongoing' can be cancelled, and a single chunk of a split import cannot be cancelled on its own (the 422 names the parent's slug). Call get_import first to check the status, or pass dry_run: true to preview.",
      inputSchema: inputShape,
      annotations: {
        readOnlyHint: false,
        // Cancelling an already-cancelled import has no further effect — the
        // second call is refused as already-terminal.
        idempotentHint: true,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async ({ slug, confirm, dry_run, idempotency_key }) => {
      // Same reasoning as retry_import: see support/idempotency-key.ts.
      if (idempotency_key !== undefined) {
        const problem = idempotencyKeyProblem(idempotency_key);
        if (problem) return errorResult(problem);
      }

      return respondWithApi(() =>
        cancelImport(
          slug,
          dry_run === undefined ? { confirm } : { confirm, dry_run },
          idempotency_key
        )
      );
    }
  );
}
