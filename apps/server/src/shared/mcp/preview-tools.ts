import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import type { PreviewService } from "../../previews/service.js";
import { jsonText } from "./response.js";
import { toToolError } from "./tool-error.js";

export type PreviewToolsContext = {
  agentId: string;
  previews?: Pick<PreviewService, "open" | "closeForAgent">;
};

const OPEN_PREVIEW_DESCRIPTION =
  "Open a live preview of a dev server your session runs on its runner (loopback HTTP/1.1 + WebSocket), proxied by Dispatch to the user's browser. " +
  "By default posts a preview card to your stream (normal post routing). Calling it again for the same port updates that preview's title/path in place and keeps its previewId; call it again after restarting your dev server, which re-checks the new server. a retry with the preview's latest requestId (default \"default\") reuses its card instead of posting — pass a new requestId to post a fresh card. " +
  'postToStream: false opens (or updates) without posting; attach it later with post({ attachments: [{ type: "preview", previewId }] }). ' +
  "Returns { previewId, title, port, path, openUrl, postId?, posted }; openUrl is a Dispatch route, never localhost. posted: false means no new card appeared here (reused, postToStream: false, or a concurrent call is still posting): to show it now, post the previewId or pass a new requestId. For external sites use a link attachment instead.";

const CLOSE_PREVIEW_DESCRIPTION =
  "Close one of your previews: its proxy and open tabs stop, its cards show closed. Reopening the port later gives a new previewId.";

export function registerPreviewTools(
  server: McpServer,
  allowed: ReadonlySet<string>,
  context: PreviewToolsContext
): void {
  const previews = context.previews;
  if (!previews) return;
  const agentId = context.agentId;

  if (allowed.has("open_preview"))
    server.registerTool(
      "open_preview",
      {
        description: OPEN_PREVIEW_DESCRIPTION,
        inputSchema: z.strictObject({
          port: z
            .int()
            .min(1)
            .max(65535)
            .describe("The dev server's port on your runner."),
          title: z
            .string()
            .min(1)
            .max(200)
            .describe("A useful name, e.g. 'Docs site'."),
          path: z
            .string()
            .max(2048)
            .optional()
            .describe("Start path, relative, beginning with / (default /)."),
          host: z
            .string()
            .max(64)
            .optional()
            .describe(
              "Loopback address the server listens on: 127.0.0.1 (default), ::1 or localhost."
            ),
          postToStream: z
            .boolean()
            .optional()
            .describe("Post a preview card (default true)."),
          requestId: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe(
              "Idempotency key for the auto-post; reuse it when retrying."
            ),
        }),
      },
      async (args) => {
        try {
          const result = await previews.open(agentId, args);
          return {
            content: [{ type: "text", text: jsonText(result) }],
            structuredContent: result,
          };
        } catch (error) {
          return toToolError(error);
        }
      }
    );

  if (allowed.has("close_preview"))
    server.registerTool(
      "close_preview",
      {
        description: CLOSE_PREVIEW_DESCRIPTION,
        inputSchema: z.strictObject({
          previewId: z.string().min(1).max(100),
        }),
      },
      async ({ previewId }) => {
        try {
          const preview = await previews.closeForAgent(agentId, previewId);
          const result = { previewId: preview.id, status: preview.status };
          return {
            content: [{ type: "text", text: jsonText(result) }],
            structuredContent: result,
          };
        } catch (error) {
          return toToolError(error);
        }
      }
    );
}
