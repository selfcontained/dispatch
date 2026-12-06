import Fastify from "fastify";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  beginArchive,
  executeArchive,
  deleteAgentDirect,
} from "./helpers/archive.js";
import { registerAgentCrudRoutes } from "../src/routes/agents/crud-routes.js";
import { createMcpHandlers } from "../src/server/mcp-handlers.js";
import { archiveParityHarness, type Kind } from "./helpers/archive-parity.js";

// Independent oracle: main's documented model, not the implementation's predicate.
const decisions = [
  { state: "clean", mode: "auto", retained: false },
  { state: "clean", mode: "keep", retained: true },
  { state: "clean", mode: "force", retained: false },
  { state: "uncommitted", mode: "auto", retained: true },
  { state: "uncommitted", mode: "keep", retained: true },
  { state: "uncommitted", mode: "force", retained: false },
  { state: "unmerged", mode: "auto", retained: true },
  { state: "unmerged", mode: "keep", retained: true },
  { state: "unmerged", mode: "force", retained: false },
] as const;
const cases = (
  ["Local folder", "Local repository", "runner"] as Kind[]
).flatMap((kind) =>
  (["UI/API", "MCP", "cascade"] as const).flatMap((origin) =>
    decisions.map((decision) => ({ ...decision, kind, origin }))
  )
);
let harness: Awaited<ReturnType<typeof archiveParityHarness>>;
beforeAll(async () => {
  harness = await archiveParityHarness();
});
afterAll(async () => {
  await harness?.close();
});

it.each(cases)(
  "$kind / $origin / $state / $mode",
  async ({ kind, origin, state, mode, retained }) => {
    const f = await harness.fixture(kind);
    try {
      f.setState(state);
      const observed = await f.runner.call("workspace.observe", {
        session: f.session,
      });
      expect(observed.checkout?.unmerged).toBe(state === "unmerged");
      expect(Boolean(observed.checkout?.uncommittedFiles.length)).toBe(
        state === "uncommitted"
      );
      expect(await f.retired()).toBe(false);

      if (origin === "UI/API") {
        // Real HTTP route. UI choice presentation is covered by the unchanged
        // real dialog tests; this exercises the API after a mode is selected.
        const app = Fastify();
        let work: Promise<void> | undefined;
        await registerAgentCrudRoutes(app, {
          agentManager: {
            beginArchive: (id: string, selected: typeof mode) =>
              beginArchive(f.deps, id, selected),
            executeArchive: (id: string, callbacks: typeof f.callbacks) =>
              executeArchive(f.deps, id, callbacks),
          },
          projectAgentForClient: (agent: unknown) => agent,
          publishUiEvent: () => {},
          onArchivedAgentsDeleted: () => {},
          onArchiveError: (_id: string, error: unknown) => f.errors.push(error),
          trackArchivePromise: (_id: string, request: Promise<void>) => {
            work = request;
          },
          handleAgentError: (reply: any, error: Error) =>
            reply.code(500).send({ error: error.message }),
        } as never);
        try {
          const response = await app.inject({
            method: "DELETE",
            url: `/api/v1/agents/${f.id}${mode === "auto" ? "" : `?cleanupWorktree=${mode}`}`,
          });
          expect(response.statusCode, response.body).toBe(202);
          await work;
        } finally {
          await app.close();
        }
      } else if (origin === "MCP") {
        let selected: string | undefined;
        const handlers = createMcpHandlers({
          pool: f.deps.pool,
          agentManager: { getAgent: async () => f.agent },
          jobService: { getActiveRunForAgent: async () => null },
          beginBackgroundArchive: async (id: string, choice: typeof mode) => {
            selected = choice;
            return beginArchive(f.deps, id, choice);
          },
        } as never);
        // Omit auto to pin main's default. As in the lifecycle runtime, teardown
        // happens after the tool returns; the typed runner supplies checkout facts.
        await handlers.archiveAgent(f.id, {
          agentId: f.id,
          ...(mode === "auto" ? {} : { cleanupWorktree: mode }),
        });
        expect(selected).toBe(mode);
        await executeArchive(f.deps, f.id, f.callbacks);
      } else {
        // A cascade is the parent's decision, never a child's Keep choice.
        expect(await deleteAgentDirect(f.deps, f.id)).toEqual([f.id]);
        expect(f.agent.archiveCleanupMode).toBe("force");
      }
      const kept = origin === "cascade" ? false : retained;
      expect(f.errors).toEqual([]);
      expect(f.deleted()).toBe(true);
      expect(f.pending()).toBe(false);
      expect(f.state.checkoutExists, "checkout decision").toBe(kept);
      expect(f.state.branchExists, "Dispatch-created branch").toBe(kept);
      const releases = f.calls.filter(
        (call) => call.op === "workspace.release"
      );
      expect(releases).toHaveLength(kept ? 0 : 1);
      if (!kept)
        expect(releases[0]!.input).toMatchObject({
          session: f.id,
          deleteBranch: true,
          originalBranch: f.branch,
        });
      expect(
        f.calls.filter((call) => call.op === "session.retire")
      ).toMatchObject([{ input: { session: f.session } }]);
      expect(
        f.calls.find((call) => call.op === "session.retire")?.input
      ).not.toMatchObject({ checkoutPending: true });
      expect(await f.retired()).toBe(true);
    } finally {
      await f.cleanup().catch(() => {});
    }
  }
);

it.each(["Local folder", "Local repository", "runner"] as Kind[])(
  "%s preserves a user branch when force removes its checkout",
  async (kind) => {
    const f = await harness.fixture(kind, true);
    try {
      expect(await deleteAgentDirect(f.deps, f.id)).toEqual([f.id]);
      expect(f.errors).toEqual([]);
      expect(f.pending()).toBe(false);
      expect(f.state.checkoutExists).toBe(false);
      expect(f.state.branchExists).toBe(true);
      expect(
        f.calls.find((call) => call.op === "workspace.release")?.input
      ).toMatchObject({
        session: f.id,
        deleteBranch: false,
        originalBranch: f.branch,
      });
      expect(
        f.calls.filter((call) => call.op === "session.retire")
      ).toMatchObject([{ input: { session: f.session } }]);
      expect(
        f.calls.find((call) => call.op === "session.retire")?.input
      ).not.toMatchObject({ checkoutPending: true });
      expect(await f.retired()).toBe(true);
    } finally {
      await f.cleanup().catch(() => {});
    }
  }
);

it("preserves a pending binding and never retires another session", async () => {
  const f = await harness.fixture("Local folder");
  try {
    await f.runner.call("session.retire", {
      session: sessionFromWire("agt_other"),
    });
    expect(await f.retired()).toBe(false);
    await expect(
      f.runner.call("workspace.describe", {
        session: sessionFromWire("agt_other"),
      })
    ).rejects.toMatchObject({ code: "not_found" });
    await f.runner.call("session.retire", {
      session: f.session,
      checkoutPending: true,
    });
    expect(await f.retired()).toBe(false);
    await f.runner.call("session.retire", { session: f.session });
    expect(await f.retired()).toBe(true);
  } finally {
    await f.cleanup();
  }
});
