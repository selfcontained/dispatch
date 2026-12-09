import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  SEEDED_RUNNER_IDENTITIES,
  type RunnerIdentityFixture as RunnerIdentitySnapshot,
} from "./setup-runner-identity.js";
import { loadRunnerDirectory } from "./helpers/runner-host-public.js";

import { sameRunner } from "@dispatch/runner-protocol/contract";
import {
  controllerPlacement,
  placementForRunner,
} from "./helpers/runner-host-public.js";
import { vi } from "vitest";
import Fastify from "fastify";
import { registerBrowserOriginProtection } from "../src/browser-origin.js";
import { afterEach, describe, expect, it } from "vitest";
import { registerLaunchTargetRoutes } from "../src/routes/launch-targets.js";
import { resolveSavedTarget } from "./helpers/runner-host-public.js";
import {
  setAgentModelAvailability,
  forgetLearnedAgentModels,
  onStoredModelCatalogRead,
} from "../src/shared/agent-models.js";

const catalog = {
  models: {
    claude: [
      {
        id: "retained",
        label: "Retained",
        effort: [{ value: "high", name: "High" }],
      },
    ],
  },
  defaults: { claude: "retained" },
  availability: {
    claude: { autoEnable: true, disabled: ["retained"], unseen: [] },
  },
};
const template = {
  id: "template",
  directory: "/repo",
  projectId: "project",
  ...resolveSavedTarget("/repo", { runner: "fixture", projectId: "project" }),
};
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  forgetLearnedAgentModels();
});
async function setup(
  projectFailure = false,
  projectRoot: string | null = "/repo",
  https = false
) {
  setAgentModelAvailability("claude", {
    autoEnable: true,
    disabled: ["retained"],
    unseen: [],
    known: null,
  });
  const app = Fastify({ https: https ? {} : undefined });
  registerBrowserOriginProtection(app);
  apps.push(app);
  let catalogFailure = false;
  let projectReadFailure: "get" | "repository" | undefined;
  let missingProject = false;
  let runnerReadFailure = false;
  const projectGets = vi.fn();
  let enabledAgentTypes = ["claude", "codex"];
  let inventory: Array<{
    id: string;
    installed: boolean;
    signedIn: boolean;
  }> | null = [{ id: "codex", installed: false, signedIn: false }];
  const connection = { state: "ready", epoch: 1 };
  const operations = vi.fn();
  const legacyReads = vi.fn();
  const historyReads = vi.fn();
  const localSources = {
    directory: true,
    repository: true,
    defaultBaseBranch: "main",
  };
  const runnerSources = {
    directory: false,
    repository: true,
    defaultBaseBranch: "",
  };
  app.addHook("onRequest", async (request) => {
    if (
      ["/api/v1/agent-models", "/api/v1/system/engines"].includes(request.url)
    )
      legacyReads(request.url);
  });
  app.addHook("onRequest", async (req, reply) => {
    if (
      req.headers.authorization !== "Bearer fixture" &&
      req.headers.cookie !== "session=fixture"
    )
      return reply.code(401).send({ error: "Unauthorized" });
  });
  const runnerRows = [
    { id: "local", name: "Local", kind: "local", repositoryPicker: true },
    {
      id: "fixture",
      name: "Fixture",
      repositoryPicker: true,
      status: "offline",
    },
    { id: "gone", name: "Gone", status: "revoked" },
  ].map((runner) => ({
    ...runner,
    engineScope:
      runner.id === "local" ? { runnerId: "local" } : { runnerId: runner.id },
    launchFields: runner.id === "local" ? {} : { runner: runner.id },
  }));
  app.get("/api/runners", async () => ({ runners: runnerRows }));
  app.get("/api/v1/agent-models", async () => catalog);
  app.get("/api/v1/system/engines", async (req) => ({
    canManage: req.ip === "192.0.2.4",
    engines: [
      { id: "claude", installed: false, install: "existing command" },
      { id: "codex", installed: true, install: "existing codex command" },
    ],
  }));
  app.get("/api/v1/git/branches", async (req) => ({
    branches: ["main", "develop"],
    defaultBranch: "develop",
    query: req.query,
  }));
  app.get("/api/v1/personas", async (req) => ({
    personas: [{ slug: "review", name: "Review" }],
    query: req.query,
  }));
  app.get("/api/v1/templates", async () => [template]);
  const branches = vi.fn(async (placement, op, input) => ({
    branches: ["develop", "main"],
    defaultBranch: "develop",
  }));
  await registerLaunchTargetRoutes(app, {
    projects: {
      list: async () => {
        if (projectFailure)
          throw Object.assign(new Error("Fixture projects unavailable"), {
            statusCode: 503,
          });
        return [{ id: "project", repoRoot: projectRoot }];
      },
      get: async () => {
        projectGets();
        if (missingProject) return null;
        if (projectReadFailure === "get")
          throw new Error("private database failure");
        return { id: "project", repoRoot: projectRoot };
      },
      getRepository: async () => {
        if (projectReadFailure === "repository")
          throw new Error("private database failure");
        return { url: "https://github.com/fixture/repo" };
      },
    },
    enabledAgentTypes: async () => enabledAgentTypes,
    history: async (query) => {
      historyReads(query);
      return {
        projects: ["/saved/folder"],
        projectOptions: [{ path: "/saved/folder", iconUrl: "/folder-icon" }],
      };
    },
    inventory: async (scope) => ({
      entries:
        scope.runnerId === "local"
          ? [
              {
                id: "claude",
                installed: false,
                install: "existing command",
                path: "/claude",
              },
              {
                id: "codex",
                installed: true,
                install: "existing codex command",
              },
            ]
          : (inventory?.map((entry) => ({
              ...entry,
              install:
                entry.id === "codex"
                  ? "existing codex command"
                  : "existing command",
            })) ?? null),
    }),
    operate: async (input) => {
      operations(input);
      return {
        ack: catalogFailure
          ? { ok: false, error: "Fixture unavailable" }
          : {
              ok: true,
              capability: {
                type: "model_catalog",
                catalog:
                  (input as { scope: { runnerId: string } }).scope.runnerId ===
                  "local"
                    ? {
                        models: catalog.models.claude,
                        defaultModel: "retained",
                      }
                    : {
                        models: [
                          { id: "runner-model", effort: [{ value: "medium" }] },
                        ],
                        defaultModel: "runner-model",
                      },
              },
            },
      } as never;
    },
    agents: {
      getAgent: async (id: string) => ({
        id,
        placement: id.startsWith("controller")
          ? controllerPlacement()
          : placementForRunner(id === "missing-target" ? "missing" : "fixture"),
        cwd: id.startsWith("controller") ? "/cwd" : "/srv/fixture/checkout",
        projectId: id === "unscoped" ? null : "project",
        ...(id === "controller-moved"
          ? {
              workspacePath: "/moved",
              gitContext: { repoRoot: " /moved/root " },
            }
          : { launchCwd: " /launch " }),
      }),
    } as never,
    runners: {
      managementList: async () => {
        if (runnerReadFailure) throw new Error("runner store unavailable");
        return runnerRows;
      },
      for: (placement) => ({
        connection,
        describe: () => ({
          capabilities: {
            sources: sameRunner(placement, controllerPlacement())
              ? localSources
              : runnerSources,
          },
        }),
        settings: {
          modelReports: sameRunner(placement, controllerPlacement())
            ? "availability"
            : "history",
        },
        call: (op, input) => branches(placement, op, input),
      }),
    } as never,
    templates: {
      getTemplate: async () => template,
      listTemplates: async () => [
        template,
        { ...template, id: "second-template" },
      ],
    } as never,
    tasks: {
      store: {
        getColumn: async (id: string) => ({
          projectId: "project",
          trigger: {
            templateId: "template",
            ...(id === "explicit" && { location: { runner: "fixture" } }),
          },
        }),
      },
    } as never,
  });
  const get = async (url: string) =>
    app.inject({
      url,
      headers: { authorization: "Bearer fixture" },
      remoteAddress: "192.0.2.4",
    });
  const targets = (await get("/api/v1/launch-targets")).json().targets;
  return {
    app,
    get,
    connection,
    targets,
    branches,
    operations,
    legacyReads,
    historyReads,
    localSources,
    runnerSources,
    projectGets,
    deleteProject: () => {
      missingProject = true;
    },
    failRunnerRead: () => {
      runnerReadFailure = true;
    },
    enableAgentTypes: (types: string[]) => {
      enabledAgentTypes = types;
    },
    setInventory: (entries: typeof inventory) => {
      inventory = entries;
    },
    failProjectRead: (method: "get" | "repository") => {
      projectReadFailure = method;
    },
    failCatalog: () => {
      catalogFailure = true;
    },
  };
}

describe("HTTPS launch reads", () => {
  it.each([{ authorization: "Bearer fixture" }, { cookie: "session=fixture" }])(
    "HTTPS browser GET returns models after outer authentication: %j",
    async (credentials) => {
      const { app, operations } = await setup(false, "/repo", true);
      const headers = {
        ...credentials,
        host: "dispatch.example:6768",
        referer: "https://dispatch.example:6768/agents",
        "sec-fetch-site": "same-origin",
      };
      const list = await app.inject({ url: "/api/v1/launch-targets", headers });
      const url = list.json().targets[0].dataUrl;
      const result = await app.inject({ url, headers });
      expect(result.statusCode).toBe(200);
      expect(result.json().catalog.models.claude[0].id).toBe("retained");
      expect(operations).toHaveBeenCalledOnce();
      const unauthorized = await app.inject({ url });
      expect(unauthorized.statusCode).toBe(401);
    }
  );
});

describe("launch target adapter", () => {
  it("passes only the selected effort model into stored reads on either target", async () => {
    const { get, targets } = await setup();
    const scheduled = vi.fn();
    const stop = onStoredModelCatalogRead(scheduled);
    try {
      for (const [index, id, engine] of [
        [0, "local", "claude"],
        [1, "fixture", "codex"],
      ] as const) {
        const response = await get(
          `${targets[index].dataUrl}?agentType=${engine}&model=selected`
        );
        expect(response.statusCode).toBe(200);
        expect(scheduled).toHaveBeenCalledWith(id, engine, "selected");
      }
      expect(scheduled).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });
  it("requires the existing authentication and uses opaque keys with offline choices retained", async () => {
    const { app, targets } = await setup();
    expect(
      (await app.inject({ url: "/api/v1/launch-targets" })).statusCode
    ).toBe(401);
    expect(targets.map((t: any) => t.location.folders)).toEqual([true, false]);
    expect(targets[1].status).toBe("offline");
    expect(targets[1].location.projects).toHaveLength(1);
    expect(targets[1].location.repositorySearchUrl).toBe(
      "/api/v1/runners/fixture/repository-search"
    );
    expect(targets[0].location.repositorySearchUrl).toBe(
      "/api/v1/runners/local/repository-search"
    );
    expect(targets[1].key).not.toContain("fixture");
    expect(targets[0].key).not.toBe("local");
    expect(targets[0].selectionFields).toEqual({ runner: "local" });
    expect(targets[0].launchFields).toEqual({});
    expect(targets[0].name).toBe("Local");
    expect(targets[0].engineSettingsUrl).toBe("/settings/runners?runner=local");
    expect(targets[1].engineSettingsUrl).toBe(
      "/settings/runners?runner=fixture"
    );
  });
  it("preserves the controller catalog, availability, defaults and missing engines", async () => {
    const { get, targets } = await setup();
    const before = (await get("/api/v1/agent-models")).body;
    const response = await get(
      `${targets[0].dataUrl}?directory=%2Frepo&agentType=claude`
    );
    expect(response.statusCode).toBe(200);
    const data = response.json();
    expect(data.catalog).toEqual(catalog);
    expect(data.engineOptions).toEqual([
      {
        id: "claude",
        installed: false,
        install: "existing command",
        path: "/claude",
      },
      { id: "codex", installed: true, install: "existing codex command" },
    ]);
    expect(data.agentTypes).toEqual(["claude", "codex"]);
    expect(data.defaults.launchFields).toEqual({});
    expect(data.defaults.baseBranch).toBe("main");
    expect((await get(data.branchesUrl)).json()).toEqual({
      branches: ["develop", "main"],
      defaultBranch: "develop",
    });
    expect((await get("/api/v1/agent-models")).body).toBe(before);
    expect(
      new URL(data.personasUrl, "http://fixture").searchParams.get("runner")
    ).toBe("local");
    expect((await get(data.personasUrl)).statusCode).toBe(200);
  });
  it.each(["fixture", null])(
    "keeps folder persona URLs selected when the default is %s",
    async (defaultRunnerId) => {
      const original = SEEDED_RUNNER_IDENTITIES;
      async function selectDefault(id: string | null) {
        await loadRunnerDirectory({
          query: async () => ({
            rows: original.runners.map((row) => ({
              id: row.id,
              name: row.name,
              built_in: row.builtIn,
              revoked_at: row.revoked ? new Date() : null,
              default_runner_id: id,
            })),
          }),
        } as never);
      }
      try {
        await selectDefault(defaultRunnerId);
        const { get, targets } = await setup();
        const folder = targets.find((target: any) => target.location.folders);
        const response = await get(
          `${folder.dataUrl}?directory=%2Fchosen&agentType=claude`
        );
        expect(response.statusCode).toBe(200);
        const url = new URL(response.json().personasUrl, "http://fixture");
        expect(url.searchParams.get("runner")).toBe("local");
        expect(url.searchParams.get("cwd")).toBe("/chosen");
      } finally {
        await selectDefault(original.defaultRunnerId);
      }
    }
  );
  it("reads the runner's catalog and project's repository without install/sign-in gates", async () => {
    const { get, targets, branches } = await setup();
    const response = await get(
      `${targets[1].dataUrl}?projectId=project&agentType=codex`
    );
    expect(response.statusCode).toBe(200);
    const data = response.json();
    expect(data.agentTypes).toEqual(["codex"]);
    expect(data.engineOptions[0].installed).toBe(false);
    expect(data.defaults.templateFields).toEqual({
      directory: "",
    });
    expect(data.engineOptions[0].install).toBe("existing codex command");
    expect(data.catalog.models.codex[0].id).toBe("runner-model");
    expect(data.effort).toEqual([{ value: "medium" }]);
    expect(data.defaults.launchFields).toEqual({ runner: "fixture" });
    expect(data.directory).toBe("");
    await get(data.branchesUrl);
    expect(branches).toHaveBeenCalledWith(expect.anything(), "git.branches", {
      target: { repository: "https://github.com/fixture/repo" },
    });
    const personas = (await get(data.personasUrl)).json();
    expect(personas.query.projectId).toBe("project");
    expect(personas.query.runner).toBe("fixture");
  });
  it("applies enabled agent types to runner choices and catalog selection", async () => {
    const { get, targets, operations, enableAgentTypes, setInventory } =
      await setup();
    enableAgentTypes(["codex"]);
    setInventory([
      { id: "claude", installed: true, signedIn: true },
      { id: "codex", installed: false, signedIn: false },
    ]);
    const local = await get(
      `${targets[0].dataUrl}?directory=%2Frepo&agentType=codex`
    );
    const runner = await get(
      `${targets[1].dataUrl}?projectId=project&agentType=claude`
    );
    expect(local.json().agentTypes).toEqual(["codex"]);
    expect(runner.statusCode).toBe(200);
    expect(runner.json().agentTypes).toEqual(["codex"]);
    expect(runner.json().catalog.models.codex[0].id).toBe("runner-model");
    expect(operations).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: { type: "model_catalog", engine: "codex" },
      })
    );
  });
  it("keeps the enabled types when the runner inventory has not arrived", async () => {
    const { get, targets, enableAgentTypes, setInventory } = await setup();
    enableAgentTypes(["codex"]);
    setInventory(null);
    const response = await get(
      `${targets[1].dataUrl}?projectId=project&agentType=codex`
    );
    expect(response.statusCode).toBe(200);
    expect(response.json().agentTypes).toEqual(["codex"]);
  });
  it("projects saved targets separately without altering existing template bytes", async () => {
    const { get, targets } = await setup();
    const before = (await get("/api/v1/templates")).body;
    for (const [kind, id, inherited] of [
      ["template", "template", false],
      ["trigger", "implicit", true],
      ["trigger", "explicit", false],
    ]) {
      const response = await get(`/api/v1/launch-targets/saved/${kind}/${id}`);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        targetKey: targets[1].key,
        projectId: "project",
        directory: "",
        inherited,
        locationLabel: "Fixture",
      });
    }
    expect((await get("/api/v1/templates")).body).toBe(before);
  });
  it("keeps the controller selectable when project choices fail", async () => {
    const { get, targets } = await setup(true);
    expect(targets[1].location.error).toBe("Fixture projects unavailable");
    expect((await get(targets[0].dataUrl)).statusCode).toBe(200);
  });
  it("surfaces a target data error without removing the target", async () => {
    const { get, targets, failCatalog } = await setup();
    failCatalog();
    expect((await get(targets[1].dataUrl)).statusCode).toBe(503);
    expect((await get("/api/v1/launch-targets")).json().targets).toEqual(
      targets
    );
  });
});

it.each([
  ["controller", 0, "/launch", "project"],
  ["controller-moved", 0, "/moved/root", "project"],
  ["enrolled", 1, "", "project"],
  ["unscoped", 1, "", null],
])(
  "projects agent %s without exposing another target’s path",
  async (id, index, directory, projectId) => {
    const { get, targets } = await setup();
    const result = (
      await get(`/api/v1/launch-targets/saved/agent/${id}`)
    ).json();
    expect(result).toMatchObject({
      targetKey: targets[index as number].key,
      directory,
      projectId,
    });
  }
);

it("derives a supported engine when changing targets from another engine", async () => {
  const { get, targets } = await setup();
  const result = (
    await get(`${targets[1].dataUrl}?projectId=project&agentType=claude`)
  ).json();
  expect(result.agentTypes).toEqual(["codex"]);
  expect(result.catalog.models.codex[0].id).toBe("runner-model");
});

it("does not project an unlisted agent target as the controller", async () => {
  const { get } = await setup();
  expect(
    (await get("/api/v1/launch-targets/saved/agent/missing-target")).statusCode
  ).toBe(404);
});

it("offers Local repository search and reads repository-only branches without a folder", async () => {
  const { get, targets, branches } = await setup(false, null);
  const local = targets[0];
  expect(local.location.projects).toHaveLength(1);
  const data = (
    await get(
      `${local.dataUrl}?projectId=project&directory=%2Fstale&agentType=claude`
    )
  ).json();
  expect(data.directory).toBe("");
  expect(data.defaults.baseBranch).toBe("");
  expect((await get(data.branchesUrl)).statusCode).toBe(200);
  expect(branches).toHaveBeenCalledWith(controllerPlacement(), "git.branches", {
    target: { repository: "https://github.com/fixture/repo" },
  });
});

it("lists Local once when the directory already contains the Local runner", async () => {
  const { targets } = await setup();
  expect(targets.map((target) => target.name)).toEqual(["Local", "Fixture"]);
  expect(new Set(targets.map((target) => target.key)).size).toBe(
    targets.length
  );
  expect(new Set(targets.map((target) => target.name)).size).toBe(
    targets.length
  );
  expect(new Set(targets.map((target) => target.branchesUrl)).size).toBe(
    targets.length
  );
  expect(targets[0].location.folders).toBe(true);
});

it("uses reported source capabilities and defaults independently of identity and engine scope", async () => {
  const { get, localSources, runnerSources, operations } = await setup();
  Object.assign(localSources, { directory: false, defaultBaseBranch: "" });
  Object.assign(runnerSources, {
    directory: true,
    defaultBaseBranch: "develop",
  });
  const targets = (await get("/api/v1/launch-targets")).json().targets;
  expect(targets.map((target: any) => target.location.folders)).toEqual([
    false,
    true,
  ]);
  const local = (
    await get(`${targets[0].dataUrl}?projectId=project&agentType=claude`)
  ).json();
  const enrolled = (
    await get(`${targets[1].dataUrl}?directory=%2Frepo&agentType=codex`)
  ).json();
  expect(local.defaults.baseBranch).toBe("");
  expect(enrolled.defaults.baseBranch).toBe("develop");
  expect(operations).toHaveBeenCalledWith(
    expect.objectContaining({ scope: { runnerId: "local" } })
  );
  expect(operations).toHaveBeenCalledWith(
    expect.objectContaining({ scope: { runnerId: "fixture" } })
  );
});

it("uses engine-management for both targets without the legacy model/engine routes", async () => {
  const { get, targets, legacyReads } = await setup();
  for (const target of targets) {
    const response = await get(
      `${target.dataUrl}?projectId=project&agentType=claude`
    );
    expect(response.statusCode).toBe(200);
  }
  expect(legacyReads).not.toHaveBeenCalled();
  const local = (
    await get(`${targets[0].dataUrl}?directory=%2Frepo&agentType=claude`)
  ).json();
  expect(local.engineOptions[0].path).toBe("/claude");
});

it("reads folder history through the same target adapter only when supported", async () => {
  const { get, targets, localSources, runnerSources, historyReads } =
    await setup();
  expect((await get(targets[0].historyUrl)).json()).toEqual({
    projects: ["/saved/folder"],
    projectOptions: [{ path: "/saved/folder", iconUrl: "/folder-icon" }],
  });
  expect(historyReads).toHaveBeenLastCalledWith({ runnerId: "local" });
  expect((await get(targets[1].historyUrl)).json()).toEqual({
    projects: [],
    projectOptions: [],
  });
  expect(historyReads).toHaveBeenCalledTimes(1);
  runnerSources.directory = true;
  expect((await get(targets[1].historyUrl)).json().projects).toEqual([
    "/saved/folder",
  ]);
  expect(historyReads).toHaveBeenLastCalledWith({ runnerId: "fixture" });
  localSources.directory = false;
  expect((await get(targets[0].historyUrl)).json()).toEqual({
    projects: [],
    projectOptions: [],
  });
  expect(historyReads).toHaveBeenCalledTimes(2);
});

describe("project repository lookup", () => {
  async function lookup(
    options: {
      local?: string;
      remote?: string;
      remoteStatus?: string;
      failLocalSearch?: boolean;
    } = {}
  ) {
    const app = Fastify();
    apps.push(app);
    const call = vi.fn(async (id: string, op: string) => {
      if (op === "github.account")
        return {
          status:
            id === "local"
              ? (options.local ?? "signed-in")
              : (options.remote ?? "signed-in"),
        };
      if (id === "local" && options.failLocalSearch)
        throw new Error("unavailable");
      return {
        repositories: [
          { name: `${id}/repo`, url: `https://github.com/${id}/repo` },
        ],
      };
    });
    await registerLaunchTargetRoutes(app, {
      runners: {
        managementList: async () =>
          [
            {
              id: "remote",
              name: "Remote",
              status: options.remoteStatus ?? "online",
              repositoryPicker: true,
            },
            {
              id: "local",
              name: "Local",
              repositoryPicker: true,
              isDefault: true,
            },
          ] as never,
        for: (placement) =>
          ({
            describe: () => ({
              capabilities: { sources: { directory: false, repository: true } },
            }),
            settings: {},
            call: (op: string) =>
              call(
                sameRunner(placement, controllerPlacement())
                  ? "local"
                  : "remote",
                op
              ),
          }) as never,
      },
    } as never);
    const response = await app.inject(
      "/api/v1/launch-targets/repository-search?q=repo"
    );
    return { response, call };
  }

  it("prefers the selected default regardless of directory ordering", async () => {
    const { response, call } = await lookup();
    expect(response.statusCode).toBe(200);
    expect(response.json().repositories[0].name).toBe("local/repo");
    expect(call.mock.calls.map(([id]) => id)).toEqual(["local", "local"]);
  });

  it.each(["signed-out", "unavailable", "pending"])(
    "uses an online signed-in runner when Local is %s",
    async (local) => {
      const { response } = await lookup({ local });
      expect(response.json().repositories[0].name).toBe("remote/repo");
    }
  );

  it("falls back if the preferred runner cannot search", async () => {
    const { response } = await lookup({ failLocalSearch: true });
    expect(response.json().repositories[0].name).toBe("remote/repo");
  });

  it("returns the existing empty result when nobody is signed in", async () => {
    const { response } = await lookup({
      local: "signed-out",
      remote: "signed-out",
    });
    expect(response.json()).toEqual({ repositories: [] });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("never contacts offline runners", async () => {
    const { response, call } = await lookup({
      local: "signed-out",
      remoteStatus: "offline",
    });
    expect(response.json()).toEqual({ repositories: [] });
    expect(call.mock.calls).toEqual([["local", "github.account"]]);
  });
});

it("revises opaque target metadata on reconnect and description changes for every runner", async () => {
  const { get, targets, connection, runnerSources } = await setup();
  const list = async () => (await get("/api/v1/launch-targets")).json().targets;
  const initial = await list();
  expect(
    initial.map((target: { revision: string }) => target.revision)
  ).toEqual(targets.map((target: { revision: string }) => target.revision));
  connection.epoch++;
  const reconnected = await list();
  for (let index = 0; index < targets.length; index++) {
    expect(reconnected[index].key).toBe(initial[index].key);
    expect(reconnected[index].revision).not.toBe(initial[index].revision);
  }
  runnerSources.defaultBaseBranch = "new-default";
  const changed = await list();
  expect(changed[1].revision).not.toBe(reconnected[1].revision);
  expect(changed[0].revision).toBe(reconnected[0].revision);
});

const injectionPattern = /\b(?:app|fastify)\s*\.\s*inject\s*\(/;

it.each([
  "app.inject({ url: '/api/v1/projects' })",
  "fastify.inject({ url: '/api/v1/projects' })",
])("detects forbidden Fastify injection: %s", (source) => {
  expect(source).toMatch(injectionPattern);
});

it("keeps production server source free of Fastify injection", () => {
  function check(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) check(path);
      else if (
        /\.[cm]?[jt]sx?$/.test(entry.name) &&
        !/\.(test|spec)\./.test(entry.name)
      )
        expect(readFileSync(path, "utf8"), path).not.toMatch(injectionPattern);
    }
  }
  check(fileURLToPath(new URL("../src", import.meta.url)));
});

it.each(["get", "repository"] as const)(
  "keeps failed project %s reads as server errors in branch responses",
  async (method) => {
    const { get, targets, failProjectRead } = await setup();
    failProjectRead(method);
    const response = await get(`${targets[1].branchesUrl}?projectId=project`);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Failed to load project data." });
  }
);

describe("template location batch", () => {
  it("returns every template label in one response", async () => {
    const { get } = await setup();
    const response = await get("/api/v1/launch-targets/saved/templates");
    expect(response.statusCode).toBe(200);
    expect(response.json().map((entry: { id: string }) => entry.id)).toEqual([
      "template",
      "second-template",
    ]);
    expect(response.json()[0].locationLabel).toBeTruthy();
  });
});

it.each(["missing project", "project error", "runner error"])(
  "keeps every template when labels fail: %s",
  async (failure) => {
    const f = await setup();
    if (failure === "missing project") f.deleteProject();
    if (failure === "project error") f.failProjectRead("get");
    if (failure === "runner error") f.failRunnerRead();
    f.projectGets.mockClear();
    const response = await f.get("/api/v1/launch-targets/saved/templates");
    expect(response.statusCode).toBe(200);
    expect(response.json().map((entry: { id: string }) => entry.id)).toEqual([
      "template",
      "second-template",
    ]);
    expect(f.projectGets.mock.calls.length).toBeLessThanOrEqual(1);
  }
);
