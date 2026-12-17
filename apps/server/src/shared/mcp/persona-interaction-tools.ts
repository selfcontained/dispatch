import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import {
  appendBuiltInPersonas,
  BUILT_IN_PERSONA_SUMMARIES,
  GENERIC_REVIEW_PERSONA_SLUG,
} from "../../personas/built-in.js";
import { supportsPersonaType } from "../../personas/loader.js";
import {
  getPersonaTemplate,
  PERSONA_TEMPLATES,
  upsertCheckoutPersona,
  validateCheckoutPersonas,
  type PersonaFiles,
} from "../../personas/authoring.js";
import { describeAgentModelCatalog } from "../agent-models.js";
import { CLI_AGENT_TYPES, type CliAgentType } from "../agent-types.js";
import type { McpRequestContext } from "./server.js";
import { jsonText } from "./response.js";
import { toToolError } from "./tool-error.js";

// A persona launch runs an AI CLI, so it takes the shared CLI subset. Aliased
// rather than re-exported directly because both names are already part of this
// module's surface (server.ts imports the type).
export const LAUNCH_PERSONA_AGENT_TYPES = CLI_AGENT_TYPES;
export type LaunchPersonaAgentType = CliAgentType;

export type PersonaInteractionCallbacks = {
  agentId: string;
  parentAgentId?: string | null;
  worktreeRoot?: string | null;
  repoRoot?: string | null;
  /**
   * The caller's checkout through its runner. When present, authoring reads
   * and writes there instead of at a root on this machine.
   */
  personaFiles?: PersonaFiles;
  /** The caller's runner serves `checkout.write`. */
  personaWrites?: boolean;
  listSessionPersonas?: boolean;
  listPersonas?: McpRequestContext["listPersonas"];
  launchOwnerReviews?: McpRequestContext["launchOwnerReviews"];
};

type PersonaSummary = {
  slug: string;
  name: string;
  description: string;
  type?: "review" | "task";
};

export async function resolvePersonaList(
  listPersonas: NonNullable<McpRequestContext["listPersonas"]>,
  worktreeRoot?: string | null,
  repoRoot?: string | null,
  warnings: string[] = []
): Promise<PersonaSummary[]> {
  async function read(root: string): Promise<PersonaSummary[]> {
    try {
      const result = await listPersonas(root);
      if (Array.isArray(result)) return result;
      warnings.push(...result.warnings);
      return result.personas;
    } catch {
      warnings.push(
        "Could not load repository personas. Run persona_validate to diagnose the configuration."
      );
      return [];
    }
  }
  // The server returns the effective workspace + shared catalog list. Do not
  // merge the main checkout again: its stale files would resurrect old personas.
  const root = worktreeRoot ?? repoRoot;
  return appendBuiltInPersonas(
    root ? await read(root) : [],
    BUILT_IN_PERSONA_SUMMARIES
  );
}

export function registerPersonaInteractionTools(
  server: McpServer,
  allowed: Set<string>,
  callbacks: PersonaInteractionCallbacks
): void {
  const { agentId } = callbacks;

  const { personaFiles } = callbacks;
  // Production checkout contexts supply these callbacks for every runner.
  // A root alone carries no authority to write an arbitrary checkout path.
  const upsert =
    personaFiles && callbacks.personaWrites === true
      ? (input: Parameters<typeof upsertCheckoutPersona>[1]) =>
          upsertCheckoutPersona(personaFiles, input)
      : null;
  const validate = personaFiles
    ? () => validateCheckoutPersonas(personaFiles)
    : null;

  if (allowed.has("persona_templates")) {
    server.registerTool(
      "persona_templates",
      {
        description:
          "Return concise examples and exact authoring fields for repository-specific review personas. Use these as a starting point, then create a tailored persona with persona_upsert.",
        inputSchema: {},
      },
      async () => ({
        content: [
          {
            type: "text",
            text: jsonText({ templates: PERSONA_TEMPLATES }),
          },
        ],
        structuredContent: { templates: PERSONA_TEMPLATES },
      })
    );
  }

  if (allowed.has("persona_upsert") && upsert) {
    server.registerTool(
      "persona_upsert",
      {
        description:
          "Create or update a repository persona in .agents/personas/. Provide repo-specific instructions; optionally start from a short built-in template. This writes only in the current workspace.",
        inputSchema: {
          slug: z.string().min(1).max(80),
          template: z
            .string()
            .optional()
            .describe("Optional template ID returned by persona_templates."),
          name: z.string().max(200).optional(),
          description: z.string().max(500).optional(),
          instructions: z.string().max(20_000).optional(),
          type: z
            .enum(["review", "task"])
            .optional()
            .describe(
              "Review personas report findings; task personas are available on normal launches, templates and jobs. New files default to task; updates preserve the existing type when omitted."
            ),
        },
      },
      async (args) => {
        try {
          const template = args.template
            ? getPersonaTemplate(args.template)
            : undefined;
          if (args.template && !template)
            throw new Error(
              `Unknown persona template: ${args.template}. Call persona_templates for available IDs.`
            );
          const name = args.name ?? template?.name;
          const description = args.description ?? template?.personaDescription;
          const instructions = args.instructions ?? template?.instructions;
          if (!name || !description || !instructions)
            throw new Error(
              "name, description, and instructions are required unless supplied by a template."
            );
          const result = await upsert({
            slug: args.slug,
            name,
            description,
            instructions,
            type: args.type ?? template?.type,
          });
          return {
            content: [
              {
                type: "text",
                text: `${result.created ? "Created" : "Updated"} ${result.path}.`,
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

  if (allowed.has("persona_validate") && validate) {
    server.registerTool(
      "persona_validate",
      {
        description:
          "Validate persona files in the current workspace. Reports required metadata and instruction errors without modifying files.",
        inputSchema: {},
      },
      async () => {
        try {
          const personas = await validate();
          const valid = personas.every((persona) => persona.valid);
          const warnings = personas.flatMap((persona) =>
            persona.warnings.map((warning) => `${persona.slug}: ${warning}`)
          );
          const summary =
            personas.length === 0
              ? "No persona files found."
              : valid
                ? `All ${personas.length} persona file(s) are valid.`
                : `${personas.filter((persona) => !persona.valid).length} invalid persona file(s) found.`;
          return {
            content: [
              {
                type: "text",
                text: [
                  summary,
                  ...warnings.map((warning) => `Warning: ${warning}`),
                ].join("\n"),
              },
            ],
            structuredContent: { valid, personas },
          };
        } catch (error) {
          return toToolError(error);
        }
      }
    );
  }

  // ── list_personas ────────────────────────────────────────────────
  if (allowed.has("list_personas") && callbacks.listPersonas) {
    const listPersonas = callbacks.listPersonas;
    const { worktreeRoot, repoRoot } = callbacks;

    server.registerTool(
      "list_personas",
      {
        description:
          "List available personas with slug, name, description and type (review or task). Optionally filter by type. Pass the slug as persona to launch_agent; the persona type determines whether it launches as a reviewer or a normal agent.",
        inputSchema: { type: z.enum(["task", "review"]).optional() },
      },
      async (args) => {
        try {
          const warnings: string[] = [];
          const available = await resolvePersonaList(
            listPersonas,
            callbacks.listSessionPersonas ? agentId : worktreeRoot,
            repoRoot,
            warnings
          );
          const personas = available
            .filter((p) => !args.type || supportsPersonaType(p, args.type))
            .map((p) => ({ ...p, type: p.type ?? "review" }));
          return {
            content: [
              {
                type: "text",
                text: jsonText({
                  personas,
                  ...(warnings.length ? { warnings } : {}),
                }),
              },
            ],
            structuredContent: {
              personas,
              ...(warnings.length ? { warnings } : {}),
            },
          };
        } catch (error) {
          return toToolError(error);
        }
      }
    );
  }
  if (allowed.has("launch_owner_reviews") && callbacks.launchOwnerReviews) {
    const launchOwnerReviews = callbacks.launchOwnerReviews;
    server.registerTool(
      "launch_owner_reviews",
      {
        description:
          "Launch all code owner reviewers selected by .agents/owners.json for committed, uncommitted, and untracked changes in your workspace. Every matching rule contributes owners; each persona launches once with your context and its matched paths. Returns selected owners, uncovered files, launched agents, and failures. Optionally supply personas to rerun only owners from the resolved plan; omission launches all owners. Partial selection does not satisfy whole-change review coverage. Use dryRun to preview routing without launching. After launching, end the turn; reviewers post their review blocks to you automatically.",
        inputSchema: {
          context: z
            .string()
            .min(1)
            .max(80_000)
            .describe(
              "Change briefing: what changed, decisions, concerns, and what is out of scope."
            ),
          agentType: z.enum(LAUNCH_PERSONA_AGENT_TYPES).optional(),
          effort: z
            .string()
            .min(1)
            .max(128)
            .nullable()
            .optional()
            .describe(
              "Launch reasoning effort: an engine-reported level; null inherits the CLI default."
            ),
          model: z
            .string()
            .optional()
            .describe(
              "Optional reviewer model; omit to use the normal reviewer default."
            ),
          personas: z
            .array(z.string().min(1))
            .min(1)
            .optional()
            .describe(
              "Optional subset of resolved owner persona slugs. Omit to launch all owners."
            ),
          base: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe(
              "Explicit comparison base branch. Otherwise prefer the open PR base, then the launch base."
            ),
          dryRun: z
            .boolean()
            .default(false)
            .describe(
              "Preview owners and uncovered files without launching reviewers."
            ),
        },
      },
      async (args) => {
        try {
          const result = await launchOwnerReviews(agentId, args);
          const warnings = result.launched.flatMap((owner) =>
            (owner.warnings ?? []).map(
              (warning) => `${owner.persona}: ${warning}`
            )
          );
          const status = args.dryRun
            ? `Selected ${result.owners.length} code owner reviewer(s); no reviewers launched.`
            : `Launched ${result.launched.length} code owner reviewer(s); ${result.failures.length} launch failure(s).`;
          return {
            content: [
              {
                type: "text",
                text: `${status}${result.omittedOwners?.length ? ` ${result.omittedOwners.length} owner(s) omitted; this partial rerun does not establish whole-change review coverage.` : ""} ${result.uncoveredFiles.length} file(s) lack an explicit owner.${warnings.length ? `\n${warnings.join("\n")}` : ""}${result.launched.length ? "\nEnd this turn after launching all reviewers. Do not poll or wait; Dispatch will deliver each posted review automatically." : ""}`,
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
}
