import { AGENT_SPEEDS, type AgentSpeed, type Effort } from "@dispatch/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import { CLI_AGENT_TYPES } from "../../agent-type-settings.js";
import { describeAgentModelCatalog } from "../agent-models.js";
import { toToolError } from "./tool-error.js";

export type LaunchAgentResult = {
  personaType?: "task" | "review";
  warnings?: string[];
  agentId: string;
  name: string;
  /** Set when a template arg was left empty. */
  note?: string;
};

export type LaunchAgentInput = {
  name: string;
  prompt: string;
  type?: string;
  model?: string | null;
  effort?: Effort | null;
  speed?: AgentSpeed | null;
  useWorktree?: boolean;
  createNewBranch?: boolean;
  baseBranch?: string;
  worktreeBranch?: string;
  fullAccess?: boolean;
  templateId?: string;
  templateArgs?: Record<string, string>;
  cwd?: string;
  /** A project from list_projects, launched into as the UI's project choice. */
  projectId?: string;
  runner?: string;
  child?: boolean;
  /**
   * A persona slug: the new agent runs with that persona's instructions
   * and `prompt` as its briefing, delivered with the first message.
   * `list_personas` names the available ones.
   */
  persona?: string;
};

export type AgentLaunchToolsContext = {
  agentId: string;
  listLaunchRunners?: () => Promise<unknown>;
  listLaunchProjects?: () => Promise<unknown>;
  launchAgent?: (
    agentId: string,
    input: LaunchAgentInput
  ) => Promise<LaunchAgentResult>;
};

export function registerAgentLaunchTools(
  server: McpServer,
  allowed: Set<string>,
  context: AgentLaunchToolsContext
): void {
  if (allowed.has("list_runners") && context.listLaunchRunners) {
    server.registerTool(
      "list_runners",
      {
        description:
          "List runner IDs, status, active agent counts, and cached reported load and capabilities for launch_agent.",
        inputSchema: {},
      },
      async () => {
        try {
          const runners = await context.listLaunchRunners!();
          return {
            content: [{ type: "text" as const, text: JSON.stringify(runners) }],
          };
        } catch (error) {
          return toToolError(error);
        }
      }
    );
  }
  if (allowed.has("list_projects") && context.listLaunchProjects) {
    server.registerTool(
      "list_projects",
      {
        description:
          "List project ids, names, and each project's repository URL or folder, for launch_agent projectId.",
        inputSchema: {},
      },
      async () => {
        try {
          const projects = await context.listLaunchProjects!();
          return {
            content: [
              { type: "text" as const, text: JSON.stringify(projects) },
            ],
          };
        } catch (error) {
          return toToolError(error);
        }
      }
    );
  }
  if (!allowed.has("launch_agent") || !context.launchAgent) return;

  const agentId = context.agentId;
  const launchAgent = context.launchAgent;

  server.registerTool(
    "launch_agent",
    {
      description:
        "Launch a new agent to work on a task. Choose a runner from list_runners. Call get_usage first and launch on the type it suggests: " +
        "quotas are per provider login, so a type near its limit stalls every agent on it. The new agent runs independently " +
        "— it owns a home stream: coordinate with post using agentHome and to set to its id, and list_agents to check status. " +
        "By default the new agent is your child and appears under your card in the sidebar; " +
        "pass child: false to launch it as its own top-level agent instead. " +
        "Pass projectId (from list_projects) to launch into a project as the UI does. " +
        "A child's files are readable here via ownerAgentId on list_files, " +
        "and it can read yours the same way — neither side needs to relay file paths. " +
        "Pass persona (a slug from list_personas) to launch it as that persona — a reviewer, a QA tester, whatever the persona defines — " +
        "with prompt as its briefing; a reviewer persona posts one review block back to you when done. " +
        "Dispatch delivers that review as a new prompt, so do not poll list_agents or keep this turn open just to wait for it.",
      inputSchema: {
        persona: z
          .string()
          .optional()
          .describe(
            "Persona slug from list_personas. Task personas add instructions to a normal launch with all usual options. Review personas launch a reviewer child in your workspace; prompt is its review briefing."
          ),
        name: z
          .string()
          .min(1)
          .max(100)
          .describe("Display name for the new agent."),
        prompt: z
          .string()
          .min(1)
          .max(100000)
          .describe(
            "Initial prompt describing what the agent should do. With templateId: if exactly one template argument lacks both an explicit templateArgs value and an inline default, and every templateArgs key was recognized, this text fills it; otherwise this text is appended after the rendered template prompt."
          ),
        type: z
          .enum(CLI_AGENT_TYPES)
          .optional()
          .describe(
            "Agent type. Defaults to the template’s type when supplied, otherwise the launching agent’s type. " +
              "Pass the type get_usage suggests when it names one."
          ),
        model: z
          .string()
          .nullable()
          .optional()
          .describe(
            "Model id for the new agent, matching its type. Omit to use the template model when the runtime matches, otherwise the CLI default. Null explicitly selects the CLI default. " +
              describeAgentModelCatalog()
          ),
        effort: z
          .string()
          .min(1)
          .max(128)
          .nullable()
          .optional()
          .describe(
            "Reasoning effort: an engine-reported level. Explicit value overrides template, then CLI default; null selects the CLI default. Template effort is inherited only when type and model are unchanged. Never inherits parent effort."
          ),
        speed: z
          .enum(AGENT_SPEEDS)
          .nullable()
          .optional()
          .describe(
            "Response speed: standard (default), fast (supported Claude/Codex models; costs extra quota), or ultrafast (supported Codex models only). New agents always start at standard speed unless set here; never inherits CLI config or parent speed. Rejected when unsupported by the engine or model."
          ),
        useWorktree: z
          .boolean()
          .optional()
          .describe(
            "Create a new git worktree for the agent. Default: the template's setting when templateId is given, otherwise true for repository-only projects or a named new branch, and false when sharing the parent's worktree."
          ),
        createNewBranch: z
          .boolean()
          .optional()
          .describe(
            "Create a new branch for the worktree. Default: true when creating a worktree without a template; with a template, follows its worktree setting. Set false to check out baseBranch itself."
          ),
        baseBranch: z
          .string()
          .optional()
          .describe(
            "Branch to base the worktree on (e.g. main, origin/main, or origin/feature/x). An origin/ prefix is normalized to the local branch name. Defaults to the template's base branch when templateId is given."
          ),
        worktreeBranch: z
          .string()
          .optional()
          .describe(
            "Name for a new worktree branch. Requires a worktree and createNewBranch not false. Defaults to the template's branch name when templateId is given."
          ),
        fullAccess: z
          .boolean()
          .optional()
          .describe(
            "Run the agent with full tool access (no permission prompts). Defaults to the template’s setting when supplied, otherwise the parent’s setting. Cannot exceed the parent’s permissions."
          ),
        templateId: z
          .string()
          .optional()
          .describe(
            "Template to apply to the new agent. The agent gets the template's own prompt with its args filled in. Worktree settings (useWorktree/createNewBranch/baseBranch/worktreeBranch) fill in whatever you don't pass explicitly; type, model, effort, fullAccess, and cwd use explicit parameters first, then template defaults. Effort never inherits from the launching agent. Cannot be combined with a review persona; launch that persona separately."
          ),
        templateArgs: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            "Values for the template's args, keyed by arg name. Call get_template first — its `promptArgs` field lists them. Explicit templateArgs override inline defaults, including empty values for optional arguments. Omitted args use inline defaults; optional args without defaults render empty. Required values must be nonblank, and nonempty values must match any declared options. Free text fills exactly one remaining arg without an explicit value or default; an unrecognized key suppresses that shortcut."
          ),
        runner: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Runner ID from list_runners (including local); omitted keeps the existing parent/template placement."
          ),
        cwd: z
          .string()
          .optional()
          .describe(
            "Working directory for the new agent. Defaults to the template’s directory when supplied, otherwise the parent’s working directory. Project template directories cannot be overridden."
          ),
        projectId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Project from list_projects to launch into, as the UI does: a fresh checkout of its repository, or its folder. Not with cwd. A child stays in its parent's project; pass child: false to launch into another project."
          ),
        child: z
          .boolean()
          .optional()
          .describe(
            "Whether the new agent is your child (default true). A child appears as a sub agent row under your card. " +
              "Pass false to launch it as an independent top-level agent — the same template/default rules apply to its working directory, " +
              "type, and access level, and you can still message and archive it, but it is not part of your lineage. " +
              "For ordinary/task agents, a child caller must use child: false. Review personas and owner reviews use the caller checkout, appear beside the caller under its parent, and report to the caller."
          ),
      },
    },
    async (args) => {
      try {
        // Forward only supported fields, including when invoked by a stale
        // client with extra options the schema no longer exposes.
        const fields = [
          "name",
          "prompt",
          "type",
          "model",
          "effort",
          "speed",
          "useWorktree",
          "createNewBranch",
          "baseBranch",
          "worktreeBranch",
          "fullAccess",
          "templateId",
          "templateArgs",
          "cwd",
          "projectId",
          "runner",
          "child",
          "persona",
        ] as const satisfies readonly (keyof LaunchAgentInput)[];
        const input = Object.fromEntries(
          fields
            .filter((key) => args[key] !== undefined)
            .map((key) => [key, args[key]])
        ) as LaunchAgentInput;

        const result = await launchAgent(agentId, input);
        const text = `Launched agent "${result.name}" (${result.agentId}).`;
        const reviewHandoff =
          args.persona && (result.personaType ?? "review") === "review"
            ? " Dispatch will send you a new prompt when this persona posts its result. After launching any other intended reviewers and finishing independent work, end this turn; do not poll list_agents, sleep, or wait here for the result. Work through any review findings when that prompt arrives."
            : "";
        return {
          content: [
            {
              type: "text",
              text: `${text}${reviewHandoff}${result.note ? ` ${result.note}` : ""}${result.warnings?.length ? ` ${result.warnings.join(" ")}` : ""}`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return toToolError(error);
      }
    }
  );
}
