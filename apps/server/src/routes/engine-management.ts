import {
  isLoginEngine,
  type EngineAuthStatus,
  type EngineLogin,
} from "@dispatch/shared";
import { ACP_ENGINE_IDS } from "@dispatch/runner-protocol/host";
import { defaultEngineScope } from "../runners/host.js";
import { engineScopeForRunner } from "../runners/host.js";
import { PLUGIN_AGENT_TYPES } from "../shared/agent-types.js";
import {
  ENGINE_INSTALL_COMMANDS,
  isEngineCapabilityOperation,
  isEngineOperation,
} from "@dispatch/runner-protocol/engine-management";
import type { FastifyInstance, FastifyRequest } from "fastify";
import * as z from "zod/v4";

import { EngineManager, type EngineScope } from "../runners/host.js";
import type { PublishUiEvent } from "../server/ui-events.js";

const scopeSchema = z
  .object({ runnerId: z.string().min(1).max(128) })
  .transform(({ runnerId }) => engineScopeForRunner(runnerId));

function parseScopeQuery(query: unknown): EngineScope | null {
  const parsed = scopeSchema.safeParse(query ?? {});
  return parsed.success ? parsed.data : null;
}

const engineOperationSchema = z.union([
  z.object({ type: z.literal("status") }),
  z.object({
    type: z.literal("install"),
    engine: z.enum(["claude", "codex", "opencode", "antigravity"]),
  }),
  z.object({
    type: z.literal("update"),
    engine: z.enum(["claude", "codex", "opencode", "antigravity"]),
  }),
  z.object({
    type: z.literal("login_start"),
    engine: z.enum(["claude", "codex", "opencode", "antigravity"]),
    restart: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("login_submit"),
    loginId: z.string().min(1).max(128),
    code: z.string().min(1).max(2000),
  }),
  z.object({
    type: z.literal("login_cancel"),
    loginId: z.string().min(1).max(128),
  }),
  z.object({
    type: z.literal("login_status"),
    loginId: z.string().min(1).max(128),
  }),
]);

const operationBodySchema = z.object({
  scope: scopeSchema,
  operation: engineOperationSchema,
});

// Browser cards look up the current login by engine, on any placement. The
// manager resolves its ID before sending login_status to the runner.
const currentLoginSchema = z.object({
  scope: scopeSchema,
  operation: z.object({
    type: z.literal("login_status"),
    engine: z.enum(["claude", "codex", "antigravity"]),
    loginId: z.undefined(),
  }),
});

/**
 * Engine install/update/sign-in for a placement: this machine's runner or a
 * named enrolled one. The one engine route set; main's `/system/engines`
 * sign-in routes are its aliases for the local placement. Ordinary `/api`
 * routes — the global auth hook protects them like every other control
 * route. Backed by `EngineManager`, which sends each placement's inventory
 * and sign-in to its runner.
 */
export async function registerEngineManagementRoutes(
  app: FastifyInstance,
  manager: EngineManager,
  options: {
    enabledAgentTypes?: () => Promise<readonly string[]>;
    canManageEngineUpdates?: (request: FastifyRequest) => Promise<boolean>;
    publishUiEvent?: PublishUiEvent;
  } = {}
): Promise<void> {
  await registerLegacyEngineUpdateRoutes(
    app,
    manager,
    () => defaultEngineScope({}),
    options.canManageEngineUpdates
  );
  app.get("/api/v1/engine-management/status", async (request, reply) => {
    const scope = parseScopeQuery(request.query);
    if (!scope)
      return reply.code(400).send({ error: "Invalid or missing scope." });
    return {
      engines: await manager.presentation(scope),
      canManage: (await options.canManageEngineUpdates?.(request)) ?? false,
    };
  });
  app.get("/api/v1/engine-management/auth", async (request, reply) => {
    const scope = parseScopeQuery(request.query);
    if (!scope)
      return reply.code(400).send({ error: "Invalid or missing scope." });
    return { engines: await manager.signInStatus(scope) };
  });
  app.get("/api/v1/engine-management/plugins", async (request, reply) => {
    const scope = parseScopeQuery(request.query);
    if (!scope)
      return reply.code(400).send({ error: "Invalid or missing scope." });
    const enabled = (await options.enabledAgentTypes?.()) ?? PLUGIN_AGENT_TYPES;
    const query = request.query as { refresh?: string };
    return {
      statuses: await manager.plugins(
        scope,
        PLUGIN_AGENT_TYPES.filter((engine) => enabled.includes(engine)),
        query.refresh === "true" || query.refresh === "1"
      ),
    };
  });

  app.get("/api/v1/engine-management/inventory", async (request, reply) => {
    const scope = parseScopeQuery(request.query);
    if (!scope) {
      return reply.code(400).send({ error: "Invalid or missing scope." });
    }
    return readEngineInventory(manager, scope);
  });

  app.get("/api/v1/engine-management/operations", async (request, reply) => {
    const scope = parseScopeQuery(request.query);
    if (!scope)
      return reply.code(400).send({ error: "Invalid scope or operation." });
    return { operations: await manager.operations(scope) };
  });

  app.post("/api/v1/engine-management/operations", async (request, reply) => {
    try {
      return await executeEngineOperation(
        manager,
        request.body,
        options.enabledAgentTypes,
        options.publishUiEvent
      );
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 400)
        return reply.code(400).send({ error: (error as Error).message });
      throw error;
    }
  });
}

export async function readEngineInventory(
  manager: EngineManager,
  scope: EngineScope
) {
  const entries = await manager.inventory(scope);
  return {
    entries:
      entries?.map((entry) => ({
        ...entry,
        install: ENGINE_INSTALL_COMMANDS[entry.id],
      })) ?? null,
  };
}

export async function executeEngineOperation(
  manager: EngineManager,
  input: unknown,
  enabledAgentTypes?: () => Promise<readonly string[]>,
  publishUiEvent?: PublishUiEvent
) {
  const current = currentLoginSchema.safeParse(input);
  if (current.success) {
    return {
      ack: await manager.currentLogin(
        current.data.scope,
        current.data.operation.engine
      ),
    };
  }
  const candidate = (input ?? {}) as Record<string, unknown>;
  const operation = candidate.operation;
  if (isEngineOperation(operation) && isEngineCapabilityOperation(operation)) {
    const scope = scopeSchema.safeParse(candidate.scope);
    if (!scope.success) {
      throw Object.assign(new Error("Invalid scope or operation."), {
        statusCode: 400,
      });
    }
    if (
      (operation.type === "plugin_status" ||
        operation.type === "plugin_install" ||
        operation.type === "plugin_update") &&
      !(
        await (enabledAgentTypes?.() ?? Promise.resolve(PLUGIN_AGENT_TYPES))
      ).includes(operation.engine)
    )
      throw Object.assign(
        new Error(`${operation.engine} is not an enabled agent type.`),
        { statusCode: 400 }
      );
    if (
      operation.type === "plugin_install" ||
      operation.type === "plugin_update"
    ) {
      const installing = operation.type === "plugin_install";
      publishUiEvent?.({
        type: "engine_action.changed",
        runnerId: scope.data.runnerId,
        engine: operation.engine,
        action: operation.type,
        phase: "running",
        label: installing ? "Installing plugin…" : "Updating plugin…",
      });
      try {
        const ack = await manager.rpc(scope.data, operation);
        publishUiEvent?.({
          type: "engine_action.changed",
          runnerId: scope.data.runnerId,
          engine: operation.engine,
          action: operation.type,
          phase: ack.ok ? "done" : "failed",
          label: ack.ok
            ? installing
              ? "Plugin installed"
              : "Plugin updated"
            : installing
              ? "Couldn’t install plugin"
              : "Couldn’t update plugin",
          ...(ack.ok ? {} : { error: ack.error }),
        });
        return { ack };
      } catch (error) {
        publishUiEvent?.({
          type: "engine_action.changed",
          runnerId: scope.data.runnerId,
          engine: operation.engine,
          action: operation.type,
          phase: "failed",
          label: installing
            ? "Couldn’t install plugin"
            : "Couldn’t update plugin",
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }
    return { ack: await manager.rpc(scope.data, operation) };
  }
  const body = operationBodySchema.safeParse(input);
  if (!body.success) {
    throw Object.assign(new Error("Invalid scope or operation."), {
      statusCode: 400,
    });
  }
  if (
    body.data.operation.type === "install" ||
    body.data.operation.type === "update"
  ) {
    const installing = body.data.operation.type === "install";
    publishUiEvent?.({
      type: "engine_action.changed",
      runnerId: body.data.scope.runnerId,
      engine: body.data.operation.engine,
      action: body.data.operation.type,
      phase: "starting",
      label: installing ? "Starting install…" : "Starting update…",
      step: 0,
      totalSteps: 4,
    });
    try {
      const ack = await manager.rpc(body.data.scope, body.data.operation);
      if (!ack.ok) {
        publishUiEvent?.({
          type: "engine_action.changed",
          runnerId: body.data.scope.runnerId,
          engine: body.data.operation.engine,
          action: body.data.operation.type,
          phase: "failed",
          label: installing ? "Install failed" : "Update failed",
          error: ack.error,
        });
      }
      return { ack };
    } catch (error) {
      publishUiEvent?.({
        type: "engine_action.changed",
        runnerId: body.data.scope.runnerId,
        engine: body.data.operation.engine,
        action: body.data.operation.type,
        phase: "failed",
        label: installing ? "Install failed" : "Update failed",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
  const ack = await manager.rpc(body.data.scope, body.data.operation);
  return { ack };
}

/** Main's URLs are compatibility registrations over the same engine service. */
export async function registerLegacyEngineUpdateRoutes(
  app: FastifyInstance,
  manager: Pick<EngineManager, "presentation" | "startUpdate">,
  scope: () => EngineScope,
  canManage?: (request: FastifyRequest) => Promise<boolean>
) {
  app.get("/api/v1/system/engines", async (request) => ({
    canManage: (await canManage?.(request)) ?? false,
    engines: await manager.presentation(scope()),
  }));
  app.post("/api/v1/system/engines/:engine/update", async (request, reply) => {
    const { engine } = request.params as { engine: string };
    if (
      !(ACP_ENGINE_IDS as readonly string[]).includes(engine) ||
      request.body != null
    )
      return reply
        .code(400)
        .send({ error: "Provide only a supported engine ID in the URL." });
    const target = scope();
    try {
      const operation = await manager.startUpdate(
        target,
        engine as (typeof ACP_ENGINE_IDS)[number]
      );
      return reply.code(202).send({ operation });
    } catch (error) {
      return reply.code(409).send({
        error: error instanceof Error ? error.message : "Update unavailable.",
      });
    }
  });
}

const startBodySchema = z.object({ restart: z.boolean().optional() });
const codeBodySchema = z.object({ code: z.string().min(1).max(2000) });

/** A sign-in ack as main's route answered it. */
function answer(
  reply: { code(status: number): { send(body: unknown): unknown } },
  ack: Awaited<ReturnType<EngineManager["login"]>>
) {
  if (!ack.ok || !ack.login)
    return reply.code(404).send({ error: "Sign-in not found." });
  return { login: ack.login as EngineLogin };
}

/**
 * main's engine sign-in routes: aliases of the engine-management routes for
 * the local placement, with main's paths, bodies, status codes and text.
 * The sign-in itself runs on the local runner (see EngineManager).
 */
export async function registerEngineLoginRoutes(
  app: FastifyInstance,
  manager: EngineManager,
  defaultScope: () => EngineScope
): Promise<void> {
  app.addHook("onClose", async () => manager.closeLogins(defaultScope()));

  app.get(
    "/api/v1/system/engines/auth",
    async (): Promise<{ engines: EngineAuthStatus[] }> => ({
      engines: await manager.signInStatus(defaultScope()),
    })
  );

  // What a page shows for an engine's sign-in, including after a reload.
  app.get("/api/v1/system/engines/:engine/login", async (request, reply) => {
    const { engine } = request.params as { engine: string };
    if (!isLoginEngine(engine)) {
      return reply.code(404).send({ error: "No sign-in for that engine." });
    }
    const ack = await manager.currentLogin(defaultScope(), engine);
    return { login: ack.ok ? ((ack.login as EngineLogin) ?? null) : null };
  });

  app.post("/api/v1/system/engines/:engine/login", async (request, reply) => {
    const { engine } = request.params as { engine: string };
    if (!isLoginEngine(engine)) {
      return reply.code(404).send({ error: "No sign-in for that engine." });
    }
    const body = startBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: "Invalid body." });
    }
    const ack = await manager.login(defaultScope(), {
      type: "login_start",
      engine,
      ...body.data,
    });
    if (!ack.ok || !ack.login)
      throw new Error(ack.ok ? "No sign-in." : ack.error);
    return { login: ack.login as EngineLogin } satisfies {
      login: EngineLogin;
    };
  });

  app.get("/api/v1/system/engines/logins/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    return answer(
      reply,
      await manager.login(defaultScope(), { type: "login_status", loginId: id })
    );
  });

  app.post("/api/v1/system/engines/logins/:id/code", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = codeBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: "Paste the code to continue." });
    }
    return answer(
      reply,
      await manager.login(defaultScope(), {
        type: "login_submit",
        loginId: id,
        code: body.data.code,
      })
    );
  });

  app.delete("/api/v1/system/engines/logins/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    return answer(
      reply,
      await manager.login(defaultScope(), { type: "login_cancel", loginId: id })
    );
  });
}
