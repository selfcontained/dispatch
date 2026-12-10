import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RunnerUpdateIneligible } from "@dispatch/runner-host";
import { createTestSnapshots } from "./helpers/runner-host-public.js";
import { registerRunnerRoutes } from "../src/routes/runners.js";

let app: ReturnType<typeof Fastify> | undefined;
afterEach(async () => {
  await app?.close();
});

const runner = (id: string, status: string) => ({
  id,
  name: id,
  status,
});

async function routes() {
  const updates = {
    setAutomatic: vi.fn(async () => {}),
    request: vi.fn(async () => ({ attemptId: "attempt" })),
    forceUpdate: vi.fn(async () => ({ attemptId: "forced" })),
    view: vi.fn((id: string) =>
      id === "plain"
        ? undefined
        : { available: { version: "1.2.3", action: "update" } }
    ),
  };
  app = Fastify();
  app.addHook("onRequest", async (request, reply) => {
    if (
      request.method === "PATCH" &&
      request.headers.authorization !== "Bearer test"
    )
      return reply.code(401).send();
  });
  await registerRunnerRoutes(app, {
    runners: {
      list: async () => [
        runner("capable", "online"),
        runner("plain", "online"),
        runner("gone", "revoked"),
      ],
    } as never,
    updates: updates as never,
  });
  return { app, updates };
}

describe("runner update routes", () => {
  it("requires auth and a boolean to change a runner's update policy", async () => {
    const { app, updates } = await routes();
    const patch = (payload: object, auth: boolean) =>
      app.inject({
        method: "PATCH",
        url: "/api/v1/runners/capable/update-policy",
        headers: auth ? { authorization: "Bearer test" } : {},
        payload,
      });
    expect((await patch({ automatic: false }, false)).statusCode).toBe(401);
    expect((await patch({ automatic: "false" }, true)).statusCode).toBe(400);
    expect(updates.setAutomatic).not.toHaveBeenCalled();
    expect((await patch({ automatic: false }, true)).json()).toEqual({
      automatic: false,
    });
    expect(updates.setAutomatic).toHaveBeenCalledWith("capable", false);
  });

  it("returns the attempt", async () => {
    const { app, updates } = await routes();
    const reply = await app.inject({
      method: "POST",
      url: "/api/v1/runners/capable/update",
      payload: { action: "retry" },
    });
    expect(reply.statusCode).toBe(202);
    expect(reply.json()).toEqual({ attemptId: "attempt" });
    // Answered once accepted, not once the build is ready.
    expect(updates.request).toHaveBeenCalledWith("capable", "retry", {
      hold: true,
    });
  });

  it("returns an eligibility error with its code and the attempt in the way", async () => {
    const { app, updates } = await routes();
    updates.request.mockRejectedValueOnce(
      new RunnerUpdateIneligible("update_in_progress", "running")
    );
    const reply = await app.inject({
      method: "POST",
      url: "/api/v1/runners/capable/update",
      payload: { action: "update" },
    });
    expect(reply.statusCode).toBe(409);
    expect(reply.json()).toEqual({
      error: "An update is already running on this runner.",
      code: "update_in_progress",
      attemptId: "running",
    });
  });

  it.each([undefined, "waiting"])(
    "forces only when asked to, with attempt %s",
    async (attemptId) => {
      const { app, updates } = await routes();
      const post = (action: string) =>
        app.inject({
          method: "POST",
          url: "/api/v1/runners/capable/update",
          payload: { action, attemptId },
        });
      await post("update");
      expect(updates.forceUpdate).not.toHaveBeenCalled();
      const reply = await post("force");
      expect(reply.statusCode).toBe(202);
      expect(reply.json()).toEqual({ attemptId: "forced" });
      expect(updates.forceUpdate).toHaveBeenCalledWith("capable", attemptId, {
        hold: true,
      });
      expect(updates.request).toHaveBeenCalledTimes(1);
    }
  );

  it("refuses a malformed force", async () => {
    const { app, updates } = await routes();
    const reply = await app.inject({
      method: "POST",
      url: "/api/v1/runners/capable/update",
      payload: { action: "force", attemptId: 7 },
    });
    expect(reply.statusCode).toBe(400);
    expect(updates.forceUpdate).not.toHaveBeenCalled();
  });

  it("reports a uniform update mode and optional availability", async () => {
    const { app } = await routes();
    const { runners } = (await app.inject("/api/v1/runners")).json();
    expect(runners).toMatchObject([
      {
        ...runner("capable", "online"),
        update: {
          mode: "self",
          available: { version: "1.2.3", action: "update" },
        },
      },
      { ...runner("plain", "online"), update: { mode: "self" } },
      { ...runner("gone", "revoked"), update: { mode: "self" } },
    ]);
    expect(runners[1].update).not.toHaveProperty("available");
    expect(runners[2].capabilities.revoke).toBe(false);
  });
});

describe("runner management routes", () => {
  it("renames through the runner service and passes its refusals on", async () => {
    const { RunnerRequestError } = await import("@dispatch/runner-host");
    const rename = vi.fn(async (_id: string, name: unknown) => {
      if (name === "taken")
        throw new RunnerRequestError(
          409,
          'A runner named "taken" already exists.'
        );
    });
    app = Fastify();
    await registerRunnerRoutes(app, { runners: { rename } as never });
    const patch = (name: unknown) =>
      app!.inject({
        method: "PATCH",
        url: "/api/runners/rnr_1",
        payload: { name },
      });
    const ok = await patch("Build box");
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ id: "rnr_1", name: "Build box" });
    expect(rename).toHaveBeenCalledWith("rnr_1", "Build box");
    expect((await patch("taken")).statusCode).toBe(409);
  });

  it("lists Local's engines from its snapshot, like any runner's", async () => {
    const entries = [
      {
        id: "codex",
        label: "Codex",
        installed: true,
        signedIn: false,
        version: "0.1.0",
        actions: ["login"],
      },
    ];
    const snapshots = createTestSnapshots(null);
    snapshots.set("local", "engines", entries);
    app = Fastify();
    await registerRunnerRoutes(app, {
      directory: {
        managementList: async () => [
          {
            id: "local",
            name: "Local",
            status: "online",
            isDefault: true,
            capabilities: {
              revoke: false,
              rename: false,
              ideOpen: true,
              repositoryPicker: true,
            },
            updateMode: "with-dispatch",
            engineScope: { runnerId: "local" },
            launchFields: {},
            engineManagement: true,
            githubManagement: true,
          },
        ],
      } as never,
      snapshots,
    });
    const reply = await app.inject({ method: "GET", url: "/api/runners" });
    expect(reply.json().runners[0]).toMatchObject({
      id: "local",
      engines: entries,
    });
    expect(reply.json().runners[0].actions).toEqual([]);
  });
});
