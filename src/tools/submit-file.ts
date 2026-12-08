import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { submitFile } from "../services/csvbox-api.js";
import { errorResult } from "./support/tool-result.js";
import { publicFileUrlProblem } from "./support/public-url.js";
import {
  MAX_INLINE_UPLOAD_BYTES,
  readInlineUpload,
} from "./support/inline-upload.js";

const optionsShape = z
  .object({
    has_header: z.number().optional(),
    max_rows: z.number().optional(),
    auto_map: z.boolean().optional(),
  })
  .passthrough()
  .optional();

const inputShape = {
  sheet_license_key: z
    .string()
    .min(1)
    .describe("The license key of the sheet to import into."),
  public_file_url: z
    .string()
    .optional()
    .describe(
      "Public URL of the file to import. Must be an absolute http or https URL with no credentials in it (no user:password@host) — CSVBox fetches this URL from its own server, so anything else is refused here without a request. Mutually exclusive with file_base64."
    ),
  file_base64: z
    .string()
    .optional()
    .describe(
      `Base64-encoded file content for direct upload, standard alphabet, line breaks allowed. This is an MCP-transport-only encoding: the server decodes it into raw bytes and sends CSVBox a true multipart/form-data 'file' part, never a base64 string. Content that is not valid base64 is refused rather than decoded leniently, because a lenient decode submits a corrupt file instead of reporting an error. Decoded size must be at most ${MAX_INLINE_UPLOAD_BYTES} bytes (10 MiB); use public_file_url for anything larger. Mutually exclusive with public_file_url. Requires file_name.`
    ),
  file_name: z
    .string()
    .optional()
    .describe("File name for the direct upload. Required with file_base64."),
  file_sheet_name: z
    .string()
    .optional()
    .describe("Worksheet name to import, for multi-tab files."),
  user: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Custom user reference object attached to the import."),
  options: optionsShape.describe(
    "Import options: has_header (0/1), max_rows, auto_map."
  ),
  dynamic_columns: z
    .array(z.unknown())
    .optional()
    .describe("Dynamic column definitions with validators."),
};

export function registerSubmitFile(server: McpServer): void {
  server.registerTool(
    "submit_file",
    {
      title: "Submit File via CSVBox REST File API",
      description:
        "Submit a file for import via POST /1.1/file. Provide exactly one of public_file_url (JSON submission) or file_base64 + file_name (multipart direct upload — file_base64 is decoded server-side and sent to CSVBox as true binary multipart content, never as a base64 string). Input: { sheet_license_key, public_file_url? | (file_base64?, file_name?), file_sheet_name?, user?, options?, dynamic_columns? }. Returns the API response.",
      inputSchema: inputShape,
      annotations: {
        readOnlyHint: false,
        // Two submissions are two imports, and rows may already have reached a
        // destination by the time the second one runs.
        idempotentHint: false,
        // It adds an import; nothing existing is overwritten or removed.
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({
      sheet_license_key,
      public_file_url,
      file_base64,
      file_name,
      file_sheet_name,
      user,
      options,
      dynamic_columns,
    }) => {
      const hasUrl = public_file_url !== undefined;
      const hasUpload = file_base64 !== undefined;

      if (hasUrl && hasUpload) {
        return errorResult(
          "Provide exactly one of public_file_url or file_base64, not both."
        );
      }
      if (!hasUrl && !hasUpload) {
        return errorResult(
          "Provide exactly one of public_file_url or file_base64."
        );
      }
      if (hasUpload && !file_name) {
        return errorResult("file_name is required when using file_base64.");
      }

      // Both remaining guards refuse BEFORE a request is built, so a bad
      // argument costs no round trip and no import row.
      if (hasUrl) {
        // CSVBox fetches this URL server-side; see support/public-url.ts for
        // why the check here is syntactic and what the backend owns.
        const problem = publicFileUrlProblem(public_file_url!);
        if (problem) return errorResult(problem);
      }

      // Validate, size, then decode — the order matters, see
      // support/inline-upload.ts.
      let uploadContent: Buffer | undefined;
      if (hasUpload) {
        const read = readInlineUpload(file_base64!);
        if (!read.ok) return errorResult(read.error);
        uploadContent = read.upload.content;
      }

      const importFields: Record<string, unknown> = {
        sheet_license_key,
        ...(file_sheet_name !== undefined && { file_sheet_name }),
        ...(user !== undefined && { user }),
        ...(options !== undefined && { options }),
        ...(dynamic_columns !== undefined && { dynamic_columns }),
      };

      try {
        const result = hasUrl
          ? await submitFile({
              kind: "url",
              import: { ...importFields, public_file_url },
            })
          : await submitFile({
              kind: "upload",
              import: importFields,
              fileName: file_name!,
              fileContent: uploadContent!,
            });

        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: !result.ok,
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );
}
