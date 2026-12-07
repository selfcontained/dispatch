import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { RunnerRequestError } from "../src/runners/host.js";
import { registerRunnerRoutes, softwareView } from "../src/routes/runners.js";

it.each([
  ["dev", "aaaaaaa", "1.8.0", "bbbbbbb", false, false],
  ["1.7.0", "aaaaaaa", "dev", "bbbbbbb", false, false],
  ["2.0.0-beta.3", "aaaaaaa", "2.0.0-beta.4", "bbbbbbb", true, false],
  ["2.0.0-beta.4", "aaaaaaa", "2.0.0", "bbbbbbb", true, false],
  ["1.8.2", "aaaaaaa", "2.0.0-beta.1", "bbbbbbb", true, false],
  ["2.0.0", "aaaaaaa", "2.0.0-beta.4", "bbbbbbb", false, false],
  ["2.0.0-beta.4", "aaaaaaa", "2.0.0-beta.3", "bbbbbbb", false, false],
  ["2.0.0-beta.10", "aaaaaaa", "2.0.0-beta.9", "bbbbbbb", false, false],
  ["1.7.0", "aaaaaaa", "1.8.0", "bbbbbbb", true, false],
  ["2.0.0-beta.9", "aaaaaaa", "2.0.0-beta.10", "bbbbbbb", true, false],
  ["1.8.0", "aaaaaaa", "1.8.0", "bbbbbbb", true, false],
  ["1.8.0", "bbbbbbb", "1.8.0", "bbbbbbbbbb", false, true],
  ["1.9.0", "aaaaaaa", "1.8.0", "bbbbbbb", false, false],
])(
  "reports %s against %s on the server",
  (version, revision, wanted, target, available, current) => {
    expect(
      softwareView(
        { version, revision },
        { version: wanted, revision: target },
        "install"
      )
    ).toMatchObject({
      version: wanted,
      updateAvailable: available,
      upToDate: current,
      command: "install",
    });
  }
);

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
it.each([
  undefined,
  { reason: "gh_missing" as const, ghVersion: null, minimum: "2.57.0" },
  { reason: "verification_failed" as const },
])(
  "preserves manual commands or blocked downloads for enrolled runners",
  async (blocked) => {
    const app = Fastify();
    apps.push(app);
    const endpoint = vi.fn(async () => ({ origin: "https://runner.example" }));
    await registerRunnerRoutes(app, {
      runners: {
        list: async () => [
          {
            id: "built-in",
            name: "Local",
            status: "online",
            updateMode: "with-dispatch",
            health: { version: "1.7.0", revision: "aaaaaaa" },
          },
          {
            id: "remote",
            name: "Linux",
            status: "online",
            updateMode: "self",
            health: { version: "1.7.0", revision: "aaaaaaa" },
          },
        ],
        artifactEndpoint: endpoint,
      } as never,
      software: {
        build: { version: "1.8.0", revision: "bbbbbbb" },
        artifacts: {
          enabled: true,
          blocked: () => blocked,
          preparationFailed: () => false,
        },
      },
    });
    const response = (await app.inject("/api/runners")).json();
    expect(response.runners[0].update).toEqual({ mode: "with-dispatch" });
    const software = response.runners[1].update.software;
    expect(software).toMatchObject({ updateAvailable: true, upToDate: false });
    if (blocked) {
      expect(software.blocked).toEqual(blocked);
      expect(software.command).toBeNull();
      expect(endpoint).not.toHaveBeenCalled();
    } else expect(software.command).toContain("https://runner.example");
  }
);

it.each(["endpoint", "origin", "fallback"] as const)(
  "keeps runner management available on %s failure",
  async (failure) => {
    const app = Fastify();
    apps.push(app);
    await registerRunnerRoutes(app, {
      runners: {
        list: async () => [
          {
            id: "remote",
            name: "Linux",
            status: "online",
            health: { version: "1.7.0", revision: "aaaaaaa" },
          },
        ],
        artifactEndpoint: async () => {
          if (failure === "endpoint") throw new Error("listener unavailable");
          if (failure === "fallback")
            throw new RunnerRequestError(409, "no listener");
          return { origin: "not an origin" };
        },
      } as never,
      software: {
        build: { version: "1.8.0", revision: "bbbbbbb" },
        artifacts: {
          enabled: true,
          blocked: () => undefined,
          preparationFailed: () => false,
        },
      },
    });
    const response = await app.inject({
      url: "/api/runners",
      headers: { host: "invalid host" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().runners[0].update.software.command).toBeNull();
  }
);
