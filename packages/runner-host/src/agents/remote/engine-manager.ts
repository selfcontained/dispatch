import {
  applied,
  mutationOutcome,
  RunnerCallError,
} from "@dispatch/runner-protocol/contract";

import type {
  AgentModelOption,
  RunnerUsage,
  EnginePorts,
  EngineUpdateOperations,
} from "../../ports.js";
import {
  PLUGIN_ENGINES,
  type PluginEngine,
} from "@dispatch/runner-protocol/plugin-engines";
import { PLUGIN_ID } from "@dispatch/runner-protocol/distribution";

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import type { RunnerEngine } from "@dispatch/runner-protocol";

import {
  LOGIN_ENGINES,
  isLoginEngine,
  type EngineAuthStatus,
  type EngineLogin,
  type EngineLoginEngine,
} from "@dispatch/runner-protocol/engine-sign-in";
import {
  engineScopeKey,
  isEngineCapabilityOperation,
  type EngineInventoryEntry,
  type EngineOperation,
  type EngineOperationAck,
  type EngineScope,
} from "@dispatch/runner-protocol/engine-management";

import type { AcpEngineId } from "@dispatch/runner-protocol/host";

import type { EngineCalls } from "../../runners/engine-calls.js";
import {
  snapshotRunnerId,
  type RunnerSnapshots,
} from "../../runners/snapshots.js";

/**
 * One place to read engine status and run install/update/sign-in, for any
 * placement. The inventory (`engine.list`) and sign-in (`engine.login.*`)
 * go through the placement's runner transport on both carriers.
 * Install/update use the same durable coordinator for every target. This class has
 * no socket of its own.
 */

export type { EngineScope };

const LABELS: Record<RunnerEngine, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

type StoredStatus = Omit<
  Awaited<ReturnType<EnginePorts["engineStatusPresentation"]>>[number],
  "update"
> & {
  update: Omit<
    Awaited<
      ReturnType<EnginePorts["engineStatusPresentation"]>
    >[number]["update"],
    "operation"
  >;
};
const PENDING_RECHECKS = 6;
const PENDING_RECHECK_MS = 5_000;
type StoredPlugin = { agentType: PluginEngine; [field: string]: unknown };

export type EngineManagerChangeListener = (
  entries: EngineInventoryEntry[]
) => void;

export class EngineManager {
  private readonly events = new EventEmitter();
  private readonly inventories = new Map<
    string,
    {
      value?: EngineInventoryEntry[] | null;
      updatedAt: number;
      pending?: Promise<EngineInventoryEntry[] | null>;
    }
  >();

  invalidateInventory(scope: EngineScope): void {
    const key = engineScopeKey(scope);
    for (const cached of this.inventories.keys())
      if (cached.startsWith(`${key}\0`)) this.inventories.delete(cached);
  }

  /**
   * Re-read everything the snapshot holds for a scope from its runner: the
   * server-driven refresh (connect, interval, after an action). Screens never
   * call this; they read the snapshot.
   */
  async refresh(scope: EngineScope, after = false): Promise<void> {
    const snapshots = this.deps.snapshots;
    if (!snapshots) return;
    const id = snapshotRunnerId(scope);
    let pending = this.refreshing.get(id);
    // After an action, a read already under way may predate it: queue one
    // more behind it instead of joining.
    if (pending && after) {
      const queued = this.queued.get(id);
      if (queued) return queued;
      const next = pending
        .catch(() => undefined)
        .then(() => {
          this.queued.delete(id);
          return this.refresh(scope);
        });
      this.queued.set(id, next);
      return next;
    }
    if (!pending) {
      pending = (async () => {
        // Live only: an unreachable runner keeps its last report, rather
        // than the disconnected presentation (no actions) replacing it.
        const entries = await this.readInventory(scope, true, true).catch(
          () => null
        );
        if (!entries) return;
        this.emitChanged(scope, entries);
        await Promise.all([
          this.readStatuses(scope).catch(() => undefined),
          this.readPlugins(scope, PLUGIN_ENGINES, false).catch(() => undefined),
        ]);
      })().finally(() => this.refreshing.delete(id));
      this.refreshing.set(id, pending);
    }
    return pending;
  }
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, Promise<void>>();

  /** Each placement's latest sign-in per engine, by scope key. */
  private readonly logins = new Map<string, Map<RunnerEngine, string>>();

  constructor(
    private readonly deps: EnginePorts & {
      /** Durable last-known runner details; reads answer from it when set. */
      snapshots?: Pick<RunnerSnapshots, keyof RunnerSnapshots>;
      onSignedIn?: (scope: EngineScope, engine: RunnerEngine) => void;
      engineOverrides?: Partial<Record<AcpEngineId, string>>;
      engineActions: {
        calls(scope: EngineScope, liveInventory?: boolean): EngineCalls;
        inventoryRevision?(scope: EngineScope): string;
        models(
          scope: EngineScope,
          engine: RunnerEngine,
          model?: string
        ): { defaultModel: string | null; models: readonly AgentModelOption[] };
        usage(scope: EngineScope): RunnerUsage;
        updates(scope: EngineScope): EngineUpdateOperations;
      };
    }
  ) {}

  /** Subscribe to inventory changes for one scope; call the returned function to stop. */
  onChanged(
    scope: EngineScope,
    listener: EngineManagerChangeListener
  ): () => void {
    const key = engineScopeKey(scope);
    this.events.on(key, listener);
    return () => this.events.off(key, listener);
  }

  private emitChanged(
    scope: EngineScope,
    entries: EngineInventoryEntry[]
  ): void {
    this.events.emit(engineScopeKey(scope), entries);
  }

  /**
   * Null while a runner's engines are not known yet. With a snapshot, the
   * last-known inventory answers without asking the runner.
   */
  async inventory(scope: EngineScope): Promise<EngineInventoryEntry[] | null> {
    const stored = this.deps.snapshots?.get<EngineInventoryEntry[]>(
      snapshotRunnerId(scope),
      "engines"
    );
    if (stored) return stored;
    // A caller without a connection identity cannot safely retain inventory
    // across reconnect/revoke. Production supplies this through the runner port.
    const revision = this.deps.engineActions.inventoryRevision?.(scope);
    if (revision === undefined) {
      const entries = await this.readInventory(scope, true);
      if (entries) this.emitChanged(scope, entries);
      return entries;
    }
    const key = `${engineScopeKey(scope)}\0${revision}`;
    for (const cached of this.inventories.keys())
      if (cached.startsWith(`${engineScopeKey(scope)}\0`) && cached !== key)
        this.inventories.delete(cached);
    let entry = this.inventories.get(key);
    if (!entry) {
      entry = { updatedAt: 0 };
      this.inventories.set(key, entry);
    }
    const current = entry;
    if (
      !current.pending &&
      (current.value === undefined || Date.now() - current.updatedAt >= 60_000)
    ) {
      current.pending = this.readInventory(scope, true)
        .then((entries) => {
          if (this.inventories.get(key) === current) {
            current.value = entries;
            current.updatedAt = Date.now();
            if (entries) this.emitChanged(scope, entries);
          }
          return entries;
        })
        .finally(() => {
          current.pending = undefined;
        });
    }
    if (current.value !== undefined) {
      void current.pending?.catch(() => undefined);
      return current.value;
    }
    return current.pending!;
  }

  /** Shared install/update action; HTTP aliases retain their response envelopes. */
  async startUpdate(
    scope: EngineScope,
    engine: RunnerEngine,
    action: "install" | "update" = "update"
  ) {
    this.invalidateInventory(scope);
    return this.deps.engineActions
      .updates(scope)
      .start(
        engine,
        action === "install" ? {} : (this.deps.engineOverrides ?? {}),
        ...(action === "install" ? ["install" as const] : [])
      );
  }

  async rpc(
    scope: EngineScope,
    operation: EngineOperation
  ): Promise<EngineOperationAck> {
    if (operation.type === "model_catalog") {
      const catalog = this.deps.engineActions.models(
        scope,
        operation.engine,
        operation.model
      );
      return {
        ok: true,
        capability: {
          type: "model_catalog",
          catalog: { ...catalog, models: [...catalog.models] },
        },
      };
    }
    if (operation.type === "provider_usage") {
      return {
        ok: true,
        capability: {
          type: "provider_usage",
          usage: await this.deps.engineActions
            .usage(scope)
            .providerPlans(
              operation.force
                ? { force: true, refreshAntigravity: true }
                : undefined
            ),
        },
      };
    }
    if (operation.type === "codex_reset") {
      const result = await this.deps.engineActions
        .usage(scope)
        .redeemCodexReset(operation.requestId);
      if (result.error) return { ok: false, error: result.error.message };
      return {
        ok: true,
        capability: { type: "codex_reset", ...result.outcome! },
      };
    }
    if (operation.type === "contract") {
      const result = await this.deps.engineActions
        .calls(scope)
        .call(operation.call.op, operation.call.request as never);
      if ("outcome" in result) {
        if (result.outcome === "unknown_outcome")
          return {
            ok: false,
            error: result.error.message,
            failure: { code: result.error.code, message: result.error.message },
          };
        return { ok: true, result: result.value };
      }
      return { ok: true, result };
    }
    if (operation.type === "install" || operation.type === "update") {
      this.invalidateInventory(scope);
      try {
        const started = await this.startUpdate(
          scope,
          operation.engine,
          operation.type
        );
        return { ok: true, operationId: started.id };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(operation.type === "install" &&
            error instanceof RunnerCallError &&
            error.code === "unsupported" && { unsupported: true }),
        };
      }
    }
    if ("plugin" in operation) {
      const checker = this.deps.runnerPluginChecker(
        this.deps.engineActions.calls(scope),
        operation.plugin
      );
      try {
        const change =
          operation.type === "plugin_install"
            ? await checker.install(operation.engine)
            : operation.type === "plugin_update"
              ? await checker.update(operation.engine)
              : null;
        if (change?.error)
          return {
            ok: false,
            error: change.error,
            ranCommands: change.ranCommands,
            probeFailed: change.probeFailed,
            status: {
              ...change.status,
              actions: change.status.installed ? ["update"] : ["install"],
            },
          };
        const status =
          change?.status ?? (await checker.getStatus(operation.engine));
        this.rememberPlugins(scope, [
          { ...status, agentType: operation.engine } as StoredPlugin,
        ]);
        return {
          ok: true,
          ...(change && {
            ranCommands: change.ranCommands,
            probeFailed: change.probeFailed,
          }),
          capability: {
            type: "plugin_status",
            status: {
              ...status,
              actions: status.installed ? ["update"] : ["install"],
            },
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (operation.type === "status") {
      this.invalidateInventory(scope);
      try {
        await this.deps.engineActions
          .calls(scope, true)
          .call("engine.list", { refresh: true });
      } catch (error) {
        if (!(error instanceof RunnerCallError)) throw error;
        return {
          ok: false,
          error: error.message,
          ...(error.code === "unsupported" && { unsupported: true }),
        };
      }
      // A manual check is an explicit action: re-read what the snapshot holds.
      await this.refresh(scope);
      return { ok: true };
    }
    const ack = await this.sessionLogin(scope, operation);
    if (ack.ok && ack.login) await this.recordSignIn(scope, ack.login);
    await this.observeSignIn(scope, ack);
    if (operation.type === "login_start")
      this.track(scope, ack.ok ? ack.login : undefined);
    // Refresh before returning, so a caller that awaits `rpc` sees the
    // change notification fire no later than its own result. A runner's
    // own pushed-cache update can lag its ack by a round trip, so force a
    // live read here rather than risk handing back what the cache held
    // before the operation ran.
    if (
      !isEngineCapabilityOperation(operation) &&
      operation.type !== "login_status"
    ) {
      try {
        const entries = await this.readInventory(scope, true, true);
        if (entries) this.emitChanged(scope, entries);
      } catch (error) {
        if (!(error instanceof RunnerCallError)) throw error;
        return {
          ok: false,
          error: error.message,
          ...(error.code === "unsupported" && { unsupported: true }),
        };
      }
    }
    return ack;
  }

  /**
   * A sign-in operation alone, without the inventory refresh `rpc` adds:
   * main's sign-in routes answer as soon as the login does.
   */
  async login(
    scope: EngineScope,
    operation: Extract<EngineOperation, { type: `login_${string}` }>
  ): Promise<EngineOperationAck> {
    const ack = await this.sessionLogin(scope, operation);
    if (ack.ok && ack.login) await this.recordSignIn(scope, ack.login);
    await this.observeSignIn(scope, ack);
    if (operation.type === "login_start")
      this.track(scope, ack.ok ? ack.login : undefined);
    return ack;
  }

  /**
   * The engine's sign-in a page should show on this placement: the one under
   * way, else the newest that ended in the last few minutes. `{ ok: true }`
   * without a login when there is neither.
   */
  async currentLogin(
    scope: EngineScope,
    engine: EngineLoginEngine
  ): Promise<EngineOperationAck> {
    if (this.deps.snapshots) {
      const login = this.deps.snapshots
        .get<EngineLogin[]>(snapshotRunnerId(scope), "engine-logins")
        ?.find((entry) => entry.engine === engine);
      return {
        ok: true,
        ...(login &&
          !(
            !login.finishedAt &&
            login.expiresAt &&
            Date.parse(login.expiresAt) <= Date.now()
          ) &&
          !(
            login.finishedAt &&
            Date.now() - Date.parse(login.finishedAt) > 5 * 60_000
          ) && { login }),
      };
    }
    const key = engineScopeKey(scope);
    const logins = this.logins.get(key);
    const loginId = logins?.get(engine);
    if (!logins || loginId === undefined) return { ok: true };
    const ack = await this.login(scope, { type: "login_status", loginId });
    // The runner prunes old logins and forgets them when it restarts.
    if (!ack.ok && ack.error === "Sign-in not found.") {
      if (logins.get(engine) === loginId) {
        logins.delete(engine);
        if (logins.size === 0) this.logins.delete(key);
      }
      return { ok: true };
    }
    return ack;
  }

  /** Whether each signed-in engine's CLI is signed in on this placement, and as whom. */
  async signInStatus(scope: EngineScope): Promise<EngineAuthStatus[]> {
    const entries = this.deps.snapshots
      ? (this.deps.snapshots.get<EngineInventoryEntry[]>(
          snapshotRunnerId(scope),
          "engines"
        ) ?? [])
      : (
          await this.deps.engineActions
            .calls(scope)
            .call("engine.list", { refresh: true, include: ["signIn"] })
        ).entries;
    return LOGIN_ENGINES.map((engine) => {
      const entry = entries.find((candidate) => candidate.id === engine);
      const installed = entry?.installed ?? false;
      const signedIn = entry?.signedIn === true;
      return {
        engine,
        installed,
        signedIn,
        ...(installed && entry?.detail ? { detail: entry.detail } : {}),
      };
    });
  }

  /** Record asynchronous runner transitions before notifying the inventory observer. */
  async recordSignIn(
    scope: EngineScope,
    login: import("@dispatch/runner-protocol/contract").Res<"engine.login.start">
  ): Promise<void> {
    const view = login;
    const snapshots = this.deps.snapshots;
    const id = snapshotRunnerId(scope);
    const entries = new Map(
      (
        snapshots?.get<
          import("@dispatch/runner-protocol/contract").Res<"engine.login.start">[]
        >(id, "engine-logins") ?? []
      ).map((entry) => [entry.engine, entry])
    );
    const before = entries.get(view.engine);
    if (
      before?.id === view.id &&
      before.status === view.status &&
      ["succeeded", "failed", "cancelled"].includes(before.status)
    )
      return;
    if (before?.id === view.id && before.finishedAt && !view.finishedAt) return;
    if (
      before?.id !== view.id &&
      before &&
      Date.parse(before.expiresAt ?? "") > Date.parse(view.expiresAt ?? "")
    )
      return;
    entries.set(view.engine, view);
    snapshots?.set(id, "engine-logins", [...entries.values()]);
    this.track(scope, view);
    if (isLoginEngine(view.engine))
      await this.observeSignIn(scope, {
        ok: true,
        login: { id: view.id, engine: view.engine, status: view.status },
      });
  }

  /** Cancel this placement's sign-ins under way; the app is closing. */
  async closeLogins(scope: EngineScope): Promise<void> {
    const logins = this.logins.get(engineScopeKey(scope));
    if (!logins) return;
    await Promise.all(
      [...logins.values()].map((loginId) =>
        this.login(scope, { type: "login_cancel", loginId }).catch(() => null)
      )
    );
  }

  private readonly completedSignIns = new Set<string>();
  /** A finished sign-in re-reads the snapshot before its ack is returned. */
  private async observeSignIn(
    scope: EngineScope,
    ack: {
      ok: boolean;
      login?: { id: string; engine: RunnerEngine; status: string };
    }
  ) {
    if (!ack.ok || ack.login?.status !== "succeeded") return;
    const key = JSON.stringify([engineScopeKey(scope), ack.login.id]);
    if (this.completedSignIns.has(key)) return;
    this.completedSignIns.add(key);
    this.invalidateInventory(scope);
    this.deps.onSignedIn?.(scope, ack.login.engine);
    await this.refresh(scope, true).catch(() => undefined);
  }

  private track(
    scope: EngineScope,
    login: { id: string; engine: string } | undefined
  ) {
    if (!login) return;
    const key = engineScopeKey(scope);
    let logins = this.logins.get(key);
    if (!logins) {
      logins = new Map();
      this.logins.set(key, logins);
    }
    logins.set(login.engine as RunnerEngine, login.id);
  }

  /**
   * Each engine's install/update view. The installation half comes from the
   * snapshot; the operations half is the server's own record, so a running
   * install's steps stay live. A finished install or update re-reads the
   * installation once.
   */
  async presentation(scope: EngineScope) {
    const snapshots = this.deps.snapshots;
    if (!snapshots)
      return this.deps.engineStatusPresentation(
        this.deps.engineActions.calls(scope),
        this.deps.engineActions.updates(scope)
      );
    const id = snapshotRunnerId(scope);
    const operations = await this.deps.engineActions.updates(scope).read();
    const storedAt = snapshots.at(id, "engine-status")?.getTime();
    const changed = Object.values(operations).some(
      (operation) =>
        operation?.finishedAt &&
        Date.parse(operation.finishedAt) > (storedAt ?? 0)
    );
    // A finished install/update changed the installation: re-read all of it
    // (engines too). Unreachable, the last report stands.
    if (changed) await this.refresh(scope, true);
    const statuses =
      snapshots.get<StoredStatus[]>(id, "engine-status") ??
      (storedAt === undefined ? await this.readStatuses(scope) : []);
    return statuses.map((engine) => ({
      ...engine,
      update: { ...engine.update, operation: operations[engine.id] ?? null },
    }));
  }

  /**
   * A runner answers "latest version pending" while it looks the version up
   * in the background; read again shortly, a bounded number of times, so the
   * snapshot doesn't keep the pending answer until the next interval.
   */
  private recheckPending(scope: EngineScope, statuses: StoredStatus[]) {
    const id = snapshotRunnerId(scope);
    if (!statuses.some((status) => status.update?.latestPending)) {
      this.pendingChecks.delete(id);
      return;
    }
    const tries = this.pendingChecks.get(id) ?? 0;
    if (tries >= PENDING_RECHECKS) return;
    this.pendingChecks.set(id, tries + 1);
    setTimeout(
      () => void this.readStatuses(scope).catch(() => undefined),
      PENDING_RECHECK_MS
    ).unref?.();
  }
  private readonly pendingChecks = new Map<string, number>();

  /** The installation half of each engine's status, read from the runner. */
  private async readStatuses(scope: EngineScope): Promise<StoredStatus[]> {
    const statuses = (
      await this.deps.engineStatusPresentation(
        this.deps.engineActions.calls(scope, true),
        {
          read: async () => ({}),
        }
      )
    ).map(({ update: { operation: _operation, ...update }, ...engine }) => ({
      ...engine,
      update,
    }));
    this.deps.snapshots?.set(
      snapshotRunnerId(scope),
      "engine-status",
      statuses
    );
    this.recheckPending(scope, statuses);
    return statuses;
  }

  async plugins(
    scope: EngineScope,
    engines: readonly PluginEngine[],
    forceRefresh = false
  ) {
    const stored = this.deps.snapshots?.get<StoredPlugin[]>(
      snapshotRunnerId(scope),
      "plugins"
    );
    if (stored && !forceRefresh) {
      const known = engines.map((engine) =>
        stored.find((status) => status.agentType === engine)
      );
      if (known.every(Boolean)) return known as StoredPlugin[];
    }
    return this.readPlugins(scope, engines, forceRefresh);
  }

  private async readPlugins(
    scope: EngineScope,
    engines: readonly PluginEngine[],
    forceRefresh: boolean
  ) {
    const plugins = this.deps.runnerPluginChecker(
      this.deps.engineActions.calls(scope),
      PLUGIN_ID
    );
    const statuses = await Promise.all(
      engines.map((engine) => plugins.getStatus(engine, { forceRefresh }))
    );
    this.rememberPlugins(scope, statuses as StoredPlugin[]);
    return statuses;
  }

  private rememberPlugins(scope: EngineScope, statuses: StoredPlugin[]) {
    const snapshots = this.deps.snapshots;
    if (!snapshots) return;
    const id = snapshotRunnerId(scope);
    const merged = new Map(
      (snapshots.get<StoredPlugin[]>(id, "plugins") ?? []).map((status) => [
        status.agentType,
        status,
      ])
    );
    for (const status of statuses) merged.set(status.agentType, status);
    snapshots.set(id, "plugins", [...merged.values()]);
  }

  async operations(scope: EngineScope) {
    return this.deps.engineActions.updates(scope).read();
  }

  /**
   * The runner's engines. `live` refuses the disconnected presentation and
   * records what the runner answered in the snapshot.
   */
  private async readInventory(
    scope: EngineScope,
    refresh: boolean,
    live = false
  ): Promise<EngineInventoryEntry[] | null> {
    const result = await this.deps.engineActions
      .calls(scope, live)
      .call("engine.list", { refresh });
    if (result.available === false) return null;
    const entries = result.entries as EngineInventoryEntry[];
    if (live)
      this.deps.snapshots?.set(snapshotRunnerId(scope), "engines", entries);
    return entries;
  }

  /** Project the runner’s sign-in result into the engine-management HTTP response. */
  private async sessionLogin(
    scope: EngineScope,
    operation: Extract<EngineOperation, { type: `login_${string}` }>
  ): Promise<EngineOperationAck> {
    const engines = this.deps.engineActions.calls(scope);
    try {
      let login: unknown;
      switch (operation.type) {
        case "login_start": {
          const request = {
            engine: operation.engine,
            restart: operation.restart ?? false,
            requestId: randomUUID(),
          };
          const onEvent = (
            event: import("@dispatch/runner-protocol/contract").Event<"engine.login.start">
          ) => {
            this.track(scope, event.login);
            void this.recordSignIn(scope, event.login);
          };
          login = applied(
            await mutationOutcome(
              engines.call("engine.login.start", request, { onEvent }),
              (signal) =>
                engines.call("engine.login.start", request, { signal, onEvent })
            )
          );
          this.track(scope, login as EngineLogin);
          break;
        }
        case "login_submit": {
          const request = {
            loginId: operation.loginId,
            code: operation.code,
            requestId: randomUUID(),
          };
          const outcome = await mutationOutcome(
            engines.call("engine.login.submit", request),
            (signal) => engines.call("engine.login.submit", request, { signal })
          );
          if (outcome.outcome === "confirmed") login = outcome.value;
          else {
            const uncertain = {
              ok: false as const,
              error:
                "Code submission outcome is unknown. Refresh sign-in status before submitting another code or restart sign-in.",
              failure: {
                code: "unknown_outcome" as const,
                message: "Code submission could not be confirmed.",
                details: { loginId: operation.loginId },
              },
            };
            try {
              const observed = await engines.call("engine.login.status", {
                loginId: operation.loginId,
              });
              if (
                observed.status === "starting" ||
                observed.status === "waiting"
              )
                return uncertain;
              login = observed;
            } catch {
              return uncertain;
            }
            // Never resubmit a potentially consumed one-time code.
          }
          break;
        }
        case "login_status":
          login = await engines.call("engine.login.status", {
            loginId: operation.loginId,
          });
          break;
        case "login_cancel":
          login = await engines.call("engine.login.cancel", {
            loginId: operation.loginId,
          });
          break;
      }
      return { ok: true, login: login as EngineLogin };
    } catch (error) {
      if (error instanceof RunnerCallError)
        return { ok: false, error: error.message };
      throw error;
    }
  }
}
