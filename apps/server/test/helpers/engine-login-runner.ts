/** Scripted runner replies for app projection tests; provider behavior is tested in runner. */
import { RunnerCallError, type Res } from "@dispatch/runner-protocol/contract";
import {
  LOGIN_ENGINES,
  type EngineLogin,
  type EngineLoginEngine,
} from "@dispatch/runner-protocol/engine-sign-in";
import { fakeRunner } from "./fake-runner.js";

export function engineLoginRunner(options: {
  installed?: boolean;
  signedOut?: boolean;
  deferLink?: boolean;
  now: () => number;
}) {
  const fake = fakeRunner({ now: options.now });
  const logins = new Map<string, EngineLogin>();
  const current = new Map<EngineLoginEngine, string>();
  const links = new Map<
    string,
    ReturnType<typeof Promise.withResolvers<void>>
  >();
  const listeners = new Set<() => void>();
  let sequence = 0;
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const entry = (id: unknown) => {
    if (typeof id !== "string") throw new Error("Expected a scripted login ID");
    const login = logins.get(id);
    if (!login)
      throw new RunnerCallError({
        code: "not_found",
        message: "Sign-in not found.",
      });
    return login;
  };
  const active = (login: EngineLogin) =>
    ["starting", "waiting", "verifying"].includes(login.status);
  const finish = (
    login: EngineLogin,
    status: "succeeded" | "failed" | "cancelled",
    fields: { detail?: string; error?: string } = {}
  ) => {
    delete login.url;
    delete login.userCode;
    Object.assign(login, {
      status,
      ...fields,
      finishedAt: new Date(options.now()).toISOString(),
    });
    changed();
    return login;
  };
  fake.on(
    "engine.list",
    async () =>
      ({
        available: true,
        entries: LOGIN_ENGINES.map((id) => {
          const installed = options.installed !== false && id !== "antigravity";
          const signedIn = installed && !options.signedOut;
          return {
            id,
            label: id,
            installed,
            signedIn,
            version: null,
            actions: [],
            ...(signedIn && {
              detail: id === "claude" ? "me@example.com" : "ChatGPT",
            }),
          };
        }),
      }) satisfies Res<"engine.list">
  );
  fake.on("engine.login.start", async (input, context) => {
    if (!(LOGIN_ENGINES as readonly string[]).includes(input.engine))
      throw new RunnerCallError({
        code: "unsupported",
        message: "No sign-in for that engine.",
      });
    const engine = input.engine as EngineLoginEngine;
    const previous = current.get(engine);
    if (previous && active(entry(previous))) {
      if (!input.restart) return entry(previous);
      finish(entry(previous), "cancelled");
      links.get(previous)?.resolve();
    }
    const login: EngineLogin = {
      id: `fixture-${engine}-${++sequence}`,
      engine,
      status: "starting",
      needsCode: engine !== "codex",
      expiresAt: new Date(options.now() + 15 * 60_000).toISOString(),
    };
    logins.set(login.id, login);
    current.set(engine, login.id);
    context.emit({ type: "login_update", login: { ...login } });
    changed();
    if (options.installed === false || engine === "antigravity")
      return finish(login, "failed", {
        error: `${engine === "claude" ? "Claude Code" : engine === "codex" ? "Codex" : "Antigravity"} is not installed on this machine.`,
      });
    if (options.deferLink) {
      const gate = Promise.withResolvers<void>();
      links.set(login.id, gate);
      await gate.promise;
      links.delete(login.id);
    }
    if (!active(login)) return login;
    Object.assign(
      login,
      engine === "codex"
        ? {
            status: "waiting",
            url: "https://auth.openai.com/codex/device",
            userCode: "R7CN-6RVWW",
          }
        : {
            status: "waiting",
            url: "https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz",
          }
    );
    changed();
    return login;
  });
  fake.on("engine.login.status", async ({ loginId }) => entry(loginId));
  fake.on("engine.login.submit", async ({ loginId }) => {
    const login = entry(loginId);
    login.status = "verifying";
    changed();
    return login;
  });
  fake.on("engine.login.cancel", async ({ loginId }) => {
    const login = entry(loginId);
    if (active(login)) finish(login, "cancelled");
    links.get(login.id)?.resolve();
    return login;
  });
  return {
    ...fake,
    logins,
    latest: (engine: EngineLoginEngine) => {
      const id = current.get(engine);
      return id ? entry(id) : undefined;
    },
    releaseLink(engine: EngineLoginEngine) {
      const id = current.get(engine);
      if (!id || !links.has(id)) throw new Error("No scripted link is held");
      links.get(id)!.resolve();
    },
    finish(
      engine: EngineLoginEngine,
      status: "succeeded" | "failed",
      fields?: { detail?: string; error?: string }
    ) {
      const id = current.get(engine);
      if (!id) throw new Error("No scripted login was started");
      return finish(entry(id), status, fields);
    },
    observe(check: () => boolean) {
      if (check()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const look = () => {
          if (check()) {
            listeners.delete(look);
            resolve();
          }
        };
        listeners.add(look);
      });
    },
    close() {
      for (const login of logins.values())
        if (active(login)) finish(login, "cancelled");
      for (const gate of links.values()) gate.resolve();
      fake.state("closed");
      listeners.clear();
    },
  };
}
