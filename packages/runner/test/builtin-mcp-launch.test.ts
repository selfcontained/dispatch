import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pathFromWire,
  sessionFromWire,
  type Req,
} from "@dispatch/runner-protocol/contract";
import {
  localHostEntry,
  writeLocalHostLaunch,
} from "../src/host/local-host-entry.js";

it.each(["new", "resumed", "job", "reviewer", "child"])(
  "writes a loopback MCP entry for a built-in %s session",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "builtin-mcp-"));
    try {
      const path =
        kind === "job"
          ? "/mcp/jobs/11111111-1111-1111-1111-111111111111/agt_test"
          : "/mcp/agt_test";
      const request: Req<"session.launch"> = {
        session: sessionFromWire("agt_test"),
        launchId: "test",
        directory: pathFromWire(dir),
        engine: "claude",
        model: null,
        effort: null,
        access: "full",
        resume: kind === "resumed" ? "saved-session" : null,
        systemText: null,
        firstText: null,
        overflowNotice: null,
        owner: null,
        env: {},
        mcp: [{ name: "dispatch", local: { path }, token: "scoped" }],
      };
      await expect(
        writeLocalHostLaunch(dir, request, undefined)
      ).rejects.toMatchObject({ code: "unavailable" });
      await writeLocalHostLaunch(
        dir,
        request,
        undefined,
        "http://127.0.0.1:12345"
      );
      const launch = JSON.parse(
        await readFile(join(dir, "launch.json"), "utf8")
      );
      expect(launch.mcp).toEqual({
        name: "dispatch",
        url: `http://127.0.0.1:12345${path}`,
        token: "scoped",
      });
      expect(launch.resumeSessionId).toBe(request.resume);
      // A restarted runner writes the newly supplied endpoint, never a saved web URL.
      await writeLocalHostLaunch(
        dir,
        { ...request, resume: "saved-session" },
        undefined,
        "http://127.0.0.1:12346"
      );
      const resumed = JSON.parse(
        await readFile(join(dir, "launch.json"), "utf8")
      );
      expect(resumed.mcp.url).toBe(`http://127.0.0.1:12346${path}`);
      expect(resumed.resumeSessionId).toBe("saved-session");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it("a built-in resume waits for the startup origin before writing its host entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "builtin-mcp-ready-"));
  let ready!: (origin: string) => void;
  const origin = new Promise<string>((resolve) => {
    ready = resolve;
  });
  const provide = vi.fn(() => origin);
  const entry = localHostEntry(undefined, provide);
  const request: Req<"session.launch"> = {
    session: sessionFromWire("agt_test"),
    launchId: "test",
    directory: pathFromWire(root),
    engine: "claude",
    model: null,
    effort: null,
    access: "full",
    resume: "saved-session",
    systemText: null,
    firstText: null,
    overflowNotice: null,
    owner: null,
    env: {},
    mcp: [
      { name: "dispatch", local: { path: "/mcp/agt_test" }, token: "scoped" },
    ],
  };
  const writing = entry.prepare(root, request);
  try {
    expect(provide).toHaveBeenCalledTimes(1);
    await expect(readFile(join(root, "launch.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    ready("http://127.0.0.1:12345");
    await writing;
    const launch = JSON.parse(
      await readFile(join(root, "launch.json"), "utf8")
    );
    expect(launch.mcp.url).toBe("http://127.0.0.1:12345/mcp/agt_test");
    expect(launch.resumeSessionId).toBe("saved-session");
  } finally {
    ready("http://127.0.0.1:12345");
    await writing;
    await rm(root, { recursive: true, force: true });
  }
});

it("recognizes pre-change Mac HTTPS and Linux HTTP launch records without opening an engine", async () => {
  const { localSessionHandlers } = await import("../src/local/sessions.js");
  const { localHostEntry } = await import("../src/host/local-host-entry.js");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "legacy-mcp-"));
  const sessions = localSessionHandlers({
    root,
    entry: localHostEntry(),
    sweepMs: null,
  });
  try {
    await mkdir(join(root, "agt_test"), { mode: 0o700 });
    for (const [url, legacy] of [
      ["https://localhost:6767/api/mcp/agt_test", true],
      [
        "http://127.0.0.1:6767/api/mcp/jobs/11111111-1111-4111-8111-111111111111/agt_test",
        true,
      ],
      ["http://127.0.0.1:12345/mcp/agt_test", false],
    ] as const) {
      await writeFile(
        join(root, "agt_test", "launch.json"),
        JSON.stringify({ mcp: { url } }),
        { mode: 0o600 }
      );
      const observed = await sessions.calls["session.alive"]!(
        { session: sessionFromWire("agt_test") },
        {} as never
      );
      expect(observed.legacyControllerMcp === true).toBe(legacy);
    }
  } finally {
    await sessions.stop();
    await rm(root, { recursive: true, force: true });
  }
});
