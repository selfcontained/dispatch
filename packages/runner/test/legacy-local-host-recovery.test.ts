import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  pathFromWire,
  sessionFromWire,
  type Req,
} from "@dispatch/runner-protocol/contract";
import { localSessionHandlers } from "../src/local/sessions.js";
import { createSessionCore } from "../src/core/sessions.js";
import { markedHostRunning } from "../src/platform/posix-user/sessions.js";
import {
  ownedProcessPids,
  killOwnedProcesses,
} from "@dispatch/runner-utils/shared/process/owned-processes";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});

it.each([true, false])(
  "resumes the stored session after a legacy host starts %s alive",
  async (initiallyAlive) => {
    const root = mkdtempSync("/tmp/legacy-host-");
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const key = "agt_legacy",
      dir = join(root, key),
      session = sessionFromWire(key);
    mkdirSync(dir);
    const legacyMarker = "DISPATCH_OWNED_0123456789abcdef0123456789abcdef=1";
    writeFileSync(join(dir, "ownership"), legacyMarker);
    writeFileSync(join(dir, "host.pid"), "12345");
    let alive = initiallyAlive;
    const signals = vi
      .spyOn(process, "kill")
      .mockImplementation((_pid, signal) => {
        expect(signal).toBe(0);
        return true;
      });
    vi.mocked(execFileSync).mockImplementation(() =>
      alive ? `12345 fixture agent-host --state ${dir}` : ""
    );
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on("data", (chunk) => {
        for (const line of String(chunk).trim().split("\n")) {
          const frame = JSON.parse(line);
          if (frame.type === "hello")
            socket.write(
              JSON.stringify({ type: "welcome", running: true }) + "\n"
            );
          if (frame.type === "shutdown") {
            // Exactly the legacy record is present until cleanup, including
            // when the host already exited before the runner started.
            expect(readFileSync(join(dir, "ownership"), "utf8")).toBe(
              legacyMarker
            );
            alive = false;
            socket.end();
          }
        }
      });
    });
    if (initiallyAlive)
      await new Promise<void>((resolve) =>
        server.listen(join(dir, "host.sock"), resolve)
      );
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          if (server.listening) server.close(() => resolve());
          else resolve();
        })
    );
    const retired: string[] = [];
    const prepare = vi.fn(
      async (_dir: string, launch: Req<"session.launch">) => {
        expect(launch.resume).toBe("stored-engine-session");
        expect(retired).toEqual([legacyMarker]);
      }
    );
    const handlers = localSessionHandlers({
      root,
      sweepMs: null,
      entry: {
        command: () => ["fixture"],
        wrap: () => ({ bin: "fixture", args: [] }),
        env: () => ({}),
        prepare,
        ownership: {
          create: (env) => ({ env, marker: legacyMarker }),
          members: ownedProcessPids,
          cleanup: (marker) => {
            killOwnedProcesses(marker);
            retired.push(marker);
          },
        },
      },
      createSessions: (options) =>
        createSessionCore({
          ...options,
          processes: {
            ...options.processes,
            // A fake port is the only spawner; no runner/host/engine process starts.
            spawn: async (_command, _cwd, _env, _log, record) => {
              await record(
                options.processes.parseIdentity(
                  "RUNNER_OWNED_abcdef0123456789abcdef0123456789=1",
                  key
                )
              );
              writeFileSync(join(dir, "host.pid"), "12345");
              alive = true;
            },
          },
        }),
    });
    cleanup.push(() => handlers.stop());
    const context = { receiveBlob: async () => {}, emit() {} };
    if (initiallyAlive)
      await expect(
        handlers.opens!["session.attach"]!({ session }, context)
      ).rejects.toMatchObject({ code: "host_replaced" });
    await handlers.calls!["session.launch"]!(
      {
        session,
        launchId: "replacement",
        owner: null,
        directory: pathFromWire(root),
        resume: "stored-engine-session",
      } as Req<"session.launch">,
      context
    );
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(retired).toEqual([legacyMarker]);
    expect(signals.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
  }
);

it("reports an inconclusive scan as unavailable and retries without signalling", () => {
  const entry = {
    ownership: { members: vi.fn(() => []) },
  } as unknown as Parameters<typeof markedHostRunning>[0];
  const kill = vi.spyOn(process, "kill");
  vi.mocked(execFileSync).mockImplementationOnce(() => {
    throw new Error("ps failed");
  });
  expect(() => markedHostRunning(entry, "legacy", "/tmp/fixture")).toThrow(
    expect.objectContaining({ code: "unavailable" })
  );
  expect(kill).not.toHaveBeenCalled();
  vi.mocked(execFileSync).mockReturnValue("");
  expect(markedHostRunning(entry, "legacy", "/tmp/fixture")).toBe(false);
});

it("keeps an unidentifiable capability member distinct from a live host", () => {
  const entry = {
    ownership: { members: () => [12345] },
  } as unknown as Parameters<typeof markedHostRunning>[0];
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  vi.mocked(execFileSync).mockImplementation((_file, args) => {
    if ((args as string[]).includes("-p")) throw new Error("cannot read pid");
    return "";
  });
  expect(() => markedHostRunning(entry, "legacy", "/tmp/fixture")).toThrow(
    expect.objectContaining({ code: "unavailable" })
  );
  expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
});
