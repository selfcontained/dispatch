import "./setup-runner-identity.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  type PersonaInteractionCallbacks,
  registerPersonaInteractionTools,
  resolvePersonaList,
} from "../src/shared/mcp/persona-interaction-tools.js";
import {
  BUILT_IN_PERSONA_SUMMARIES,
  GENERIC_REVIEW_PERSONA_SLUG,
} from "../src/personas/built-in.js";

// ─── resolvePersonaList ───────────────────────────────────────────────────────

describe("resolvePersonaList", () => {
  const builtInSlugs = new Set(BUILT_IN_PERSONA_SUMMARIES.map((p) => p.slug));
  // Built-ins ride along on every listing; these cases assert the repo-defined
  // slice, and the built-in cases live at the bottom of the block.
  const defined = <T extends { slug: string }>(personas: T[]): T[] =>
    personas.filter((p) => !builtInSlugs.has(p.slug));

  const security = { slug: "security", name: "Security", description: "sec" };
  const perf = { slug: "perf", name: "Perf", description: "perf" };
  const ux = { slug: "ux", name: "UX", description: "ux" };

  it("returns worktree personas when repoRoot is null", async () => {
    const listPersonas = vi.fn(async () => [security, perf]);
    const result = await resolvePersonaList(listPersonas, "/wt", null);
    expect(defined(result)).toEqual([security, perf]);
    expect(listPersonas).toHaveBeenCalledTimes(1);
    expect(listPersonas).toHaveBeenCalledWith("/wt");
  });

  it("returns repo personas when worktreeRoot is null", async () => {
    const listPersonas = vi.fn(async () => [security]);
    const result = await resolvePersonaList(listPersonas, null, "/repo");
    expect(defined(result)).toEqual([security]);
    expect(listPersonas).toHaveBeenCalledTimes(1);
    expect(listPersonas).toHaveBeenCalledWith("/repo");
  });

  it("does not overlay stale main-checkout files on the effective workspace catalog", async () => {
    const worktreeSecurity = {
      slug: "security",
      name: "Custom Security",
      description: "override",
    };
    const listPersonas = vi.fn(async (root: string) => {
      if (root === "/wt") return [worktreeSecurity, perf];
      return [security, ux];
    });

    const result = await resolvePersonaList(listPersonas, "/wt", "/repo");
    expect(defined(result)).toEqual([worktreeSecurity, perf]);
    expect(listPersonas).toHaveBeenCalledTimes(1);
  });

  it("skips repo when repoRoot equals worktreeRoot", async () => {
    const listPersonas = vi.fn(async () => [security]);
    const result = await resolvePersonaList(listPersonas, "/same", "/same");
    expect(listPersonas).toHaveBeenCalledTimes(1);
    expect(defined(result)).toEqual([security]);
  });

  it("returns only the built-ins when both roots are null", async () => {
    const listPersonas = vi.fn(async () => []);
    const result = await resolvePersonaList(listPersonas, null, null);
    expect(result.map((p) => p.slug)).toEqual([GENERIC_REVIEW_PERSONA_SLUG]);
    expect(listPersonas).not.toHaveBeenCalled();
  });

  it("handles worktree listPersonas failure gracefully", async () => {
    const listPersonas = vi.fn(async (root: string) => {
      if (root === "/wt") throw new Error("ENOENT");
      return [security];
    });
    const result = await resolvePersonaList(listPersonas, "/wt", "/repo");
    expect(defined(result)).toEqual([]);
  });

  it("handles repo listPersonas failure gracefully", async () => {
    const listPersonas = vi.fn(async (root: string) => {
      if (root === "/repo") throw new Error("ENOENT");
      return [security];
    });
    const result = await resolvePersonaList(listPersonas, "/wt", "/repo");
    expect(defined(result)).toEqual([security]);
  });

  it("appends the built-in reviewer to every listing", async () => {
    const listPersonas = vi.fn(async () => [security]);
    const result = await resolvePersonaList(listPersonas, "/wt", null);
    expect(result.map((p) => p.slug)).toEqual([
      "security",
      GENERIC_REVIEW_PERSONA_SLUG,
    ]);
  });
});

// ─── registerPersonaInteractionTools ──────────────────────────────────────────

type RegisteredTool = {
  name: string;
  config: { description: string; inputSchema: unknown };
  handler: (args: Record<string, unknown>) => Promise<unknown>;
};

function createMockServer() {
  const tools: RegisteredTool[] = [];
  return {
    registerTool: vi.fn((name: string, config: unknown, handler: unknown) => {
      tools.push({ name, config: config as any, handler: handler as any });
    }),
    tools,
  };
}

describe("registerPersonaInteractionTools", () => {
  let server: ReturnType<typeof createMockServer>;
  const agentId = "agt_persona_test";

  beforeEach(() => {
    server = createMockServer();
  });

  it("registers no tools when allowed set is empty", () => {
    const callbacks: PersonaInteractionCallbacks = {
      agentId,
      listPersonas: vi.fn(),
    };
    registerPersonaInteractionTools(server as any, new Set(), callbacks);
    expect(server.tools).toHaveLength(0);
  });

  it("only registers tools that are in the allowed set AND have a callback", () => {
    const callbacks: PersonaInteractionCallbacks = {
      agentId,
      listPersonas: vi.fn(),
    };
    const allowed = new Set(["list_personas", "persona_upsert"]);
    registerPersonaInteractionTools(server as any, allowed, callbacks);
    const names = server.tools.map((t) => t.name);
    expect(names).toContain("list_personas");
    // persona_upsert needs explicit authoring callbacks.
    expect(names).not.toContain("persona_upsert");
  });

  describe("tool handlers", () => {
    it("returns per-file warnings alongside healthy personas", async () => {
      registerPersonaInteractionTools(
        server as any,
        new Set(["list_personas"]),
        {
          agentId,
          worktreeRoot: "/wt",
          listPersonas: async () => ({
            personas: [
              {
                slug: "builder",
                name: "Builder",
                description: "",
                type: "task",
              },
            ],
            warnings: ["Invalid persona type in broken.md"],
          }),
        }
      );
      const result = await server.tools[0].handler({});
      expect((result as any).structuredContent).toMatchObject({
        personas: expect.arrayContaining([
          expect.objectContaining({ slug: "builder", type: "task" }),
        ]),
        warnings: ["Invalid persona type in broken.md"],
      });
    });

    it("list_personas calls resolvePersonaList with correct roots", async () => {
      const personas = [
        { slug: "sec", name: "Security", description: "review" },
      ];
      const listPersonas = vi.fn(async () => personas);
      const callbacks: PersonaInteractionCallbacks = {
        agentId,
        worktreeRoot: "/wt",
        repoRoot: "/repo",
        listPersonas,
      };
      registerPersonaInteractionTools(
        server as any,
        new Set(["list_personas"]),
        callbacks
      );

      const result = await server.tools[0].handler({});
      expect(result).toHaveProperty("structuredContent");
      expect((result as any).structuredContent.personas).toEqual([
        ...personas.map((p) => ({ ...p, type: "review" })),
        ...BUILT_IN_PERSONA_SUMMARIES,
      ]);
    });

    it("registers persona authoring tools for a workspace", async () => {
      const callbacks: PersonaInteractionCallbacks = {
        agentId,
        worktreeRoot: "/workspace",
        personaFiles: {
          read: async () => null,
          list: async () => [],
          write: async () => {},
        },
        personaWrites: true,
      };
      registerPersonaInteractionTools(
        server as any,
        new Set(["persona_templates", "persona_upsert", "persona_validate"]),
        callbacks
      );

      expect(server.tools.map((tool) => tool.name)).toEqual([
        "persona_templates",
        "persona_upsert",
        "persona_validate",
      ]);
      const result = (await server.tools[0].handler({})) as any;
      expect(result.structuredContent.templates).toHaveLength(3);
    });
  });
});

describe("launch_owner_reviews MCP tool", () => {
  it("requires both an allowed capability and a handler", () => {
    const server = createMockServer();
    registerPersonaInteractionTools(
      server as any,
      new Set(["launch_owner_reviews"]),
      { agentId: "parent" }
    );
    expect(server.tools).toHaveLength(0);
    registerPersonaInteractionTools(server as any, new Set(), {
      agentId: "parent",
      launchOwnerReviews: vi.fn(),
    });
    expect(server.tools).toHaveLength(0);
  });
  it("passes scope and options and returns structured partial launch results", async () => {
    const server = createMockServer();
    const result = {
      baseRef: "main",
      changedFiles: ["src/a.ts"],
      owners: [],
      uncoveredFiles: [],
      launched: [
        {
          persona: "owner",
          agentId: "reviewer",
          files: ["src/a.ts"],
          warnings: ["Complete context delivered through a private file."],
        },
      ],
      failures: [
        { persona: "other", error: "unavailable", files: ["src/a.ts"] },
      ],
    };
    const launchOwnerReviews = vi.fn().mockResolvedValue(result);
    registerPersonaInteractionTools(
      server as any,
      new Set(["launch_owner_reviews"]),
      { agentId: "parent", launchOwnerReviews }
    );
    const args = {
      context: "Changed contracts",
      dryRun: false,
      agentType: "codex",
    };
    const response = (await server.tools[0].handler(args)) as any;
    expect(launchOwnerReviews).toHaveBeenCalledWith("parent", args);
    expect(response.structuredContent).toEqual(result);
    expect(response.content[0].text).toContain("1 launch failure(s)");
    expect(response.content[0].text).toContain(
      "owner: Complete context delivered through a private file."
    );
    expect(response.content[0].text).toContain("End this turn");
  });
  it("returns a tool error when routing fails", async () => {
    const server = createMockServer();
    registerPersonaInteractionTools(
      server as any,
      new Set(["launch_owner_reviews"]),
      {
        agentId: "parent",
        launchOwnerReviews: vi.fn().mockRejectedValue(new Error("Invalid map")),
      }
    );
    expect(await server.tools[0].handler({ context: "Review" })).toMatchObject({
      isError: true,
      content: [{ text: "Invalid map" }],
    });
  });
});
