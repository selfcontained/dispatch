import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { runnerDirectory } from "../../../packages/runner-host/src/runners/directory.js";
import { registerRunnerGitHub } from "../src/routes/runner-github.js";
import type { Runner } from "@dispatch/runner-protocol/contract";

it("lists Local's management capabilities without enrollment, offline until the child answers", async () => {
  const [local] = await runnerDirectory({}).managementList();
  expect(local).toMatchObject({
    id: "local",
    status: "offline",
    engineScope: { runnerId: "local" },
    githubManagement: false,
    engineManagement: false,
    repositoryPicker: true,
  });
  for (const key of [
    "health",
    "automaticUpdates",
    "update",
    "enrollment",
    "connect",
    "revoke",
  ])
    expect(local).not.toHaveProperty(key);
});
it("routes all Local GitHub account actions through the directory's child", async () => {
  const call = vi.fn(async (..._args: unknown[]) => ({ status: "signed-out" }));
  const child = { call } as unknown as Runner;
  const directory = runnerDirectory({ child: () => child });
  const app = Fastify();
  registerRunnerGitHub(app, directory);
  try {
    for (const [method, path, operation] of [
      ["GET", "", "github.account"],
      ["POST", "/login", "github.login.start"],
      ["DELETE", "/login", "github.login.cancel"],
      ["DELETE", "", "github.logout"],
    ] as const) {
      const reply = await app.inject({
        method,
        url: "/api/v1/runners/local/github" + path,
      });
      expect(reply.statusCode).toBe(200);
      expect(reply.json()).toEqual({ status: "signed-out" });
      expect(call.mock.calls.at(-1)?.[0]).toBe(operation);
    }
  } finally {
    await app.close();
  }
});

it("reports the same contract health and status for Local and enrolled, including MCP discovery", async () => {
  const { listLaunchRunners } =
    await import("../src/runners/mcp-launch-target.js");
  const sample = {
    version: "1.7.41",
    sessions: 3,
    working: 1,
    cpuPercent: 25,
    memoryUsed: 100,
    memoryTotal: 200,
  };
  let available = true;
  let sampled = true;
  const call = vi.fn(async () => {
    if (!available || !sampled) throw new Error("No sample");
    return sample;
  });
  const runners = {
    child: () =>
      ({
        call,
        connection: {
          get state() {
            return available ? "ready" : "unavailable";
          },
          epoch: 1,
        },
      }) as unknown as Runner,
    remote: {
      list: async () => [
        {
          id: "enrolled",
          name: "Enrolled",
          status: "online",
          engineManagement: true,
          githubManagement: true,
        },
      ],
      call,
      connectionEpoch: () => (available ? 1 : undefined),
      runnerDescriptions: () => [],
    } as never,
  };
  const directory = runnerDirectory(runners);
  const entries = await directory.managementList();
  for (const entry of entries) {
    expect(entry).toMatchObject({ status: "online", health: sample });
    expect(entry.healthReceivedAt).toEqual(expect.any(String));
  }
  const listed = await listLaunchRunners({
    checkoutReadRunners: () => runners,
    listAgents: async () => [],
  } as never);
  expect({ ...listed[0].load, sampledAt: undefined }).toEqual({
    ...listed[1].load,
    sampledAt: undefined,
  });
  expect(listed[0].load).toMatchObject({
    sessions: 3,
    working: 1,
    cpuPercent: 25,
  });
  sampled = false;
  for (const entry of await directory.managementList()) {
    expect(entry).toMatchObject({ status: "online", health: sample });
  }
  available = false;
  for (const entry of await directory.managementList()) {
    expect(entry).toMatchObject({ status: "offline", health: sample });
  }
});
