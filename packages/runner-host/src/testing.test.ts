import child from "node:child_process";
import net from "node:net";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import {
  pathFromWire,
  sessionFromWire,
  type HandlerContext,
} from "@dispatch/runner-protocol/contract";
import { createInProcessCheckout } from "./testing.js";
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
const root = async () => {
  const value = await mkdtemp(path.join(os.tmpdir(), "checkout-test-support-"));
  roots.push(value);
  return value;
};
const context = { signal: new AbortController().signal, emit: () => {} };
it("constructs no carrier or process and refuses unscripted commands", async () => {
  const directory = await root();
  const spawn = vi.spyOn(child, "spawn"),
    fork = vi.spyOn(child, "fork"),
    exec = vi.spyOn(child, "execFile");
  const server = vi.spyOn(net, "createServer"),
    connect = vi.spyOn(net, "createConnection");
  const fixture = createInProcessCheckout(directory);
  await writeFile(path.join(directory, "tools.json"), "fixture");
  const guard = await fixture.handlers["checkout.read"]!(
    {
      target: { path: pathFromWire(directory) },
      path: "tools.json",
      mode: "native",
      bindRoot: true,
      encoding: "utf8",
      maxBytes: null,
    },
    context as HandlerContext<"checkout.read">
  );
  try {
    await expect(
      fixture.handlers["checkout.exec"]!(
        {
          target: { path: pathFromWire(directory) },
          guard: {
            root: pathFromWire(directory),
            identity: guard!.rootIdentity!,
          },
          argv: ["must-not-run"],
          env: {},
          timeoutMs: null,
          maxOutput: null,
          shell: "direct",
        },
        context as HandlerContext<"checkout.exec">
      )
    ).rejects.toMatchObject({ code: "unsupported" });
    for (const operation of [spawn, fork, exec, server, connect])
      expect(operation).not.toHaveBeenCalled();
  } finally {
    fixture.close();
  }
});
it("imports a binding, serves reads while frozen and retires only a completed checkout", async () => {
  const directory = await root();
  await writeFile(path.join(directory, "note.txt"), "fixture");
  const fixture = createInProcessCheckout(path.join(directory, "state"));
  const metadata = path.join(directory, "state", "fixture");
  await mkdir(metadata, { recursive: true });
  await writeFile(
    path.join(metadata, "workspace-preparation"),
    "pending fixture receipt"
  );
  await writeFile(path.join(metadata, "host.log"), "old host");
  const session = sessionFromWire("fixture");
  const input = {
    target: { session },
    path: "note.txt",
    mode: "native" as const,
    encoding: "utf8" as const,
    maxBytes: null,
  };
  try {
    expect(
      await fixture.importBindings([
        {
          session: String(session),
          path: directory,
          currentPath: null,
          worktree: null,
        },
      ])
    ).toMatchObject({ added: 1, kept: 0 });
    await fixture.freeze();
    expect(
      await fixture.handlers["checkout.read"]!(
        input,
        context as HandlerContext<"checkout.read">
      )
    ).toMatchObject({ data: "fixture" });
    await expect(
      fixture.handlers["session.retire"]!(
        { session },
        context as HandlerContext<"session.retire">
      )
    ).rejects.toMatchObject({ code: "fenced" });
    fixture.thaw();
    await fixture.handlers["session.retire"]!(
      { session, checkoutPending: true },
      context as HandlerContext<"session.retire">
    );
    expect(
      await readFile(path.join(metadata, "workspace-preparation"), "utf8")
    ).toBe("pending fixture receipt");
    await expect(access(path.join(metadata, "host.log"))).rejects.toMatchObject(
      { code: "ENOENT" }
    );
    expect(
      await fixture.handlers["workspace.describe"]!(
        { session },
        context as HandlerContext<"workspace.describe">
      )
    ).toMatchObject({ path: directory });
    await fixture.handlers["session.retire"]!(
      { session },
      context as HandlerContext<"session.retire">
    );
    await expect(access(metadata)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      fixture.handlers["session.discard"]!(
        { session: sessionFromWire("../outside") },
        context as HandlerContext<"session.discard">
      )
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      fixture.handlers["workspace.describe"]!(
        { session },
        context as HandlerContext<"workspace.describe">
      )
    ).rejects.toMatchObject({ code: "not_found" });
  } finally {
    fixture.close();
  }
});

it("does not thaw another fixture's Git reads when a peer closes", async () => {
  const previous = process.env.GIT_OPTIONAL_LOCKS;
  process.env.GIT_OPTIONAL_LOCKS = "1";
  const a = createInProcessCheckout(await root()),
    b = createInProcessCheckout(await root()),
    unused = createInProcessCheckout(await root());
  try {
    await a.freeze();
    await b.freeze();
    unused.close();
    expect(process.env.GIT_OPTIONAL_LOCKS).toBe("0");
    a.thaw();
    expect(process.env.GIT_OPTIONAL_LOCKS).toBe("0");
    b.close();
    expect(process.env.GIT_OPTIONAL_LOCKS).toBe("1");
  } finally {
    a.close();
    b.close();
    unused.close();
    if (previous === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = previous;
  }
});

it("waits for the explicit dependency script before completing a preparation receipt", async () => {
  const directory = await realpath(await root());
  const source = path.join(directory, "source");
  child.execFileSync("git", ["init", "-q", "-b", "main", source]);
  child.execFileSync("git", [
    "-C",
    source,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=t@example.test",
    "commit",
    "-qm",
    "base",
    "--allow-empty",
  ]);
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const events: unknown[] = [];
  const install = vi.fn(
    async (
      folder: string,
      report: (step: { status: "done"; detail: string }) => Promise<void>
    ) => {
      expect(folder).toBe(path.join(directory, "source-scripted"));
      entered();
      await gate;
      await report({ status: "done", detail: "Fixture dependencies ready" });
    }
  );
  const fixture = createInProcessCheckout(path.join(directory, "state"), {
    installDependencies: install,
  });
  const session = sessionFromWire("scripted");
  const prepared = fixture.handlers["workspace.prepare"]!(
    {
      session,
      source: { directory: pathFromWire(source) },
      worktree: {
        name: "scripted",
        branch: "scripted",
        base: "main",
        create: true,
      },
      copyIgnored: [],
      installDependencies: true,
    },
    {
      ...context,
      emit: (event) => {
        events.push(event);
      },
    }
  );
  try {
    await Promise.race([started, prepared]);
    expect(install).toHaveBeenCalledOnce();
    await expect(
      fixture.handlers["workspace.describe"]!({ session }, context)
    ).rejects.toMatchObject({ code: "not_found" });
    finish();
    const result = await prepared;
    expect(result.path).toBe(path.join(directory, "source-scripted"));
    expect(events).toContainEqual({
      phase: "dependencies",
      status: "done",
      detail: "Fixture dependencies ready",
    });
    expect(events.at(-1)).toEqual({ phase: "ready" });
  } finally {
    finish();
    await prepared.catch(() => {});
    fixture.close();
  }
});
