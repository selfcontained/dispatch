import "./setup-runner-identity.js";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { registerRunnerRoutes } from "../src/routes/runners.js";

it("serializes the same public runner fields for every implementation", async () => {
  const app = Fastify();
  try {
    await registerRunnerRoutes(app, {
      directory: {
        managementList: async () => [
          {
            id: "local",
            name: "Local",
            status: "online",
            kind: "local",
            isDefault: true,
            builtIn: true,
            updateMode: "with-dispatch",
            engineManagement: true,
            githubManagement: true,
            launchFields: {},
            capabilities: {
              revoke: false,
              rename: false,
              ideOpen: true,
              repositoryPicker: true,
            },
          },
          {
            id: "rnr_peer",
            name: "Peer",
            status: "online",
            isDefault: false,
            builtIn: false,
            engineManagement: true,
            githubManagement: true,
            actions: ["rename", "revoke"],
            automaticUpdates: true,
            launchFields: { runner: "rnr_peer" },
            capabilities: {
              revoke: true,
              rename: true,
              ideOpen: false,
              repositoryPicker: false,
            },
          },
        ],
      } as never,
    });
    const response = await app.inject({ method: "GET", url: "/api/runners" });
    expect(response.statusCode).toBe(200);
    const [first, second] = response.json().runners;
    expect(Object.keys(first).sort()).toEqual(Object.keys(second).sort());
    for (const runner of [first, second]) {
      for (const key of [
        "kind",
        "launchFields",
        "engineScope",
        "locator",
        "checkoutOnServerHost",
      ])
        expect(runner).not.toHaveProperty(key);
    }
    expect(first.engines).toBeNull();
    expect(second.engines).toBeNull();
    expect(first.builtIn).toBe(true);
    expect(second.builtIn).toBe(false);
    expect(first.capabilities.revoke).toBe(false);
    expect(first.update.mode).toBe("with-dispatch");
  } finally {
    await app.close();
  }
});

it("keeps runner behavior fields identical when only the identity label changes", async () => {
  const app = Fastify();
  const entry = {
    id: "opaque-runner",
    name: "Runner",
    status: "online",
    isDefault: true,
    engineManagement: true,
    githubManagement: true,
    capabilities: {
      revoke: true,
      rename: true,
      ideOpen: false,
      repositoryPicker: true,
    },
    updateMode: "self",
  };
  try {
    await registerRunnerRoutes(app, {
      directory: {
        managementList: async () => [
          { ...entry, builtIn: true },
          { ...entry, builtIn: false },
        ],
      } as never,
    });
    const response = await app.inject({ method: "GET", url: "/api/runners" });
    expect(response.statusCode).toBe(200);
    const [
      { builtIn: firstLabel, ...first },
      { builtIn: secondLabel, ...second },
    ] = response.json().runners;
    expect([firstLabel, secondLabel]).toEqual([true, false]);
    expect(first).toEqual(second);
  } finally {
    await app.close();
  }
});
