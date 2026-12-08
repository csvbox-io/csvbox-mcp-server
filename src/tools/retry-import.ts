import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { retryImport } from "../services/csvbox-api.js";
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
      "Must be true to actually retry. The API refuses with 422 otherwise and changes nothing. Not defaulted: retrying can create duplicate records at a destination that is not itself idempotent, so the caller has to state the intent."
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      "Preview the outcome without retrying. Returns the import as it would look, with dry_run: true on the payload. Still requires confirm."
    ),
  idempotency_key: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      `Optional replay guard, sent as the Idempotency-Key header. Any unique string you choose (a UUID is the usual pick), one per action you intend to perform — nothing issues it. ${IDEMPOTENCY_KEY_CONSTRAINT} Re-sending the same key with the same arguments after a timeout or dropped connection replays the original response instead of running the retry a second time. Scoped per API key and endpoint, and kept for 24 hours. Reusing a key with different arguments returns 409, as does reusing one while the first request is still running. Only successful calls are remembered, so a 422 does not burn the key — but a dry run succeeds and therefore does: use a fresh key for the real retry. Omit it and the call is treated as a fresh action.`
    ),
};

export function registerRetryImport(server: McpServer): void {
  server.registerTool(
    "retry_import",
    {
      title: "Retry CSVBox Import",
      description:
        "Re-run a failed or partial CSVBox import via POST /1.1/import/{slug}/retry. Input: { slug, confirm, dry_run?, idempotency_key? }. Mutating — this starts a fresh attempt from the stored raw file and can create duplicate records at a destination that is not itself idempotent. An import qualifies when its status is 'failed' or 'partial' and its stored raw file is still retained. Where the import came from does NOT matter: one created through the embed widget is relaunched in place on exactly the same terms as a REST File API one, and is still reported as widget-originated afterwards. Check eligibility with get_import before calling — a non-null raw_file_url means there is a file to relaunch from, and null means retention has released it, which is the one condition that makes the API answer 422. A retry relaunches the ORIGINAL import, leaving one import row. If you instead want a separate import — to keep the failed one's history intact, or because you are supplying a corrected file — download raw_file_url and send it with submit_file; the recover_widget_import prompt walks that path. Call get_import first to check the status, or pass dry_run: true to preview.",
      inputSchema: inputShape,
      annotations: {
        readOnlyHint: false,
        // A second retry starts another attempt rather than collapsing into
        // the first, so this is not idempotent.
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ slug, confirm, dry_run, idempotency_key }) => {
      // Before any request: a key that cannot be sent as a header is a caller
      // error, and failing inside Node's header writer would report it without
      // naming the constraint. See support/idempotency-key.ts.
      if (idempotency_key !== undefined) {
        const problem = idempotencyKeyProblem(idempotency_key);
        if (problem) return errorResult(problem);
      }

      return respondWithApi(() =>
        retryImport(
          slug,
          dry_run === undefined ? { confirm } : { confirm, dry_run },
          idempotency_key
        )
      );
    }
  );
}
