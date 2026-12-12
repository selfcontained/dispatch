import { unavailableEngineCalls } from "../../runners/host.js";
import { CodexAutoResetService } from "../../agents/codex-auto-reset.js";
import { createRunnerUsage } from "../../agents/codex-reset.js";
import { createCodexResetCoordinator } from "../../agents/codex-reset.js";
import * as z from "zod/v4";
import type {
  AgentConfigResponse,
  AgentConfigUpdateRequest,
} from "@dispatch/shared";
import type { FastifyInstance } from "fastify";

import { getEnabledAgentTypes } from "../../agent-type-settings.js";
import {
  loadAgentUsage,
  toAgentConfigOptions,
} from "../../agents/usage-report.js";
import {
  assertModelSelectable,
  getAgentModelAvailability,
} from "../../shared/agent-models.js";
import { errorMessage } from "../../shared/lib/error-message.js";
import type { AgentRouteDeps } from "./shared.js";

const CONFIG_VALUE_MAX = 200;

/**
 * A live session's settings (model, effort, mode), what an agent has used,
 * and how much of their subscription plans the engines' logins have left.
 */
export async function registerAgentUsageRoutes(
  app: FastifyInstance,
  deps: AgentRouteDeps
): Promise<void> {
  const fallbackUsage = createRunnerUsage(unavailableEngineCalls);
  const providerPlans = deps.providerPlans ?? fallbackUsage!.providerPlans;

  app.get("/api/v1/agents/:id/config", async (request, reply) => {
    const id = (request.params as { id?: string }).id ?? "";
    const agent = await deps.agentManager.getAgent(id);
    if (!agent) return reply.code(404).send({ error: "Agent not found." });
    const options = deps.agentManager.getConfigOptions(id);
    const response: AgentConfigResponse = {
      running: options !== null,
      options: toAgentConfigOptions(
        options ?? [],
        getAgentModelAvailability(agent.type).disabled
      ),
    };
    return response;
  });

  app.put("/api/v1/agents/:id/config", async (request, reply) => {
    const id = (request.params as { id?: string }).id ?? "";
    const body = request.body as Partial<AgentConfigUpdateRequest> | null;
    const configId = typeof body?.configId === "string" ? body.configId : "";
    const value = typeof body?.value === "string" ? body.value : null;
    if (!configId || value === null || value.length > CONFIG_VALUE_MAX) {
      return reply
        .code(400)
        .send({ error: "configId and value are required." });
    }
    const agent = await deps.agentManager.getAgent(id);
    if (!agent) return reply.code(404).send({ error: "Agent not found." });
    const option = deps.agentManager
      .getConfigOptions(id)
      ?.find((candidate) => candidate.id === configId);
    if (option && option.role === "model") {
      try {
        assertModelSelectable(agent.type, value, String(option.current));
      } catch (error) {
        return reply.code(400).send({ error: errorMessage(error) });
      }
    }
    try {
      const options = await deps.agentManager.setConfigOption(
        id,
        configId,
        value
      );
      const response: AgentConfigResponse = {
        running: true,
        options: toAgentConfigOptions(
          options,
          getAgentModelAvailability(agent.type).disabled
        ),
      };
      return response;
    } catch (error) {
      return deps.handleAgentError(reply, error);
    }
  });

  app.get("/api/v1/agents/:id/usage", async (request, reply) => {
    const id = (request.params as { id?: string }).id ?? "";
    const agent = await deps.agentManager.getAgent(id);
    if (!agent) return reply.code(404).send({ error: "Agent not found." });
    const usage = await loadAgentUsage(deps.pool, {
      id: agent.id,
      cliSessionId: agent.cliSessionId ?? null,
    });
    const quota =
      agent.status === "running"
        ? deps.agentManager.getSessionQuota(id)
        : undefined;
    return quota && quota.engine === agent.type ? { ...usage, quota } : usage;
  });

  app.get("/api/v1/usage/plans", async (request) => {
    const force = (request.query as { force?: string }).force === "1";
    return providerPlans({ force, refreshAntigravity: force });
  });

  const redeem =
    deps.redeemCodexReset ??
    (deps.consumeCodexReset
      ? createCodexResetCoordinator({
          consume: deps.consumeCodexReset,
          providerPlans,
        })
      : fallbackUsage!.redeemCodexReset);
  async function consume(
    request: import("fastify").FastifyRequest,
    reply: import("fastify").FastifyReply,
    redeemReset = redeem
  ) {
    const parsed = z
      .object({ idempotencyKey: z.uuid().optional() })
      .safeParse(request.body ?? {});
    if (!parsed.success)
      return reply.code(400).send({ error: "idempotencyKey must be a UUID." });
    const result = await redeemReset(parsed.data.idempotencyKey);
    if (result.error) {
      return reply
        .code(
          [
            "not_signed_in",
            "reset_in_progress",
            "idempotency_capacity",
          ].includes(result.error.reason)
            ? 409
            : 502
        )
        .send({ error: result.error.message, reason: result.error.reason });
    }
    return result.outcome;
  }
  app.post("/api/v1/usage/codex/resets/consume", (request, reply) =>
    consume(request, reply)
  );
  app.get("/api/v1/agents/:id/usage/plans", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    if (!(await deps.agentManager.getAgent(id)))
      return reply.code(404).send({ error: "Agent not found." });
    const usage = await deps.usageForAgent?.(id);
    return (usage?.providerPlans ?? providerPlans)({
      force: (request.query as { force?: string }).force === "1",
      refreshAntigravity: (request.query as { force?: string }).force === "1",
    });
  });
  app.post(
    "/api/v1/agents/:id/usage/codex/resets/consume",
    async (request, reply) => {
      const id = (request.params as { id: string }).id;
      if (!(await deps.agentManager.getAgent(id)))
        return reply.code(404).send({ error: "Agent not found." });
      const usage = await deps.usageForAgent?.(id);
      return consume(request, reply, usage?.redeemCodexReset ?? redeem);
    }
  );
  app.get("/api/v1/runners/:id/usage/plans", async (request) => {
    const usage = deps.usageForRunner!((request.params as { id: string }).id);
    return usage.providerPlans({
      force: (request.query as { force?: string }).force === "1",
      refreshAntigravity: (request.query as { force?: string }).force === "1",
    });
  });
  app.post(
    "/api/v1/runners/:id/usage/codex/resets/consume",
    async (request, reply) => {
      const usage = deps.usageForRunner!((request.params as { id: string }).id);
      return consume(request, reply, usage.redeemCodexReset);
    }
  );

  const codexAutoReset =
    deps.codexAutoReset ??
    new CodexAutoResetService({
      pool: deps.pool,
      usageForRunner: (id) =>
        deps.usageForRunner ? deps.usageForRunner(id) : fallbackUsage,
    });
  const resolveDefaultRunnerId = () => deps.defaultRunnerId?.() ?? "default";
  const autoResetBodySchema = z.object({ enabled: z.boolean() });

  app.get("/api/v1/usage/codex/auto-reset", async () =>
    codexAutoReset.getSettings(resolveDefaultRunnerId())
  );
  app.put("/api/v1/usage/codex/auto-reset", async (request, reply) => {
    const parsed = autoResetBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "enabled must be a boolean." });
    }
    return codexAutoReset.setEnabled(
      resolveDefaultRunnerId(),
      parsed.data.enabled
    );
  });
  app.get("/api/v1/runners/:id/usage/codex/auto-reset", async (request) => {
    const runnerId = (request.params as { id: string }).id;
    return codexAutoReset.getSettings(runnerId);
  });
  app.put(
    "/api/v1/runners/:id/usage/codex/auto-reset",
    async (request, reply) => {
      const runnerId = (request.params as { id: string }).id;
      const parsed = autoResetBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "enabled must be a boolean." });
      }
      return codexAutoReset.setEnabled(runnerId, parsed.data.enabled);
    }
  );
}
