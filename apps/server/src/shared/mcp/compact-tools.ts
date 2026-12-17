import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/**
 * Compact `tools/list` for engines with a small tool budget.
 *
 * Antigravity loads every MCP tool up front into one 20,000-token budget that
 * it shares with skills, workflows and subagents, and when the total is over
 * it silently evicts the largest tools first (google-antigravity/
 * antigravity-cli#1530). Dispatch's full listing is about 100 KB, so `post`,
 * `launch_agent` and `update` were the first to go.
 *
 * For those engines the listing keeps every tool, every parameter name, type,
 * required list, enum and const, but drops the annotations that only document
 * or bound a value, and swaps each tool description for one short line that
 * names the skill holding the detail. Only the listing changes: calls are
 * still validated against the full registered schemas, so limits the model no
 * longer sees come back as ordinary validation errors.
 */

/** Engines whose sessions get the compact listing. */
export function usesCompactToolList(type: string | null | undefined): boolean {
  return type === "antigravity";
}

/**
 * One line per built-in tool. Rules that used to live in long descriptions
 * are in the Dispatch plugin's skills, which each line names. A built-in tool
 * missing here falls back to its full description, and the compact-tools test
 * fails, so a new tool cannot silently arrive with a long one.
 */
export const COMPACT_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  // Stream and messaging
  post: "Post to a stream: text, attachments, question, form, review, checklist. Read the communicate skill first.",
  // data is untyped in the schema and the plugin skills may be missing, so
  // this one line carries the whole payload outline. Exempt from the
  // one-liner length cap in the compact-tools test.
  post_visualization:
    "Post a metric, chart or group (attach files after with update). " +
    "metric data: {version:1,title,unit,dataKind:measured|estimated|synthetic,value:number|null}. " +
    "chart data: same version/title/unit/dataKind + type:bar|line|area|scatter|heatmap|histogram|waterfall|interval|bullet|timeline,xLabel," +
    "series:[{id,label,color:cyan|pink|lime|orange|purple|yellow}],points:[{label,values:[one per series]}] (waterfall values are deltas). " +
    "group data: {version:1,items:[{kind:metric|chart,data}]}. More rules: visualize skill.",
  open_preview:
    "Open (and post) a live preview of your dev server on a runner port. See the sharing skill.",
  close_preview: "Close one of your previews by previewId.",
  update:
    "Revise your block, or set state on one sent to you (resolve finding, tick item, close ask). See the communicate skill.",
  react:
    "Add or remove (remove: true) an emoji reaction on someone else's block by its id.",
  get_message:
    "Read one message by id, or a share_message snapshot by share id. Follow nextOffset for more.",
  get_thread:
    "Read a thread root and a page of replies (max 10); id can be a message or finding.",
  get_conversation_context:
    "Show your home, current and source locations and activeTurnId. Read-only.",
  get_review:
    "Read a review's findings and their states. Omit id for the latest addressed to you. Don't poll.",
  share_message:
    "Forward an exact message snapshot to another active agent in your project.",
  notify:
    "Alert the user: in Dispatch if active, else Slack. urgent forces Slack. Does not post or answer asks.",
  request_secret:
    "Ask the user for a secret; you get a file path. Use it as \"$(cat '<path>')\"; never print it.",
  delete_secret: "Delete a request_secret file once you no longer need it.",
  schedule_message:
    "Schedule a message to yourself, once or recurring (needs end criteria and a count or expiry).",
  list_scheduled_messages:
    "List your scheduled messages and their delivery status.",
  cancel_scheduled_message:
    "Stop a scheduled message; set completed when its purpose is met.",

  // Session and files
  rename_session: "Set this session's display name to its topic.",
  set_workspace:
    "Tell Dispatch you moved to another directory or worktree; omit path to return.",
  list_files:
    "List files shared by you, or by your parent or a direct child via ownerAgentId. See the sharing skill.",
  delete_file: "Permanently delete one of your shared files by fileName.",
  login_link:
    "Create a single-use browser login link for this Dispatch account (expires in 60s).",

  // Agents
  list_runners:
    "List available runners and their status before choosing launch_agent runner.",
  list_projects: "List project ids, names and repositories or folders.",
  list_agents:
    "List agents with ids, names, statuses and lineage (parentAgentId, relation).",
  launch_agent:
    "Launch an agent (child by default) or persona. Check get_usage first for type and model ids. Read the subagents skill.",
  archive_agent:
    "Archive an agent you launched, or yourself (last action). Irreversible; children go with it.",
  list_personas:
    "List review and task personas; pass a slug as launch_agent's persona.",
  launch_owner_reviews:
    "Launch the code-owner reviewers for your workspace's changes (dryRun to preview). See the review-workflow skill.",
  persona_templates:
    "Show persona authoring fields and examples. See the personas skill.",
  persona_upsert:
    "Create or update a persona in .agents/personas/. See the personas skill.",
  persona_validate:
    "Validate persona files in the workspace without changing them.",
  get_pull_request_risk:
    "Read a PR's cached risk assessment by agentId and PR URL. Not a merge approval.",

  // Personalities
  list_personalities:
    "List saved personalities and the active one. See the personalities skill.",
  create_personality:
    "Create a personality (not made active). See the personalities skill.",
  update_personality: "Change a personality's name or prompt.",
  delete_personality: "Delete a personality; clears it if active.",
  set_active_personality:
    "Make a personality active for agents launched from now on.",
  clear_active_personality:
    "Clear the active personality for agents launched from now on.",

  // Usage
  get_usage:
    "Check usage and model ids per agent type before launch_agent; use suggestedType and a model rated ok.",
  usage_watch:
    "Get a message when a provider's remaining usage % crosses a threshold instead of polling.",
  usage_watch_list: "List your usage watches.",
  usage_unwatch: "Remove one of your usage watches by id.",
  redeem_codex_reset:
    "Spend a shared Codex reset credit. Irreversible: only with the user's explicit authorization.",
  get_feedback_summary:
    "Summarize recurring review-finding patterns; pass group for its top findings.",

  // Brain
  brain_get_object:
    "Read a brain object by collection and name. See the brain skill.",
  brain_store_object:
    "Create (no expectedRevision) or update (with it) a brain object. See the brain skill.",
  brain_list_objects:
    "List brain objects by collection, prefix or update time (values truncated).",
  brain_delete_object: "Delete a brain object by collection and name.",
  brain_list_push:
    "Append items to a brain list; maxItems rolls off the oldest.",
  brain_list_remove:
    "Remove one item from a brain list by index or field match.",
  brain_list_get: "Read a brain list's items (long strings truncated).",
  brain_get_list_item: "Read one brain list item in full by index.",
  brain_list_set: "Replace one brain list item by index.",
  brain_list_delete: "Delete a brain list and all its items.",
  brain_append_event:
    "Append an event to the brain's event log. See the brain skill.",
  brain_query_events:
    "Query brain events by collection, kind, subject, tags or time (values truncated).",
  brain_get_event: "Read one brain event in full by id.",
  brain_delete_events:
    "Permanently delete brain events by ids or by a collection filter. Run with dryRun first.",

  // Tasks
  task_list:
    "List your project board's tasks (filters, fields, ids). Read the tasks skill.",
  task_get:
    "Read one task in full: column, body, links, goals, agents, activity.",
  task_create:
    "Create a task on your board; a column's automation may launch an agent. See the tasks skill.",
  task_update:
    "Update a task: move column, assign self, append links, archive. See the tasks skill.",
  task_column_update: "Set or remove a board column's trigger by column key.",
  task_goal_add: "Append verifiable goals to a task.",
  task_goal_update: "Rename, complete, reopen or retire a task's goals by id.",
  task_comment: "Post on a task's conversation; to addresses an agent on it.",
  task_watch: "Watch a task's activity without taking it.",
  task_unwatch: "Stop watching a task.",
  task_board_watch: "Watch all activity on your project's board.",
  task_board_unwatch: "Stop watching your project's board.",

  // Jobs and templates
  list_jobs: "List jobs for a directory (default: yours). See the jobs skill.",
  get_job: "Read one job by id or name.",
  create_job: "Create a scheduled job. Read the jobs skill first.",
  update_job:
    "Change a job by jobId; pass only fields to change. See the jobs skill.",
  delete_job: "Delete a job by jobId (fails while it is running).",
  run_job: "Start a job run now; returns run and agent ids.",
  list_templates:
    "List launch templates for a directory. See the templates skill.",
  get_template: "Read one template by id or name, including its promptArgs.",
  create_template: "Create a launch template. Read the templates skill first.",
  update_template:
    "Change a template; pass only fields to change. See the templates skill.",
  delete_template: "Delete a template (fails if a job uses it).",

  // Job runs
  job_complete:
    "Finish this job run as succeeded with its structured report. See the jobs skill.",
  job_failed:
    "Finish this job run as failed with its structured report. See the jobs skill.",
  job_needs_input: "Pause this job run until a human answers.",
  job_log: "Record structured progress for this job run.",
};

// Keywords that only document or bound a value. The server still enforces the
// bounds; the model learns them from a validation error instead.
const DROPPED_KEYWORDS = new Set([
  "$schema",
  "$comment",
  "title",
  "description",
  "examples",
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
]);

// Keywords whose value maps a user-chosen name (a property called
// "description" or "title", say) to a schema. Their keys are data and must
// survive; only the schemas under them are compacted.
const SCHEMA_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

// Keywords whose value is literal data rather than a schema.
const LITERAL_KEYWORDS = new Set(["enum", "const", "required", "default"]);

/** Strip documentation and bounds from a JSON Schema, keeping its shape. */
export function compactJsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(compactJsonSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (DROPPED_KEYWORDS.has(key)) continue;
    // `false` only forbids extra keys (the server still does); a schema here
    // types a record's values and is kept.
    if (key === "additionalProperties" && typeof value === "boolean") continue;
    if (LITERAL_KEYWORDS.has(key)) {
      out[key] = value;
    } else if (SCHEMA_MAPS.has(key) && value && typeof value === "object") {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [
          name,
          compactJsonSchema(sub),
        ])
      );
    } else {
      out[key] = compactJsonSchema(value);
    }
  }
  return out;
}

type ListedTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  [key: string]: unknown;
};

/** Compact one `tools/list` result. Unknown (repo) tools keep their text. */
export function compactToolList<T extends { tools: ListedTool[] }>(
  result: T
): T {
  return {
    ...result,
    tools: result.tools.map((tool) => {
      const compact: ListedTool = {
        ...tool,
        description: COMPACT_TOOL_DESCRIPTIONS[tool.name] ?? tool.description,
        inputSchema: compactJsonSchema(tool.inputSchema),
      };
      if (tool.outputSchema !== undefined)
        compact.outputSchema = compactJsonSchema(tool.outputSchema);
      return compact;
    }),
  };
}

/**
 * Make `server` answer `tools/list` with the compact listing. Install before
 * any tool is registered: the SDK sets its list handler on the first
 * registration. Tool calls are untouched.
 */
export function serveCompactToolList(server: McpServer): void {
  type Handler = (request: unknown, extra: unknown) => unknown;
  type SetHandler = (schema: unknown, handler: Handler) => void;
  const setHandler = server.server.setRequestHandler.bind(
    server.server
  ) as SetHandler;
  const wrapped: SetHandler = (schema, handler) =>
    setHandler(
      schema,
      schema === ListToolsRequestSchema
        ? async (request, extra) =>
            compactToolList(
              (await handler(request, extra)) as { tools: ListedTool[] }
            )
        : handler
    );
  server.server.setRequestHandler =
    wrapped as typeof server.server.setRequestHandler;
}
