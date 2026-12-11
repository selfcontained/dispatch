import path from "node:path";
import os from "node:os";
import {
  SEEDED_RUNNER_IDENTITIES,
  type RunnerIdentityFixture as RunnerIdentitySnapshot,
} from "../setup-runner-identity.js";
import { loadRunnerDirectory } from "../helpers/runner-host-public.js";

import { storedLocation } from "../helpers/runner-host-public.js";
import { testCheckoutRunners } from "../helpers/public-checkout-runner.js";
import { teachKnownSeedCatalogs } from "../helpers/model-catalog-validation.js";
import { beforeEach as beforeKnownCatalog } from "vitest";
beforeKnownCatalog(teachKnownSeedCatalogs);
import { describe, expect, it, vi } from "vitest";

import * as personaResolver from "../../src/personas/resolve.js";
import type { AgentRecord } from "../../src/agents/types.js";
import { resolveSavedTarget } from "../helpers/runner-host-public.js";
import { TemplateService } from "../../src/templates/service.js";
import type { TemplateRecord } from "../../src/templates/store.js";

function buildTemplate(
  overrides: Partial<TemplateRecord> = {}
): TemplateRecord {
  return {
    id: "tmpl_123",
    directory: "/tmp/repo",
    name: "Template Launch",
    description: null,
    prompt: "Review {{D:Target}}",
    agentType: "claude",
    model: null,
    effort: null,
    useWorktree: false,
    baseBranch: null,
    branchName: null,
    fullAccess: false,
    callable: true,
    allowFiles: true,
    selfImprove: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function buildAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  const timestamp = new Date().toISOString();
  return {
    id: "agt_123",
    name: "template-launch",
    type: "codex",
    role: "standard",
    status: "running",
    cwd: "/tmp/repo",
    worktreePath: null,
    worktreeBranch: null,
    simulatorUdid: null,
    filesDir: null,
    agentArgs: [],
    fullAccess: false,
    setupPhase: null,
    archivePhase: null,
    archiveCleanupMode: null,
    lastError: null,

    gitContext: null,
    gitContextStale: false,
    gitContextUpdatedAt: null,
    persona: null,
    parentAgentId: null,
    personaContext: null,
    reviewAgentType: null,
    review: null,
    baseBranch: null,
    templateId: "tmpl_123",
    cliSessionId: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

describe("TemplateService.launchTemplate", () => {
  it.each([
    [undefined, "Template_Launch"],
    ["  ", "Template_Launch"],
    ["  Fix the task 😀  ", "Fix the task 😀"],
  ])("resolves name override %j to %j", async (name, expected) => {
    const createAgent = vi.fn(async () => buildAgent());
    const service = new TemplateService(
      {} as never,
      {
        createAgent,
        checkoutReadRunners: () => testCheckoutRunners(),
      } as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(buildTemplate());
    await service.launchTemplate({
      templateId: "tmpl_123",
      name,
      args: { target: "src" },
    });
    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ name: expected })
    );
  });

  it("uses the requested agent type override when launching", async () => {
    const createAgent = vi.fn(async () => buildAgent());
    const service = new TemplateService(
      {} as never,
      {
        createAgent,
        checkoutReadRunners: () => testCheckoutRunners(),
      } as never,
      { info: vi.fn() } as never
    );

    vi.spyOn(service.store, "getTemplate").mockResolvedValue(buildTemplate());

    await service.launchTemplate({
      templateId: "tmpl_123",
      agentType: "codex",
      args: { target: "src/app.tsx" },
    });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "codex",
        initialPrompt: "Review src/app.tsx",
        launchContext: { links: [] },
      })
    );
  });

  it("allows optional template arguments to be omitted", async () => {
    const createAgent = vi.fn(async () => buildAgent());
    const service = new TemplateService(
      {} as never,
      {
        createAgent,
        checkoutReadRunners: () => testCheckoutRunners(),
      } as never,
      { info: vi.fn() } as never
    );

    vi.spyOn(service.store, "getTemplate").mockResolvedValue(
      buildTemplate({
        prompt: "Review {{D:Target}} with {{D:Notes|multiline}}",
      })
    );

    await service.launchTemplate({
      templateId: "tmpl_123",
      agentType: "codex",
      args: {},
    });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        initialPrompt: "Review  with ",
      })
    );
  });

  it("adds runtime-only self-improvement guidance when enabled", async () => {
    const createAgent = vi.fn(async () => buildAgent());
    const service = new TemplateService(
      {} as never,
      {
        createAgent,
        checkoutReadRunners: () => testCheckoutRunners(),
      } as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(
      buildTemplate({ selfImprove: true, prompt: "Review the change." })
    );

    await service.launchTemplate({
      templateId: "tmpl_123",
      agentType: "codex",
    });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        initialPrompt: expect.stringContaining(
          'update_template with templateId "tmpl_123"'
        ),
      })
    );
    expect(createAgent.mock.calls[0][0].initialPrompt).toContain(
      "Review the change."
    );
  });
});

describe("TemplateService.launchTemplate without a saved prompt", () => {
  function serviceFor(overrides: Partial<TemplateRecord>) {
    const createAgent = vi.fn(async () => buildAgent());
    const service = new TemplateService(
      {} as never,
      {
        createAgent,
        checkoutReadRunners: () => testCheckoutRunners(),
      } as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(
      buildTemplate(overrides)
    );
    return { service, createAgent };
  }

  it("launches with the appendix as its prompt", async () => {
    const { service, createAgent } = serviceFor({ prompt: null });
    await service.launchTemplate({
      templateId: "tmpl_123",
      appendix: "## Dispatch task\nShip it",
    });
    expect(createAgent.mock.calls[0][0].initialPrompt).toBe(
      "## Dispatch task\nShip it"
    );
  });

  it("still renders variables and appends the appendix when a prompt is saved", async () => {
    const { service, createAgent } = serviceFor({
      prompt: "Build {{D:Task ID}}",
    });
    await service.launchTemplate({
      templateId: "tmpl_123",
      args: { "task id": "tsk_1" },
      appendix: "Brief",
    });
    expect(createAgent.mock.calls[0][0].initialPrompt).toBe(
      "Build tsk_1\n\nBrief"
    );
  });

  it("treats a blank prompt as no prompt", async () => {
    const { service, createAgent } = serviceFor({ prompt: "  \n" });
    await service.launchTemplate({ templateId: "tmpl_123", appendix: "Brief" });
    expect(createAgent.mock.calls[0][0].initialPrompt).toBe("Brief");
  });

  it("launches a persona template with no initial prompt", async () => {
    const { service, createAgent } = serviceFor({
      prompt: null,
      persona: "builder",
    });
    await service.launchTemplate({ templateId: "tmpl_123" });
    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ persona: "builder", initialPrompt: undefined })
    );
  });

  it("refuses with nothing to send and says what would fix it", async () => {
    const { service, createAgent } = serviceFor({ prompt: null });
    await expect(
      service.launchTemplate({ templateId: "tmpl_123", appendix: " " })
    ).rejects.toThrow(
      /has no prompt, persona, or task to launch with\. Add a prompt or a persona, or launch it from a task/
    );
    expect(createAgent).not.toHaveBeenCalled();
  });
});

describe("TemplateService.launchTemplate model resolution", () => {
  function setup(template: TemplateRecord) {
    const createAgent = vi.fn(async () => buildAgent());
    const service = new TemplateService(
      {} as never,
      {
        createAgent,
        checkoutReadRunners: () => testCheckoutRunners(),
      } as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(template);
    return { createAgent, service };
  }

  it("keeps the template's saved model when no override is sent", async () => {
    const { createAgent, service } = setup(buildTemplate({ model: "sonnet" }));

    await service.launchTemplate({ templateId: "tmpl_123" });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ model: "sonnet" })
    );
  });

  it("uses the per-launch model override", async () => {
    const { createAgent, service } = setup(buildTemplate({ model: "sonnet" }));

    await service.launchTemplate({ templateId: "tmpl_123", model: "opus" });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ model: "opus" })
    );
  });

  it("falls back to the CLI default when the override is null", async () => {
    const { createAgent, service } = setup(buildTemplate({ model: "sonnet" }));

    await service.launchTemplate({ templateId: "tmpl_123", model: null });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ model: undefined })
    );
  });

  it("validates the override against the launched agent type", async () => {
    const { createAgent, service } = setup(buildTemplate());

    await expect(
      service.launchTemplate({
        templateId: "tmpl_123",
        agentType: "codex",
        model: "sonnet",
      })
    ).rejects.toThrow(/not supported for codex/);
    expect(createAgent).not.toHaveBeenCalled();
  });

  it("drops the saved model when launching under a different agent type", async () => {
    const { createAgent, service } = setup(buildTemplate({ model: "sonnet" }));

    await service.launchTemplate({
      templateId: "tmpl_123",
      agentType: "codex",
    });

    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ model: undefined })
    );
  });
});

describe("TemplateService.duplicateTemplate", () => {
  it("uses persisted config and preserves the caller's access ceiling", async () => {
    const service = new TemplateService(
      {} as never,
      {} as never,
      { info: vi.fn() } as never
    );
    const source = buildTemplate({ fullAccess: true });
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(source);
    const create = vi.spyOn(service.store, "createTemplate");
    await expect(
      service.duplicateTemplate(source.id, "copy", false)
    ).rejects.toThrow("Permission denied");
    expect(create).not.toHaveBeenCalled();
  });

  it("revalidates project scope rather than silently detaching a copy", async () => {
    const service = new TemplateService(
      {} as never,
      {} as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(
      buildTemplate({ projectId: "missing" })
    );
    vi.spyOn(service.projects, "get").mockResolvedValue(null);
    const create = vi.spyOn(service.store, "createTemplate");
    await expect(service.duplicateTemplate("tmpl_123", "copy")).rejects.toThrow(
      "Project not found"
    );
    expect(create).not.toHaveBeenCalled();
  });
});

it("duplicates persona and project configuration through the existing creation validators", async () => {
  const createAgent = vi.fn();
  const service = new TemplateService(
    {} as never,
    { createAgent, checkoutReadRunners: () => testCheckoutRunners() } as never,
    { info: vi.fn() } as never
  );
  const source = buildTemplate({
    persona: "builder",
    projectId: "project",
    directory: "/tmp/project",
    model: "sonnet",
    prompt: null,
    description: "",
    useWorktree: true,
    baseBranch: "",
    branchName: null,
    fullAccess: true,
    callable: false,
    allowFiles: false,
    selfImprove: true,
  });
  const snapshot = structuredClone(source);
  vi.spyOn(service.store, "getTemplate").mockResolvedValue(source);
  vi.spyOn(service.projects, "get").mockResolvedValue({
    repoRoot: source.directory,
  } as never);
  const resolve = vi
    .spyOn(personaResolver, "resolvePersona")
    .mockResolvedValue({ slug: "builder" } as never);
  const create = vi.spyOn(service.store, "createTemplate").mockImplementation(
    async (config) =>
      ({
        ...config,
        id: "copy",
        createdAt: "new",
        updatedAt: "new",
      }) as TemplateRecord
  );
  try {
    const copy = await service.duplicateTemplate(source.id, "  copy  ", true);
    expect(copy).toEqual({
      ...source,
      id: "copy",
      name: "copy",
      createdAt: "new",
      updatedAt: "new",
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(
      {
        kind: "folder",
        placement: { runner: "local" },
        cwd: source.directory,
        source: "catalog",
        runners: expect.any(Function),
      },
      "builder",
      "task"
    );
    expect(source).toEqual(snapshot);
    expect(createAgent).not.toHaveBeenCalled();
  } finally {
    resolve.mockRestore();
  }
});

describe("template launch effort", () => {
  it.each([
    [undefined, "high"],
    [null, null],
    ["medium", "medium"],
    ["xhigh", "xhigh"],
  ] as const)("resolves override %s to %s", async (effort, expected) => {
    const createAgent = vi.fn(async () => buildAgent());
    const service = new TemplateService(
      {} as never,
      {
        createAgent,
        checkoutReadRunners: () => testCheckoutRunners(),
      } as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(
      buildTemplate({ effort: "high" })
    );
    await service.launchTemplate({
      templateId: "tmpl_123",
      effort,
      args: { target: "src" },
    });
    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ effort: expected })
    );
  });

  it("rejects malformed effort before creating an agent", async () => {
    const createAgent = vi.fn(async () => buildAgent());
    const service = new TemplateService(
      {} as never,
      {
        createAgent,
        checkoutReadRunners: () => testCheckoutRunners(),
      } as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(
      buildTemplate({ effort: "" })
    );
    await expect(
      service.launchTemplate({
        templateId: "tmpl_123",
        agentType: "opencode",
        effort: "",
        args: { target: "src" },
      })
    ).rejects.toThrow(/effort/i);
    expect(createAgent).not.toHaveBeenCalled();
  });
});

it.each([{ agentType: "opencode" as const }, { model: null }])(
  "drops template effort when overriding its runtime/model: %j",
  async (override) => {
    const { resolveTemplateLaunch } =
      await import("../../src/templates/resolve-launch.js");
    expect(
      (
        await resolveTemplateLaunch(
          buildTemplate({ agentType: "claude", model: "opus", effort: "max" }),
          override
        )
      ).effort
    ).toBeNull();
  }
);

it("normalizes saved restricted templates and task runtime overrides to OpenCode full access", async () => {
  const { resolveTemplateLaunch } =
    await import("../../src/templates/resolve-launch.js");
  expect(
    (
      await resolveTemplateLaunch(
        buildTemplate({ agentType: "opencode", fullAccess: false })
      )
    ).fullAccess
  ).toBe(true);
  expect(
    (
      await resolveTemplateLaunch(
        buildTemplate({ agentType: "claude", fullAccess: false }),
        { agentType: "opencode" }
      )
    ).fullAccess
  ).toBe(true);
});

it("launches a saved Local repository-only template by project without a folder", async () => {
  const createAgent = vi.fn(async () => buildAgent());
  const service = new TemplateService(
    {} as never,
    { createAgent, checkoutReadRunners: () => testCheckoutRunners() } as never,
    { info: vi.fn() } as never
  );
  vi.spyOn(service.store, "getTemplate").mockResolvedValue({
    ...buildTemplate({ projectId: "repo", directory: "", prompt: "Work" }),
    ...resolveSavedTarget("", { runner: "local", projectId: "repo" }),
  });
  await service.launchTemplate({ templateId: "tmpl_123", args: {} });
  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({ cwd: "", projectId: "repo" })
  );
});

it("leaves an unpicked template base for the runner to resolve", async () => {
  const { resolveTemplateLaunch } =
    await import("../../src/templates/resolve-launch.js");
  expect(
    (
      await resolveTemplateLaunch(
        buildTemplate({ useWorktree: true, baseBranch: null })
      )
    ).baseBranch
  ).toBeNull();
  expect(
    (
      await resolveTemplateLaunch(
        buildTemplate({ useWorktree: true, baseBranch: "master" })
      )
    ).baseBranch
  ).toBe("master");
});

it.each([
  ["opencode", undefined],
  ["claude", undefined],
  ["codex", undefined],
  ["codex", false],
  ["opencode", true],
  ["claude", true],
] as const)(
  "only patches access when specified switching %s to Antigravity with fullAccess %s",
  async (agentType, fullAccess) => {
    const existing = buildTemplate({ agentType, fullAccess: true });
    const service = new TemplateService(
      {} as never,
      {} as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(existing);
    const update = vi
      .spyOn(service.store, "updateTemplate")
      .mockResolvedValue(existing);
    await service.updateTemplate(existing.id, {
      agentType: "antigravity",
      fullAccess,
    });
    expect(update).toHaveBeenCalledWith(existing.id, expect.any(Object));
    expect(update.mock.calls[0]?.[1].fullAccess).toBe(fullAccess);
  }
);

it("retains the saved access setting on a same-engine Antigravity template launch", async () => {
  const { resolveTemplateLaunch } =
    await import("../../src/templates/resolve-launch.js");
  const template = buildTemplate({
    agentType: "antigravity",
    fullAccess: true,
  });
  expect(
    (await resolveTemplateLaunch(template, { agentType: "antigravity" }))
      .fullAccess
  ).toBe(true);
});

it.each([null, "another-runner"])(
  "retains an existing folder template placement with default %s",
  async (nextDefault) => {
    const original = SEEDED_RUNNER_IDENTITIES;
    const builtin = SEEDED_RUNNER_IDENTITIES.runners.find(
      (row) => row.builtIn
    )!.id;
    const existing = buildTemplate(
      resolveSavedTarget("/tmp/repo", { runner: builtin })
    );
    const service = new TemplateService(
      {} as never,
      {} as never,
      { info: vi.fn() } as never
    );
    vi.spyOn(service.store, "getTemplate").mockResolvedValue(existing);
    const update = vi
      .spyOn(service.store, "updateTemplate")
      .mockImplementation(async (_id, changes) => ({
        ...existing,
        ...changes,
      }));
    const load = async (selected: string | null) =>
      loadRunnerDirectory({
        query: async () => ({
          rows: original.runners.map((row) => ({
            id: row.id,
            name: row.name,
            built_in: row.builtIn,
            revoked_at: row.revoked ? new Date() : null,
            default_runner_id: selected,
          })),
        }),
      } as never);
    try {
      await load(nextDefault);
      await service.updateTemplate(existing.id, {
        directory: existing.directory,
        description: "edited",
      });
      expect(update.mock.calls[0]?.[1]).toMatchObject({
        directory: "/tmp/repo",
      });
      expect(update.mock.calls[0]?.[1][storedLocation]).toEqual({
        runner: builtin,
        path: "/tmp/repo",
      });
    } finally {
      await load(original.defaultRunnerId);
    }
  }
);

it.each([
  "~",
  "~/saved/../space name/",
  "relative/../folder",
  "/tmp/a//b/../c/",
  "/",
  "/tmp/backslash\\",
])("stores template path bytes exactly as main for %j", async (directory) => {
  const service = new TemplateService(
    {} as never,
    { checkoutReadRunners: () => testCheckoutRunners() } as never,
    { info: vi.fn() } as never
  );
  const create = vi
    .spyOn(service.store, "createTemplate")
    .mockImplementation(async (input) => buildTemplate(input));
  await service.addTemplate({ name: "parity", directory });
  const expanded =
    directory === "~"
      ? os.homedir()
      : directory.startsWith("~/")
        ? path.join(os.homedir(), directory.slice(2))
        : directory;
  expect(Buffer.from(create.mock.calls[0][0].directory)).toEqual(
    Buffer.from(path.resolve(expanded))
  );
});
