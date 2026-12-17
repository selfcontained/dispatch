import {
  applied,
  RunnerCallError,
  displayPath,
  operationNames,
  pathFromWire,
  sessionFromWire,
  type ErrorCode,
  type Event,
  type OpName,
  type Req,
  type Runner,
  type SessionHandle,
} from "@dispatch/runner-protocol/contract";
import { RUNNER_ENGINES } from "@dispatch/runner-protocol/engine-management";
import { targetMatrix } from "./target-matrix.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
/*
 * One scenario set for every implementation of the contract. A scenario talks
 * to a `Runner` only; the lane supplies the runner and a session whose
 * checkout it can seed. Every operation has at least one scenario. An
 * operation whose scenarios have not been written yet has a `pending`
 * scenario that fails, so it is a named red baseline entry, never a skip.
 */

import {
  CONFORMANCE_OWNER,
  launchRequest,
  promptSession,
  replay,
  turnText,
} from "./session.js";
import { OPERATION_TASK, SCENARIO_TASK } from "./tasks.js";

export type LaneFixture = {
  /** Already wrapped with `checked`. */
  runner: Runner;
  /** A session whose current checkout `seed` writes into. */
  session: SessionHandle;
  /** Aborted when the scenario ends or exceeds the lane scenario timeout. */
  signal?: AbortSignal;
  /** Writes a file at a relative path in the session's checkout. */
  seed(path: string, content: string): Promise<void>;
  github?: { signedIn(value: boolean): Promise<void> };
  workspace?: {
    runner: Runner;
    repository: string;
    selectionDirectory?: string;
    /** The configured fixture's unknown-session resume result. */
    configuredResume?: "empty" | "unsupported";
    readRetained(path: string, file: string): Promise<string>;
    interrupt(session: SessionHandle): Promise<void>;
    proveIsolation(session: SessionHandle, path: string): Promise<void>;
    proveRelease(
      external: Runner,
      externalSession: SessionHandle
    ): Promise<void>;
  };
};

export type Scenario = {
  /** `<operation>/<case>` */
  id: string;
  op: OpName;
  run(fixture: LaneFixture): Promise<void>;
};

export class ScenarioFailure extends Error {
  override name = "ScenarioFailure";
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ScenarioFailure(message);
}

async function rejectsWith(
  promise: Promise<unknown>,
  code: ErrorCode
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RunnerCallError) {
      expect(
        error.code === code,
        `Expected ${code}, got ${error.code}: ${error.message}`
      );
      return;
    }
    throw error;
  }
  throw new ScenarioFailure(`Expected ${code}, but the call succeeded.`);
}

const GUARD = "conformance/guard.txt";
const UNKNOWN_SESSION = sessionFromWire("unknown-session");

/** Seeds the guard file and reads it back for the digest a guarded command needs. */
async function guarded(
  fixture: LaneFixture,
  argv: string[],
  content = "guard\n"
): Promise<Req<"checkout.exec">> {
  await fixture.seed(GUARD, content);
  const target = { session: fixture.session, checkout: "current" } as const;
  const file = await fixture.runner.call("checkout.read", {
    target,
    path: GUARD,
    mode: "command-manifest",
    encoding: "utf8",
    maxBytes: null,
  });
  expect(file?.data === content, "checkout.read returned other content.");
  expect(file.digest, "checkout.read returned no digest to guard with.");
  return {
    target,
    guard: {
      path: GUARD,
      digest: file.digest,
    },
    argv,
    env: {},
    timeoutMs: null,
    maxOutput: null,
    shell: "direct",
  };
}

const written: Scenario[] = [
  /*
   * Port grants. Data streams need a carrier beyond `Runner`; the
   * per-carrier stream suites (test/port-*.test.ts) exercise those. Here,
   * each lane proves the grant itself fails closed.
   */
  {
    id: "port.connect/refuses-non-loopback",
    op: "port.connect",
    async run({ runner, session }) {
      for (const host of [
        "192.0.2.1",
        "0.0.0.0",
        "::",
        "169.254.169.254",
        "fe80::1%lo",
        "example.com",
      ])
        await rejectsWith(
          runner.call("port.connect", {
            session,
            token: randomBytes(32).toString("base64url"),
            host,
            port: 80,
          }),
          "forbidden"
        );
    },
  },
  {
    id: "port.connect/refuses-unowned-listener",
    op: "port.connect",
    async run({ runner, session }) {
      // A listener of the lane's own process: never in the session's tree.
      const server = createServer((socket) => socket.destroy());
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve)
      );
      try {
        const { port } = server.address() as AddressInfo;
        try {
          await runner.call("port.connect", {
            session,
            token: randomBytes(32).toString("base64url"),
            host: "127.0.0.1",
            port,
          });
        } catch (error) {
          expect(
            error instanceof RunnerCallError &&
              (error.code === "forbidden" || error.code === "not_found"),
            `Expected a refused grant, got ${String(error)}`
          );
          return;
        }
        throw new ScenarioFailure("An unowned listener was granted.");
      } finally {
        server.close();
      }
    },
  },
  {
    id: "port.cancel/unknown-token",
    op: "port.cancel",
    async run({ runner }) {
      const result = await runner.call("port.cancel", {
        token: randomBytes(32).toString("base64url"),
      });
      expect(result.cancelled === false, "An unknown token was cancelled.");
    },
  },
  {
    id: "files.get/bytes",
    op: "files.get",
    async run({ runner, session, seed }) {
      const path = "conformance/attachment.txt";
      const contents = "file contents ✓\n";
      await seed(path, contents);
      const file = await runner.call("files.get", { session, path });
      expect(file.name === "attachment.txt", "Wrong file name.");
      expect(file.size === Buffer.byteLength(contents), "Wrong file size.");
      expect(
        file.digest === createHash("sha256").update(contents).digest("hex"),
        "Wrong digest."
      );
      expect(
        file.blob === Buffer.from(contents).toString("base64"),
        "Wrong file bytes."
      );
    },
  },
  {
    id: "runner.describe/success",
    op: "runner.describe",
    async run({ runner }) {
      const described = await runner.call("runner.describe", {});
      const offline = runner.describe();
      expect(
        JSON.stringify(described.runnerId) === JSON.stringify(offline.runnerId),
        "runner.describe and describe() name different runners."
      );
    },
  },
  {
    id: "checkout.exec/success",
    op: "checkout.exec",
    async run(fixture) {
      const req = await guarded(fixture, [
        "sh",
        "-c",
        "printf out; printf err >&2; exit 3",
      ]);
      const result = applied(await fixture.runner.call("checkout.exec", req));
      expect(result.exitCode === 3, `exitCode ${result.exitCode}, want 3`);
      expect(
        result.stdout === "out",
        `stdout ${JSON.stringify(result.stdout)}`
      );
      expect(
        result.stderr === "err",
        `stderr ${JSON.stringify(result.stderr)}`
      );
    },
  },
  {
    id: "checkout.exec/collection-ceiling",
    op: "checkout.exec",
    async run(fixture) {
      const bytes = 33 * 1024 * 1024;
      for (const output of ["stdout", "stderr"]) {
        const req = await guarded(fixture, [
          "/bin/sh",
          "-c",
          `head -c ${bytes} /dev/zero | tr '\\000' x${output === "stderr" ? " >&2" : ""}`,
        ]);
        await rejectsWith(
          fixture.runner
            .call("checkout.exec", { ...req, maxOutput: null })
            .then(applied),
          "too_large"
        );
      }
      const small = await guarded(fixture, [
        "/bin/sh",
        "-c",
        "printf still-connected",
      ]);
      const result = applied(
        await fixture.runner.call("checkout.exec", {
          ...small,
          maxOutput: null,
        })
      );
      expect(
        result.stdout === "still-connected" && result.exitCode === 0,
        "Collection refusal poisoned the session."
      );
    },
  },
  {
    id: "checkout.exec/stale",
    op: "checkout.exec",
    async run(fixture) {
      const req = await guarded(fixture, ["true"]);
      await fixture.seed(GUARD, "changed\n");
      await rejectsWith(
        fixture.runner.call("checkout.exec", req).then(applied),
        "stale"
      );
    },
  },
  {
    id: "checkout.exec/cancelled",
    op: "checkout.exec",
    async run(fixture) {
      const req = await guarded(fixture, ["sh", "-c", "sleep 10"]);
      const controller = new AbortController();
      const call = fixture.runner
        .call("checkout.exec", req, {
          signal: controller.signal,
        })
        .then(applied);
      setTimeout(() => controller.abort(), 300);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const hung = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new ScenarioFailure("Not cancelled within 2 s of abort.")),
          2_300
        );
      });
      // A runner that ignores the signal must not hold the suite for the command's length.
      call.catch(() => {});
      await rejectsWith(Promise.race([call, hung]), "cancelled").finally(() =>
        clearTimeout(timer)
      );
    },
  },
  {
    id: "session.launch/retry",
    op: "session.launch",
    async run({ runner }) {
      const session = sessionFromWire("launch-retry");
      const request = launchRequest(session);
      applied(await runner.call("session.launch", request));
      try {
        applied(await runner.call("session.launch", request));
        expect(
          (await runner.call("session.alive", { session })).state === "live",
          "The retried launch did not leave a live session."
        );
      } finally {
        await runner.call("session.stop", { session, force: false });
        await runner.call("session.discard", { session });
      }
    },
  },
  {
    id: "session.launch/conflict",
    op: "session.launch",
    async run({ runner, session }) {
      await rejectsWith(
        runner.call("session.launch", launchRequest(session)).then(applied),
        "conflict"
      );
    },
  },
  {
    id: "session.launch/environment",
    op: "session.launch",
    async run({ runner }) {
      const session = sessionFromWire("launch-environment");
      const key = "CONFORMANCE_SAMPLE";
      const value = "sample";
      applied(
        await runner.call(
          "session.launch",
          launchRequest(session, { env: { [key]: value } })
        )
      );
      try {
        const { events } = await promptSession(
          runner,
          session,
          `proof-conformance-env:${key}`
        );
        const observed = JSON.parse(turnText(events));
        expect(
          observed.env === value,
          "The fixture engine did not receive the launch environment."
        );
      } finally {
        await runner.call("session.stop", { session, force: false });
        await runner.call("session.discard", { session });
      }
    },
  },
  {
    id: "session.attach/prompt-and-replay",
    op: "session.attach",
    async run({ runner, session }) {
      const { events, journalId, fromSeq } = await promptSession(
        runner,
        session,
        "Say hello."
      );
      expect(
        turnText(events).length > 0,
        "The engine did not emit a text update."
      );
      const [first, ...unseen] = events;
      expect(first && unseen.length, "The turn did not have a replay suffix.");
      const { channel } = await runner.open("session.attach", { session });
      try {
        const resumed = await replay(channel, first.seq, journalId);
        expect(
          first.seq === fromSeq + 1,
          "The original turn had a journal gap."
        );
        expect(
          JSON.stringify(resumed.events) === JSON.stringify(unseen),
          "Replay did not match the unseen live events."
        );
      } finally {
        channel.close();
      }
    },
  },
  {
    id: "session.attach/events-normalized",
    op: "session.attach",
    async run({ runner, session }) {
      const result = await promptSession(runner, session, "Say hello.");
      expect(result.events.length > 0, "No normalized events were observed.");
    },
  },
  {
    id: "session.attach/settings-typed",
    op: "session.attach",
    async run({ runner, session }) {
      const { channel } = await runner.open("session.attach", { session });
      try {
        const result = await replay(channel, 0);
        expect(
          Array.isArray(result.welcome.settings),
          "No settings snapshot was returned."
        );
      } finally {
        channel.close();
      }
    },
  },
  {
    id: "session.attach/unknown",
    op: "session.attach",
    async run({ runner }) {
      await rejectsWith(
        runner
          .open("session.attach", { session: UNKNOWN_SESSION })
          .then(({ channel }) => {
            channel.close();
          }),
        "host_gone"
      );
    },
  },
  {
    id: "session.alive/live",
    op: "session.alive",
    async run({ runner, session }) {
      expect(
        (await runner.call("session.alive", { session })).state === "live",
        "Expected a live session."
      );
    },
  },
  {
    id: "session.logs/success",
    op: "session.logs",
    async run({ runner, session }) {
      const { text } = await runner.call("session.logs", {
        session,
        lines: 20,
      });
      expect(text.trim().split("\n").length > 1, "Expected host log entries.");
    },
  },
  {
    id: "session.logs/line-limit",
    op: "session.logs",
    async run({ runner, session }) {
      const { text } = await runner.call("session.logs", { session, lines: 1 });
      expect(
        text.trimEnd().split("\n").length === 1,
        "Expected a one-line session log."
      );
    },
  },
  {
    id: "session.logs/unknown",
    op: "session.logs",
    async run({ runner }) {
      await rejectsWith(
        runner.call("session.logs", { session: UNKNOWN_SESSION, lines: 20 }),
        "not_found"
      );
    },
  },
  {
    id: "session.list/live",
    op: "session.list",
    async run({ runner, session }) {
      const { sessions } = await runner.call("session.list", { owner: null });
      expect(
        sessions.some(
          (entry) => entry.session === session && entry.state === "live"
        ),
        "The list omitted the live session."
      );
    },
  },
  {
    id: "session.list/owner",
    op: "session.list",
    async run({ runner, session }) {
      const owned = await runner.call("session.list", {
        owner: CONFORMANCE_OWNER,
      });
      expect(
        owned.sessions.some(
          (entry) =>
            entry.session === session &&
            entry.state === "live" &&
            entry.launchId
        ),
        "The list omitted the controller's launch."
      );
      const foreign = await runner.call("session.list", {
        owner: "another-controller",
      });
      expect(
        foreign.sessions.every((entry) => entry.session !== session),
        "The list included a session belonging to another controller."
      );
    },
  },
  {
    id: "session.sample/live",
    op: "session.sample",
    async run({ runner, session }) {
      const { samples } = await runner.call("session.sample", {
        sessions: [session, session, UNKNOWN_SESSION],
      });
      expect(
        samples.length === 1 && samples[0]?.session === session,
        "Expected one sample for the live session."
      );
      const sample = samples[0]!;
      expect(
        sample.supported &&
          sample.error === null &&
          sample.cpuPercent !== null &&
          sample.cpuPercent >= 0 &&
          (sample.rssBytes ?? 0) > 0 &&
          (sample.processCount ?? 0) > 0,
        "Expected CPU and memory for the live host process tree."
      );
    },
  },
  {
    id: "session.sample/empty",
    op: "session.sample",
    async run({ runner }) {
      const { samples } = await runner.call("session.sample", { sessions: [] });
      expect(samples.length === 0, "An empty request returned samples.");
    },
  },
  {
    id: "session.discard/busy",
    op: "session.discard",
    async run({ runner, session }) {
      await rejectsWith(runner.call("session.discard", { session }), "busy");
    },
  },
  // Finish the fixture's lifecycle after the scenarios that need it live.
  {
    id: "session.stop/repeat",
    op: "session.stop",
    async run({ runner, session }) {
      const request = { session, force: false };
      await runner.call("session.stop", request);
      expect(
        (await runner.call("session.alive", { session })).state === "gone",
        "The session survived stop."
      );
      await runner.call("session.stop", request);
    },
  },
  {
    id: "session.attach/stopped",
    op: "session.attach",
    async run({ runner, session }) {
      await rejectsWith(
        runner.open("session.attach", { session }).then(({ channel }) => {
          channel.close();
        }),
        "host_gone"
      );
    },
  },
  {
    id: "session.discard/success",
    op: "session.discard",
    async run({ runner, session }) {
      await runner.call("session.discard", { session });
    },
  },
  {
    id: "session.alive/discarded",
    op: "session.alive",
    async run({ runner, session }) {
      expect(
        (await runner.call("session.alive", { session })).state === "gone",
        "Expected a discarded session to be gone."
      );
    },
  },
];

function pending(op: OpName): Scenario {
  const task = SCENARIO_TASK[op] ?? OPERATION_TASK[op];
  return {
    id: `${op}/pending`,
    op,
    async run() {
      throw new ScenarioFailure(`No scenario yet; ${task} writes it.`);
    },
  };
}

/** Written scenarios, then one pending scenario for each operation without any. */
export const scenarios: readonly Scenario[] = [
  ...written,
  ...operationNames
    .filter((op) => !written.some((scenario) => scenario.op === op))
    .map(pending),
];

// Portable checkout scenarios shared by the local and enrolled child lanes.
const readPath = "checkout-reads/content.txt";
const readText = "workload café\n".repeat(24_000);
const checkoutReads: Scenario[] = [
  {
    op: "checkout.read",
    id: "checkout.read/large",
    async run({ runner, session, seed }) {
      await seed(readPath, readText);
      const input = {
        target: { session },
        path: readPath,
        encoding: "utf8",
        maxBytes: null,
      } as const;
      const result = await runner.call("checkout.read", input);
      expect(result?.data === readText, "The file was cut short or changed.");
      expect(
        result.digest === createHash("sha256").update(readText).digest("hex"),
        "Wrong file digest."
      );
      await rejectsWith(
        runner.call("checkout.read", { ...input, maxBytes: 25 }),
        "too_large"
      );
      const privateFile = await runner
        .call("checkout.read", { ...input, path: ".root-only" })
        .catch(() => null);
      expect(
        privateFile === null,
        "A checkout read ran with access to a root-only file."
      );
    },
  },
  {
    op: "checkout.read",
    id: "checkout.read/bytes",
    async run({ runner, session }) {
      const input = {
        target: { session },
        path: readPath,
        encoding: "base64",
        maxBytes: null,
      } as const;
      const bytes = Buffer.from(readText);
      const result = await runner.call("checkout.read", input);
      expect(
        result?.data === bytes.toString("base64"),
        "The raw bytes were cut short or changed."
      );
      expect(
        result.digest === createHash("sha256").update(bytes).digest("hex"),
        "Wrong file digest."
      );
      await rejectsWith(
        runner.call("checkout.read", { ...input, maxBytes: 0 }),
        "too_large"
      );
      expect(
        (await runner.call("checkout.read", {
          ...input,
          path: "checkout-reads/missing.bin",
        })) === null,
        "A missing file read as present."
      );
    },
  },
  {
    op: "checkout.list",
    id: "checkout.list/entries",
    async run({ runner, session }) {
      const result = await runner.call("checkout.list", {
        target: { session },
        path: "checkout-reads",
      });
      expect(
        result.entries.some(
          (entry) => entry.path === readPath && entry.kind === "file"
        ),
        "The checkout entry was missing."
      );
      const files = await runner.call("checkout.list", {
        target: { session },
        path: "file-list",
        filesOnly: true,
      });
      expect(
        !files.truncated && files.entries.length === 1050,
        "The file-only listing hit a transport cap."
      );
    },
  },
  {
    op: "checkout.preview",
    id: "checkout.preview/text",
    async run({ runner, session }) {
      const result = await runner.call("checkout.preview", {
        target: { session },
        path: readPath,
      });
      expect(
        result.kind === "text" && result.text === readText,
        "The preview was incomplete."
      );
    },
  },
  {
    op: "checkout.index",
    id: "checkout.index/paths",
    async run({ runner, session }) {
      const result = await runner.call("checkout.index", {
        target: { session },
        generation: "checkout-reads",
      });
      expect(
        result.paths.includes(readPath),
        "The checkout index missed a file."
      );
    },
  },
  {
    op: "checkout.stats",
    id: "checkout.stats/exclusions",
    async run({ runner, session, seed }) {
      await seed("checkout-reads/exclude.txt", "excluded\n");
      const result = await runner.call("checkout.stats", {
        target: { session },
        base: "main",
        uncommitted: true,
        exclude: ["/exclude[.]txt$/"],
      });
      expect(
        result &&
          result.files - result.excluded.files === 1 &&
          result.added - result.excluded.added === 1,
        "Stats ignored the requested exclusion."
      );
    },
  },
  {
    op: "checkout.stats",
    id: "checkout.stats/revision",
    async run({ runner, session, seed }) {
      const read = async () =>
        (
          await runner.call("checkout.stats", {
            target: { session },
            base: "main",
            uncommitted: true,
            exclude: [],
          })
        )?.revision;
      const path = "checkout-reads/revision.txt";
      const initial = await read();
      await seed(path, "a\n");
      const added = await read();
      // Same line count, so the totals cannot tell these two apart.
      await seed(path, "bb\n");
      const edited = await read();
      expect(
        !!initial && !!added && !!edited,
        "Stats carried no checkout revision."
      );
      expect(
        initial !== added && added !== edited,
        "The revision missed a checkout change."
      );
      expect(
        (await read()) === edited,
        "The revision moved without a checkout change."
      );
    },
  },
  {
    op: "checkout.diff",
    id: "checkout.diff/exclusions",
    async run({ runner, session }) {
      const input = {
        target: { session },
        base: "main",
        uncommitted: true,
        whitespace: "show",
        exclude: ["/exclude[.]txt$/"],
      } as const;
      const result = await runner.call("checkout.diff", {
        ...input,
        exclude: [...input.exclude],
      });
      expect(
        result &&
          "files" in result &&
          result.files.some(
            (file) =>
              file.path === "checkout-reads/exclude.txt" && file.excluded
          ) &&
          result.files.some((file) => file.path === readPath && !file.excluded),
        "Diff ignored the requested exclusion."
      );
      const selected = await runner.call("checkout.diff", {
        ...input,
        exclude: [...input.exclude],
        path: "checkout-reads/exclude.txt",
      });
      expect(
        selected && "diff" in selected && selected.diff.includes("+excluded"),
        "The single-file patch was missing."
      );
    },
  },
  {
    op: "checkout.changes",
    id: "checkout.changes/files",
    async run({ runner, session }) {
      const result = await runner.call("checkout.changes", {
        target: { session },
        base: "main",
      });
      expect(
        result.files.includes(readPath) &&
          /^[a-f0-9]{64}$/.test(result.stateId),
        "Owner-review changes were incomplete."
      );
    },
  },
  {
    op: "checkout.image",
    id: "checkout.image/bytes",
    async run({ runner, session, seed }) {
      // Larger than one v1 reply line once base64-encoded.
      const content = "image bytes ".repeat(100_000);
      await seed("checkout-reads/pixel.png", content);
      const result = await runner.call("checkout.image", {
        target: { session },
        base: "main",
        uncommitted: true,
        path: "checkout-reads/pixel.png",
        side: "new",
      });
      expect(
        Buffer.from(result.bytes, "base64").toString("utf8") === content,
        "The image bytes were cut short or changed."
      );
      await rejectsWith(
        runner.call("checkout.image", {
          target: { session },
          base: "main",
          uncommitted: true,
          path: "checkout-reads/none.png",
          side: "new",
        }),
        "not_found"
      );
    },
  },
  {
    op: "checkout.defaultFiles",
    id: "checkout.defaultFiles/listing",
    async run({ runner, session }) {
      const result = await runner.call("checkout.defaultFiles", {
        target: { session },
        dirs: [".agents/personas"],
        wait: true,
      });
      let previousIndex = 0;
      for (const diagnostic of result.diagnostics ?? []) {
        expect(
          diagnostic.fileIndex >= previousIndex &&
            diagnostic.fileIndex <= result.files.length,
          "File diagnostics must follow listing order."
        );
        previousIndex = diagnostic.fileIndex;
      }
      expect(
        result.hasOrigin || (result.files.length === 0 && !result.refreshing),
        "A checkout without an origin listed default-branch files."
      );
    },
  },
  {
    op: "checkout.watch",
    id: "checkout.watch/pulses",
    async run({ runner, session, seed }) {
      const { channel } = await runner.open("checkout.watch", {
        target: { session },
      });
      try {
        let pulses = 0;
        let closed = false;
        channel.onData(() => pulses++);
        channel.onClose(() => (closed = true));
        const until = async (done: () => boolean, message: string) => {
          for (let i = 0; i < 100 && !done(); i++)
            await new Promise((resolve) => setTimeout(resolve, 100));
          expect(done(), message);
        };
        // One pulse once the watch is set up, then one for the change.
        await until(() => pulses >= 1, "The watch never reported in.");
        const settled = pulses;
        await seed("checkout-reads/watched.txt", "changed\n");
        await until(
          () => pulses > settled,
          "The watch missed a change in the checkout."
        );
        expect(!closed, "The watch closed by itself.");
      } finally {
        channel.close();
      }
    },
  },
  {
    op: "checkout.read",
    id: "checkout.read/command-manifest-ceiling",
    async run({ runner, session, seed }) {
      const path = "conformance/manifest-limit.txt";
      const content = "x".repeat(256 * 1024);
      const request = {
        target: { session },
        path,
        mode: "command-manifest",
        encoding: "utf8",
        maxBytes: null,
      } as const;
      await seed(path, content);
      const accepted = await runner.call("checkout.read", request);
      expect(accepted?.data === content, "A 256 KiB manifest did not fit.");
      await seed(path, content + "x");
      if (!accepted?.digest)
        throw new ScenarioFailure("Missing manifest guard.");
      for (const operation of [
        () => runner.call("checkout.read", request),
        () =>
          runner
            .call("checkout.exec", {
              target: { session, checkout: "current" },
              guard: { path, digest: accepted.digest! },
              argv: ["/bin/true"],
              env: {},
              timeoutMs: 1000,
              maxOutput: 1024,
              shell: "direct",
            })
            .then(applied),
      ])
        try {
          await operation();
          throw new ScenarioFailure("An oversized manifest was accepted.");
        } catch (error) {
          if (!(error instanceof RunnerCallError)) throw error;
          expect(
            error.code === "too_large" &&
              error.message.includes(path) &&
              error.message.includes("256 KiB"),
            `Manifest size error omitted its code, path or limit: ${error.code}: ${error.message}`
          );
        }
    },
  },
];

const interactiveTerminal: Scenario = {
  id: "terminal.open/interactive",
  op: "terminal.open",
  async run(fixture) {
    const { info, channel } = applied(
      await fixture.runner.open("terminal.open", {
        target: { session: fixture.session },
        cols: 91,
        rows: 37,
      })
    );
    try {
      const output = await new Promise<string>((resolve, reject) => {
        let output = "";
        channel.onClose(() =>
          reject(new ScenarioFailure("Terminal closed without an exit event."))
        );
        channel.onData((event) => {
          if (event.type === "output")
            output += Buffer.from(event.data, "base64").toString();
          if (event.type === "exit" && event.code === 7) resolve(output);
          else if (event.type !== "output")
            reject(
              new ScenarioFailure(
                `Unexpected terminal event ${JSON.stringify(event)}`
              )
            );
        });
        channel.write({
          type: "input",
          data: "stty size; pwd; id -u; id -un; exit 7\n",
        });
      });
      const lines = output.replaceAll("\r", "").split("\n");
      const dimensions = lines.indexOf("37 91");
      expect(
        dimensions >= 0,
        `The PTY did not start at the requested dimensions: ${JSON.stringify(output)}`
      );
      expect(
        lines[dimensions + 1] === info.cwd,
        "Terminal started outside the bound checkout."
      );
      expect(
        Number(lines[dimensions + 2]) > 0,
        "Terminal shell did not run as a non-root user."
      );
      expect(
        lines[dimensions + 3] === info.user,
        "Terminal did not report the workload user."
      );
    } finally {
      channel.close();
    }
  },
};

const putFile: Scenario = {
  id: "files.put/bytes",
  op: "files.put",
  async run({ runner, session }) {
    // Cross the 256 KiB stream and 1 MiB connection credit windows.
    const contents = "put contents ✓\n".repeat(150_000);
    const blob = Buffer.from(contents).toString("base64");
    const name = "put (1).txt";
    const { path } = applied(
      await runner.call("files.put", {
        session,
        name,
        size: Buffer.byteLength(contents),
        digest: createHash("sha256").update(contents).digest("hex"),
        blob,
      })
    );
    expect(
      displayPath(path).endsWith(`/${name}`),
      `files.put returned ${displayPath(path)}.`
    );
    const file = await runner.call("files.get", {
      session,
      path: displayPath(path),
    });
    expect(file.blob === blob, "files.get read other bytes at the path.");
  },
};

const runnerGitQueries: Scenario[] = [
  {
    op: "git.defaultBranch",
    id: "git.defaultBranch/checkout-path",
    async run({ runner, session }) {
      const binding = await runner.call("workspace.describe", { session });
      const { branch, currentBranch } = await runner.call("git.defaultBranch", {
        target: { path: binding.path },
      });
      expect(branch === "main", "The path's default branch was not found.");
      if (runner.describe().capabilities.pathCheckoutViews) {
        const context = await runner.call("git.context", {
          target: { path: binding.path },
        });
        expect(
          currentBranch === (context?.branch || null),
          "The path's current branch differs from its Git context."
        );
      } else {
        const context = await runner.call("git.context", {
          target: { session },
        });
        expect(
          currentBranch === (context?.branch || null),
          "The path's current branch differs from its session context."
        );
      }
    },
  },
  {
    op: "git.branches",
    id: "git.branches/session-origin",
    async run({ workspace }) {
      expect(workspace, "Missing managed runner fixture.");
      const { runner, repository } = workspace;
      const session = sessionFromWire("branch-query");
      applied(
        await runner.call("workspace.prepare", {
          session,
          source: {
            repository,
            checkout: { kind: "new", branch: "branch-query" },
          },
          copyIgnored: [],
          installDependencies: false,
        })
      );
      const { branches } = await runner.call("git.branches", {
        target: { session },
      });
      expect(
        branches.includes("main") && !branches.includes("branch-query"),
        "The branch picker did not read the origin."
      );
    },
  },
  {
    op: "git.base",
    id: "git.base/fallback",
    async run({ runner, session }) {
      const { base } = await runner.call("git.base", {
        target: { session },
        requested: "branch-does-not-exist",
        fallback: ["main"],
      });
      expect(base === "main", "The Git base did not resolve the fallback.");
    },
  },
];

const workspacePreparation: Scenario[] = [
  {
    op: "session.retire",
    id: "session.retire/retains-checkout",
    async run({ workspace }) {
      expect(workspace, "Missing managed runner fixture.");
      const { runner, repository } = workspace;
      const owner = sessionFromWire("retire-owner");
      const borrower = sessionFromWire("retire-borrower");
      const checkout = applied(
        await runner.call("workspace.prepare", {
          session: owner,
          source: {
            repository,
            checkout: { kind: "new", branch: "retire-checkout" },
          },
          copyIgnored: [],
          installDependencies: false,
        })
      );
      applied(
        await runner.call("workspace.prepare", {
          session: borrower,
          source: { session: owner },
          copyIgnored: [],
          installDependencies: false,
        })
      );
      const owned = await runner.call("workspace.observe", {
        session: owner,
        policy: "ownership",
      });
      const borrowed = await runner.call("workspace.observe", {
        session: borrower,
        policy: "ownership",
      });
      expect(
        owned.owner === String(owner) &&
          owned.borrowers.includes(String(borrower)),
        `Owner did not report public owner/borrower ids: ${JSON.stringify(owned)}`
      );
      expect(
        borrowed.ownership === "borrowed" && borrowed.owner === String(owner),
        "Borrower reported a storage key instead of its public owner."
      );
      await runner.call("session.retire", {
        session: owner,
        checkoutPending: true,
      });
      expect(
        (
          await runner.call("workspace.observe", {
            session: owner,
            policy: "ownership",
          })
        ).borrowers.includes(String(borrower)),
        "Pending retirement lost the checkout or borrower recovery binding."
      );
      await runner.call("session.retire", { session: borrower });
      expect(
        !(
          await runner.call("workspace.observe", {
            session: owner,
            policy: "ownership",
          })
        ).borrowers.includes(String(borrower)),
        "Retired borrower retained its binding."
      );
      await runner.call("session.retire", { session: owner });
      await runner.call("session.retire", { session: owner });
      const observed = await runner.call("workspace.observe", {
        session: owner,
        policy: "ownership",
      });
      expect(
        observed.ownership === "none",
        "Retired owner retained its binding."
      );
      expect(
        (await workspace.readRetained(
          displayPath(checkout.path),
          "target-matrix/read.txt"
        )) === "target-kind sentinel ✓\n",
        "Host retirement removed or changed the retained checkout."
      );
    },
  },

  {
    op: "workspace.prepare",
    id: "workspace.prepare/repository",
    async run({ runner: configured, workspace }) {
      expect(workspace, "Missing managed runner fixture.");
      const { runner, repository } = workspace;
      const session = sessionFromWire("prepare-new");
      if (workspace.configuredResume === "empty")
        expect(
          applied(await configured.call("workspace.resume", { session })) ===
            null,
          "An unknown configured session unexpectedly resumed."
        );
      else
        await rejectsWith(
          configured.call("workspace.resume", { session }).then(applied),
          "unsupported"
        );
      const request = {
        session,
        source: { repository, checkout: { kind: "new", branch: "feature" } },
        copyIgnored: [],
        installDependencies: true,
      } satisfies Req<"workspace.prepare">;
      const phases: string[] = [];
      let installed = false;
      const result = applied(
        await runner.call("workspace.prepare", request, {
          onEvent: (event) => {
            phases.push(event.phase);
            if (event.phase === "dependencies" && event.status === "done")
              installed = event.detail === "npm install completed";
          },
        })
      );
      expect(
        result.branch === "feature" && result.worktree?.base === "main",
        "Wrong branch or base."
      );
      expect(
        phases.includes("copy") && installed && phases.at(-1) === "ready",
        "Missing preparation progress."
      );
      phases.length = 0;
      const repeat = applied(
        await runner.call("workspace.prepare", request, {
          onEvent: (event) => {
            phases.push(event.phase);
          },
        })
      );
      expect(
        repeat.path === result.path && phases.join() === "ready",
        "Repeat did not reuse its receipt."
      );
      await rejectsWith(
        runner
          .call("workspace.prepare", {
            ...request,
            source: {
              repository,
              checkout: { kind: "branch", branch: "main" },
            },
          })
          .then(applied),
        "conflict"
      );
      await workspace.proveIsolation(session, displayPath(result.path));
      const reused = applied(
        await runner.call("workspace.prepare", {
          ...request,
          session: sessionFromWire("prepare-reuse"),
          source: {
            repository,
            checkout: { kind: "branch", branch: "feature" },
          },
          installDependencies: false,
        })
      );
      expect(
        reused.branch === "feature" && reused.path !== result.path,
        "Removal left the branch registered to the old worktree."
      );
    },
  },
  {
    op: "workspace.prepare",
    id: "workspace.prepare/directory-and-relaunch",
    async run({ runner: configured, session: configuredSession, workspace }) {
      expect(workspace, "Missing managed runner fixture.");
      const source = await configured.call("workspace.describe", {
        session: configuredSession,
      });
      const { runner } = workspace;
      const session = sessionFromWire("directory-worktree");
      const prepared = applied(
        await runner.call("workspace.prepare", {
          session,
          source: { directory: pathFromWire(displayPath(source.path)) },
          worktree: {
            name: "directory-worktree",
            create: true,
            branch: "directory-worktree",
            base: "main",
          },
          copyIgnored: [],
          installDependencies: false,
        })
      );
      expect(
        prepared.origin === null && prepared.path !== source.path,
        "Preparing from the current directory required an origin."
      );
      try {
        applied(await runner.call("session.launch", launchRequest(session)));
        await runner.call("session.stop", { session, force: true });
        applied(await runner.call("session.launch", launchRequest(session)));
        const attached = await runner.call("workspace.describe", { session });
        expect(attached.path === prepared.path, "Relaunch switched checkouts.");
      } finally {
        await runner.call("session.stop", { session, force: true });
        await runner.call("session.discard", { session });
      }
    },
  },
  {
    op: "workspace.resume",
    id: "workspace.resume/interrupted",
    async run({ workspace }) {
      expect(workspace, "Missing managed runner fixture.");
      const { runner, repository } = workspace;
      const session = sessionFromWire("prepare-existing");
      expect(
        applied(await runner.call("workspace.resume", { session })) === null,
        "An unknown session unexpectedly resumed."
      );
      const result = applied(
        await runner.call("workspace.prepare", {
          session,
          source: { repository, checkout: { kind: "branch", branch: "main" } },
          copyIgnored: [],
          installDependencies: false,
        })
      );
      expect(result.branch === "main", "Wrong existing branch.");
      await workspace.interrupt(session);
      const phases: string[] = [];
      const resumed = applied(
        await runner.call(
          "workspace.resume",
          { session },
          {
            onEvent: (event) => {
              phases.push(event.phase);
            },
          }
        )
      );
      expect(
        resumed?.path === result.path && resumed.branch === "main",
        "Resume did not recover the checkout."
      );
      expect(
        phases.includes("copy") && phases.at(-1) === "ready",
        "Resume did not finish its recorded worktree."
      );
    },
  },
];

/**
 * `policy: "ownership"` answers who owns the session's checkout without
 * reading its state (no Git status or fetch); absent, the state is read.
 */
export const workspaceObserveOwnership: Scenario = {
  op: "workspace.observe",
  id: "workspace.observe/ownership-reads-no-state",
  async run({ workspace }) {
    expect(workspace, "Missing managed runner fixture.");
    const { runner, repository } = workspace;
    const session = sessionFromWire("observe-ownership");
    applied(
      await runner.call("workspace.prepare", {
        session,
        source: {
          repository,
          checkout: { kind: "new", branch: "observe-ownership" },
        },
        copyIgnored: [],
        installDependencies: false,
      })
    );
    try {
      const ownership = await runner.call("workspace.observe", {
        session,
        policy: "ownership",
      });
      expect(
        ownership.ownership === "owned" && ownership.checkout === null,
        "An ownership observation read the checkout's state."
      );
      const changes = await runner.call("workspace.observe", { session });
      expect(
        changes.ownership === "owned" && changes.checkout !== null,
        "An observation without a policy did not read the checkout's state."
      );
    } finally {
      await runner
        .call("workspace.release", {
          session,
          deleteBranch: true,
          originalBranch: "observe-ownership",
        })
        .catch(() => {});
    }
  },
};

const workspaceRelease: Scenario = {
  op: "workspace.release",
  id: "workspace.release/owned-and-protected",
  async run({ runner, session, workspace }) {
    expect(workspace, "Missing managed runner fixture.");
    await workspace.proveRelease(runner, session);
  },
};

/** Offline contract checks: all paths and repositories come from the lane. */
const offlineScenarios: readonly Scenario[] = [
  {
    op: "runner.health",
    id: "runner.health/success",
    async run({ runner }) {
      await runner.call("runner.health", {});
    },
  },
  {
    op: "github.login.cancel",
    id: "github.login.cancel/no-login",
    async run({ runner }) {
      const result = await runner.call("github.login.cancel", {
        requestId: "conformance-cancel",
      });
      expect(
        result.status === "signed-out",
        "Cancelling an absent login changed account state."
      );
    },
  },
  {
    op: "github.logout",
    id: "github.logout/already-signed-out",
    async run({ runner }) {
      for (let i = 0; i < 2; i++) {
        const result = await runner.call("github.logout", {});
        expect(
          result.status === "signed-out",
          "Repeated signed-out logout was not idempotent."
        );
      }
    },
  },
  {
    op: "github.account",
    id: "github.account/signed-out",
    async run({ runner }) {
      const result = await runner.call("github.account", {});
      expect(
        result.status === "signed-out",
        "Isolated GitHub config did not report signed out."
      );
    },
  },
  {
    op: "workspace.describe",
    id: "workspace.describe/binding-and-missing",
    async run({ runner, session }) {
      const binding = await runner.call("workspace.describe", { session });
      expect(
        displayPath(binding.path).startsWith("/"),
        "Binding path must be absolute."
      );
      expect(
        !binding.moved && binding.origin === null,
        "Unexpected initial checkout binding."
      );
      await rejectsWith(
        runner.call("workspace.describe", { session: UNKNOWN_SESSION }),
        "not_found"
      );
    },
  },
  {
    op: "workspace.select",
    id: "workspace.select/move-and-reset",
    async run({ runner, session, seed, workspace }) {
      const before = await runner.call("workspace.describe", { session });
      await seed("offline/nested/file.txt", "nested");
      const selected = await runner.call("workspace.select", {
        session,
        path: pathFromWire(displayPath(before.path) + "/offline/nested"),
      });
      expect(
        selected.path === before.path && !selected.moved,
        "Selecting a Git subdirectory must select its checkout root."
      );
      await rejectsWith(
        runner.call("workspace.select", {
          session,
          path: pathFromWire(displayPath(before.path) + "/offline/missing"),
        }),
        "invalid"
      );
      expect(
        workspace?.selectionDirectory,
        "Missing workspace selection fixture."
      );
      try {
        const moved = await runner.call("workspace.select", {
          session,
          path: pathFromWire(workspace.selectionDirectory),
        });
        expect(
          moved.moved &&
            displayPath(moved.path) === workspace.selectionDirectory,
          "Selecting another directory did not move the session."
        );
        const described = await runner.call("workspace.describe", { session });
        expect(
          described.path === moved.path && described.moved,
          "Selection was not retained in its binding."
        );
      } finally {
        await runner.call("workspace.select", { session, path: null });
      }
      const reset = await runner.call("workspace.select", {
        session,
        path: null,
      });
      expect(
        reset.path === before.path && !reset.moved,
        "Reset changed the original checkout."
      );
    },
  },
  {
    op: "path.resolve",
    id: "path.resolve/existing-and-missing",
    async run({ runner, session }) {
      const binding = await runner.call("workspace.describe", { session });
      const path = displayPath(binding.path);
      const resolved = await runner.call("path.resolve", {
        path,
        git: false,
        canonical: [path, path + "/offline/missing"],
      });
      expect(
        resolved.exists &&
          resolved.isDirectory &&
          resolved.canonicalPath === binding.path &&
          resolved.git === null,
        "Path resolution lost directory identity or ignored git:false."
      );
      expect(
        resolved.canonical?.[0] === binding.path &&
          resolved.canonical[1] === null,
        "Canonical results must retain request order and missing paths."
      );
      const missing = await runner.call("path.resolve", {
        path: path + "/offline/missing",
        git: false,
      });
      expect(
        !missing.exists &&
          !missing.isDirectory &&
          missing.canonicalPath === null,
        "Missing path resolved as present."
      );
    },
  },
  {
    op: "path.complete",
    id: "path.complete/prefix-and-limit",
    async run({ runner, session, seed }) {
      await seed("offline/completion/alpha/file", "a");
      await seed("offline/completion/alpine/file", "b");
      const binding = await runner.call("workspace.describe", { session });
      const prefix = displayPath(binding.path) + "/offline/completion/al";
      const all = await runner.call("path.complete", { prefix, limit: 20 });
      expect(
        all.completions.includes(prefix + "pha") &&
          all.completions.includes(prefix + "pine"),
        "Completion missed matching directories."
      );
      const limited = await runner.call("path.complete", { prefix, limit: 1 });
      expect(
        limited.completions.length === 1 &&
          all.completions.includes(limited.completions[0]!),
        "Completion did not honor its limit."
      );
    },
  },
  {
    op: "checkout.access",
    id: "checkout.access/present-and-missing",
    async run({ runner, session, seed }) {
      await seed("offline/access.txt", "access");
      expect(
        await runner.call("checkout.access", {
          target: { session },
          path: "offline/access.txt",
        }),
        "Existing file was inaccessible."
      );
      expect(
        !(await runner.call("checkout.access", {
          target: { session },
          path: "offline/missing.txt",
        })),
        "Missing file was accessible."
      );
    },
  },
  {
    op: "checkout.write",
    id: "checkout.write/create-update-and-stale",
    async run({ runner, session }) {
      const target = { session };
      const path = "offline/written.txt";
      const data = "created café\n";
      const created = applied(
        await runner.call("checkout.write", {
          target,
          path,
          data,
          expectedDigest: null,
        })
      );
      expect(
        created.digest === createHash("sha256").update(data).digest("hex"),
        "Write digest differs from bytes."
      );
      const updated = applied(
        await runner.call("checkout.write", {
          target,
          path,
          data: "updated\n",
          expectedDigest: created.digest,
        })
      );
      await rejectsWith(
        runner
          .call("checkout.write", {
            target,
            path,
            data: "stale\n",
            expectedDigest: created.digest,
          })
          .then(applied),
        "stale"
      );
      const read = await runner.call("checkout.read", {
        target,
        path,
        encoding: "utf8",
        maxBytes: null,
      });
      expect(
        read?.data === "updated\n" && read.digest === updated.digest,
        "Stale write changed committed content."
      );
      await rejectsWith(
        runner
          .call("checkout.write", {
            target,
            path: "../escape.txt",
            data: "escape",
            expectedDigest: null,
          })
          .then(applied),
        "forbidden"
      );
    },
  },
  {
    op: "git.context",
    id: "git.context/bound-checkout",
    async run({ runner, session }) {
      const binding = await runner.call("workspace.describe", { session });
      const context = await runner.call("git.context", { target: { session } });
      expect(
        context?.branch === "main" &&
          context.worktreePath === binding.path &&
          !context.isWorktree,
        "Git context differs from bound primary checkout."
      );
    },
  },
  {
    op: "git.roots",
    id: "git.roots/bound-and-checkout-only",
    async run({ runner, session }) {
      const binding = await runner.call("workspace.describe", { session });
      const roots = await runner.call("git.roots", { target: { session } });
      expect(
        roots.checkoutRoot === binding.path &&
          roots.repositoryRoot === binding.path,
        "Git roots differ from primary checkout."
      );
      const checkout = await runner.call("git.roots", {
        target: { session },
        checkoutOnly: true,
      });
      expect(
        checkout.checkoutRoot === binding.path,
        "Independent checkout probe lost checkout root."
      );
    },
  },
  {
    op: "git.origin",
    id: "git.origin/no-remote",
    async run({ runner, session }) {
      const binding = await runner.call("workspace.describe", { session });
      expect(
        (await runner.call("git.origin", { path: displayPath(binding.path) }))
          .url === null,
        "Origin appeared on a checkout without a remote."
      );
    },
  },
  {
    op: "git.remoteHeads",
    id: "git.remoteHeads/local-bare",
    async run({ runner, workspace }) {
      expect(workspace, "Missing offline repository fixture.");
      const querySession = sessionFromWire("remote-heads-query");
      const prepared = applied(
        await workspace.runner.call("workspace.prepare", {
          session: querySession,
          source: {
            repository: workspace.repository,
            checkout: { kind: "new", branch: "remote-heads-query" },
          },
          copyIgnored: [],
          installDependencies: false,
        })
      );
      const { branches } = await runner.call("git.remoteHeads", {
        path: displayPath(prepared.path),
      });
      expect(
        branches.includes("main") && new Set(branches).size === branches.length,
        "Bare repository heads were missing or duplicated."
      );
    },
  },
  {
    op: "engine.list",
    id: "engine.list/presence-only",
    async run({ runner }) {
      const { entries } = await runner.call("engine.list", {
        refresh: false,
        include: [],
      });
      expect(
        RUNNER_ENGINES.every((engine) =>
          entries.some((row) => row.id === engine)
        ) && new Set(entries.map((row) => row.id)).size === entries.length,
        "Engine inventory is empty or duplicated."
      );
      expect(
        entries.every(
          (row) =>
            row.version === null &&
            row.signedIn === null &&
            row.actions.length === 0
        ),
        "Presence-only inventory probed excluded details."
      );
    },
  },
];

const fakeGitHub: Scenario[] = [
  {
    op: "github.account",
    id: "github.account/signed-in-path-only",
    async run({ runner, github }) {
      expect(github, "Missing isolated gh fixture");
      await github.signedIn(true);
      try {
        const account = await runner.call("github.account", {});
        expect(
          account.status === "signed-in" && account.login === "fixture-user",
          "PATH-only gh account was not used"
        );
      } finally {
        await github.signedIn(false);
      }
    },
  },
  {
    op: "github.repositories",
    id: "github.repositories/path-only",
    async run({ runner, github }) {
      expect(github, "Missing isolated gh fixture");
      await github.signedIn(true);
      try {
        const v = await runner.call("github.repositories", { query: "sample" });
        expect(
          v.repositories.length === 1 &&
            v.repositories[0]?.name === "fixture/sample",
          "Wrong PATH-only repository search results"
        );
      } finally {
        await github.signedIn(false);
      }
    },
  },
  {
    op: "github.branches",
    id: "github.branches/path-only",
    async run({ runner, github }) {
      expect(github, "Missing isolated gh fixture");
      await github.signedIn(true);
      try {
        const v = await runner.call("github.branches", {
          owner: "fixture",
          repo: "sample",
        });
        expect(
          v.defaultBranch === "main" && v.branches.includes("feature/fixture"),
          "Wrong PATH-only GitHub branch results"
        );
      } finally {
        await github.signedIn(false);
      }
    },
  },
  {
    op: "github.login.start",
    id: "github.login.start/device-flow-and-signed-in",
    async run({ runner, github, signal }) {
      expect(github, "Missing isolated gh fixture");
      await github.signedIn(false);
      const started = applied(
        await runner.call("github.login.start", {
          requestId: "gh-login-start-device",
        })
      );
      expect(
        started.status === "pending",
        `Expected pending GitHub login, got: ${JSON.stringify(started)}`
      );
      try {
        const account = await waitForState(
          runner,
          signal,
          (callSignal) =>
            runner.call("github.account", {}, { signal: callSignal }),
          (current) => current.status === "pending" && !current.code,
          "GitHub device code"
        );
        expect(
          account.status === "pending" &&
            account.code === "ABCD-1234" &&
            account.verificationUrl === "https://github.com/login/device",
          `Unexpected pending GitHub account state: ${JSON.stringify(account)}`
        );
      } finally {
        const cancelled = await runner.call("github.login.cancel", {
          requestId: "gh-login-cancel-device",
        });
        expect(
          cancelled.status === "signed-out",
          `Cancel did not return signed-out: ${JSON.stringify(cancelled)}`
        );
      }
      await github.signedIn(true);
      try {
        const signedIn = applied(
          await runner.call("github.login.start", {
            requestId: "gh-login-start-signed-in",
          })
        );
        expect(
          signedIn.status === "signed-in" && signedIn.login === "fixture-user",
          `Signed-in github.login.start did not report account: ${JSON.stringify(signedIn)}`
        );
      } finally {
        await github.signedIn(false);
      }
    },
  },
  {
    op: "github.pr.head",
    id: "github.pr.head/repository-and-cwd",
    async run({ runner, session, github }) {
      expect(github, "Missing isolated gh fixture");
      await github.signedIn(true);
      try {
        const binding = await runner.call("workspace.describe", { session });
        const direct = await runner.call("github.pr.head", {
          owner: "fixture",
          repo: "sample",
          number: 7,
        });
        expect(
          direct.url === "https://github.com/fixture/sample.git" &&
            direct.branch === "feature/pr-7",
          `Unexpected github.pr.head result: ${JSON.stringify(direct)}`
        );
        const atPath = await runner.call("github.pr.head", {
          owner: "fixture",
          repo: "sample",
          number: 7,
          cwd: binding.path,
        });
        expect(
          atPath.url === direct.url && atPath.branch === direct.branch,
          `Unexpected github.pr.head cwd result: ${JSON.stringify(atPath)}`
        );
      } finally {
        await github.signedIn(false);
      }
    },
  },
  {
    op: "github.pr.status",
    id: "github.pr.status/observation",
    async run({ runner, github }) {
      expect(github, "Missing isolated gh fixture");
      await github.signedIn(true);
      try {
        const status = await runner.call("github.pr.status", {
          owner: "fixture",
          repo: "sample",
          number: 7,
        });
        expect(
          status.state === "OPEN" &&
            status.draft === false &&
            status.title === "Fixture PR" &&
            status.head === "a".repeat(40) &&
            Array.isArray(status.rollup) &&
            status.rollup.length === 1 &&
            typeof status.credentialContext === "string" &&
            /^[a-f0-9]{64}$/.test(status.credentialContext),
          `Unexpected github.pr.status result: ${JSON.stringify(status)}`
        );
      } finally {
        await github.signedIn(false);
      }
    },
  },
  {
    op: "github.pr.details",
    id: "github.pr.details/evidence",
    async run({ runner, github }) {
      expect(github, "Missing isolated gh fixture");
      await github.signedIn(true);
      try {
        const details = await runner.call("github.pr.details", {
          owner: "fixture",
          repo: "sample",
          number: 7,
        });
        expect(
          details !== null &&
            details.number === 7 &&
            details.title === "Fixture PR" &&
            details.body === "Fixture body" &&
            details.baseRefName === "main" &&
            details.headRefName === "feature/pr-7" &&
            details.headRefOid === "a".repeat(40) &&
            details.additions === 3 &&
            details.deletions === 1 &&
            details.files.length === 1 &&
            details.files[0]?.path === "src/fixture.ts",
          `Unexpected github.pr.details result: ${JSON.stringify(details)}`
        );
      } finally {
        await github.signedIn(false);
      }
    },
  },
  {
    op: "github.pr.diff",
    id: "github.pr.diff/files-and-credential-scope",
    async run({ runner, github }) {
      expect(github, "Missing isolated gh fixture");
      await github.signedIn(true);
      try {
        const details = await runner.call("github.pr.details", {
          owner: "fixture",
          repo: "sample",
          number: 7,
        });
        expect(details !== null, "Missing PR details before diff.");
        const diff = await runner.call("github.pr.diff", {
          owner: "fixture",
          repo: "sample",
          number: 7,
          head: details.headRefOid,
          ...(details.baseRefOid ? { base: details.baseRefOid } : {}),
          ...(details.credentialContext
            ? { context: details.credentialContext }
            : {}),
        });
        expect(
          diff !== null &&
            diff.files.length === 1 &&
            diff.files[0]?.path === "src/fixture.ts" &&
            diff.files[0]?.additions === 3 &&
            diff.files[0]?.deletions === 1 &&
            diff.files[0]?.patch?.includes("+new"),
          `Unexpected github.pr.diff result: ${JSON.stringify(diff)}`
        );
        if (details.credentialContext) {
          const withoutContext = await runner.call("github.pr.diff", {
            owner: "fixture",
            repo: "sample",
            number: 7,
            head: details.headRefOid,
            ...(details.baseRefOid ? { base: details.baseRefOid } : {}),
          });
          expect(
            withoutContext === null,
            "Credential-scoped github.pr.diff accepted a call without context."
          );
          const wrongContext = await runner.call("github.pr.diff", {
            owner: "fixture",
            repo: "sample",
            number: 7,
            head: details.headRefOid,
            ...(details.baseRefOid ? { base: details.baseRefOid } : {}),
            context: "0".repeat(64),
          });
          expect(
            wrongContext === null,
            "Credential-scoped github.pr.diff accepted a mismatched context."
          );
        } else {
          expect(
            diff.base === "b".repeat(40),
            `Unscoped github.pr.diff did not report resolved base: ${JSON.stringify(diff)}`
          );
        }
      } finally {
        await github.signedIn(false);
      }
    },
  },
];

async function waitForState<T>(
  runner: Runner,
  signal: AbortSignal | undefined,
  read: (signal?: AbortSignal) => Promise<T>,
  isPending: (value: T) => boolean,
  description: string
): Promise<T> {
  let value = await read(signal);
  while (isPending(value)) {
    if (signal?.aborted)
      throw new ScenarioFailure(`Aborted while waiting for ${description}.`);
    if (runner.connection.state !== "ready")
      throw new ScenarioFailure(
        `Runner disconnected while waiting for ${description}.`
      );
    await new Promise<void>((resolve) => setImmediate(resolve));
    value = await read(signal);
  }
  return value;
}

const FALLBACK_UPDATE_TARGET = {
  version: "2.0.0",
  os: "linux",
  arch: "x64",
  sha256: "a".repeat(64),
  revision: "0".repeat(40),
};

async function stageUpdateReady(
  runner: Runner,
  attempt: string,
  target: Req<"update.offer">["target"],
  signal?: AbortSignal
) {
  const status = await waitForState(
    runner,
    signal,
    (callSignal) =>
      runner
        .call(
          "update.offer",
          { attempt, target, retry: false },
          { signal: callSignal }
        )
        .then(applied),
    (current) => current.phase === "deferred" && current.reason === "staging",
    "update staging to complete"
  );
  expect(
    status.attemptId === attempt &&
      status.phase === "deferred" &&
      status.reason === "ready",
    `Expected ready staged update, got: ${JSON.stringify(status)}`
  );
  return status;
}

const runnerUpdates: Scenario[] = [
  {
    op: "update.offer",
    id: "update.offer/capability-and-staging",
    async run({ runner, workspace, signal }) {
      const advert = runner.describe().capabilities.selfUpdate;
      if (!advert) {
        await rejectsWith(
          runner
            .call("update.offer", {
              attempt: randomUUID(),
              target: FALLBACK_UPDATE_TARGET,
              retry: false,
            })
            .then(applied),
          "unsupported"
        );
        return;
      }
      if (workspace && !workspace.runner.describe().capabilities.selfUpdate) {
        await rejectsWith(
          workspace.runner
            .call("update.offer", {
              attempt: randomUUID(),
              target: FALLBACK_UPDATE_TARGET,
              retry: false,
            })
            .then(applied),
          "unsupported"
        );
      }
      const installed = applied(
        await runner.call("update.offer", {
          attempt: randomUUID(),
          target: {
            version: advert.version,
            os: advert.os,
            arch: advert.arch,
            sha256: advert.installedSha256,
            revision: advert.revision,
          },
          retry: false,
        })
      );
      expect(
        installed.phase === "confirmed" &&
          installed.installed.sha256 === advert.installedSha256,
        `Offering installed digest did not confirm: ${JSON.stringify(installed)}`
      );
      const wrongArch = applied(
        await runner.call("update.offer", {
          attempt: randomUUID(),
          target: {
            version: advert.version,
            os: advert.os,
            arch: advert.arch === "x64" ? "arm64" : "x64",
            sha256: "b".repeat(64),
            revision: advert.revision,
          },
          retry: false,
        })
      );
      expect(
        wrongArch.phase === "deferred" && wrongArch.reason === "verify_failed",
        `Wrong arch offer was not refused: ${JSON.stringify(wrongArch)}`
      );
      const attempt = randomUUID();
      const target = {
        version: advert.version,
        os: advert.os,
        arch: advert.arch,
        sha256: "1".repeat(64),
        revision: advert.revision,
      };
      try {
        await stageUpdateReady(runner, attempt, target, signal);
      } finally {
        await runner
          .call("update.cancel", {
            attempt,
            reason: "policy_changed",
          })
          .catch(() => {});
      }
    },
  },
  {
    op: "update.fence",
    id: "update.fence/gate-and-unknown",
    async run({ runner, session, signal }) {
      const advert = runner.describe().capabilities.selfUpdate;
      if (!advert) {
        await rejectsWith(
          runner
            .call("update.fence", {
              attempt: randomUUID(),
              retained: true,
            })
            .then(applied),
          "unsupported"
        );
        return;
      }
      const unknown = applied(
        await runner.call("update.fence", {
          attempt: randomUUID(),
          retained: true,
        })
      );
      expect(
        unknown.phase === "deferred" && unknown.reason === "cancelled",
        `Unknown fence attempt was not cancelled: ${JSON.stringify(unknown)}`
      );
      const blockedAttempt = randomUUID();
      const target = {
        version: advert.version,
        os: advert.os,
        arch: advert.arch,
        sha256: "2".repeat(64),
        revision: advert.revision,
      };
      try {
        await stageUpdateReady(runner, blockedAttempt, target, signal);
        const blocked = applied(
          await runner.call("update.fence", {
            attempt: blockedAttempt,
            retained: false,
          })
        );
        expect(
          blocked.phase === "deferred" &&
            blocked.reason === "operations_pending",
          `Non-retaining fence with live session did not defer: ${JSON.stringify(blocked)}`
        );
      } finally {
        await runner
          .call("update.cancel", {
            attempt: blockedAttempt,
            reason: "policy_changed",
          })
          .catch(() => {});
      }
      const attempt = randomUUID();
      try {
        await stageUpdateReady(runner, attempt, target, signal);
        const fenced = applied(
          await runner.call("update.fence", { attempt, retained: true })
        );
        expect(
          fenced.phase === "deferred" &&
            fenced.reason === "fence_ready" &&
            fenced.requiresQuiescence === false &&
            Array.isArray(fenced.retained) &&
            fenced.retained.length > 0,
          `Retaining fence did not reach fence_ready with retained sessions: ${JSON.stringify(fenced)}`
        );
        await rejectsWith(
          runner.call("workspace.describe", { session }),
          "fenced"
        );
      } finally {
        await runner
          .call("update.cancel", {
            attempt,
            reason: "policy_changed",
          })
          .catch(() => {});
      }
      await runner.call("workspace.describe", { session });
    },
  },
  {
    op: "update.activate",
    id: "update.activate/unknown-and-unavailable-trial",
    async run({ runner, session, signal }) {
      const advert = runner.describe().capabilities.selfUpdate;
      if (!advert) {
        await rejectsWith(
          runner
            .call("update.activate", {
              attempt: randomUUID(),
            })
            .then(applied),
          "unsupported"
        );
        return;
      }
      const unknown = applied(
        await runner.call("update.activate", {
          attempt: randomUUID(),
        })
      );
      expect(
        unknown.phase === "deferred" && unknown.reason === "cancelled",
        `Unknown activate attempt was not cancelled: ${JSON.stringify(unknown)}`
      );
      const attempt = randomUUID();
      const target = {
        version: advert.version,
        os: advert.os,
        arch: advert.arch,
        sha256: "3".repeat(64),
        revision: advert.revision,
      };
      try {
        await stageUpdateReady(runner, attempt, target, signal);
        const fenced = applied(
          await runner.call("update.fence", { attempt, retained: true })
        );
        expect(
          fenced.phase === "deferred" && fenced.reason === "fence_ready",
          `Fence failed before activate: ${JSON.stringify(fenced)}`
        );
        const activated = applied(
          await runner.call("update.activate", { attempt })
        );
        expect(
          activated.phase === "deferred" && activated.reason === "cancelled",
          `Activate without trial helper did not release cleanly: ${JSON.stringify(activated)}`
        );
      } finally {
        await runner
          .call("update.cancel", { attempt, reason: "policy_changed" })
          .catch(() => {});
      }
      await runner.call("workspace.describe", { session });
    },
  },
  {
    op: "update.confirm",
    id: "update.confirm/unknown-and-fenced",
    async run({ runner, signal }) {
      const advert = runner.describe().capabilities.selfUpdate;
      if (!advert) {
        await rejectsWith(
          runner
            .call("update.confirm", {
              attempt: randomUUID(),
              revision: FALLBACK_UPDATE_TARGET.revision,
              sha256: FALLBACK_UPDATE_TARGET.sha256,
            })
            .then(applied),
          "unsupported"
        );
        return;
      }
      const unknown = applied(
        await runner.call("update.confirm", {
          attempt: randomUUID(),
          revision: advert.revision,
          sha256: "4".repeat(64),
        })
      );
      expect(
        unknown.phase === "deferred" && unknown.reason === "cancelled",
        `Unknown confirm attempt was not cancelled: ${JSON.stringify(unknown)}`
      );
      const attempt = randomUUID();
      const target = {
        version: advert.version,
        os: advert.os,
        arch: advert.arch,
        sha256: "4".repeat(64),
        revision: advert.revision,
      };
      try {
        await stageUpdateReady(runner, attempt, target, signal);
        const fenced = applied(
          await runner.call("update.fence", { attempt, retained: true })
        );
        expect(
          fenced.phase === "deferred" && fenced.reason === "fence_ready",
          `Fence failed before confirm: ${JSON.stringify(fenced)}`
        );
        const confirmed = applied(
          await runner.call("update.confirm", {
            attempt,
            revision: target.revision,
            sha256: target.sha256,
          })
        );
        expect(
          confirmed.phase === "deferred" && confirmed.reason === "fence_ready",
          `Confirm on non-activating fence changed phase: ${JSON.stringify(confirmed)}`
        );
      } finally {
        await runner
          .call("update.cancel", {
            attempt,
            reason: "policy_changed",
          })
          .catch(() => {});
      }
    },
  },
  {
    op: "update.cancel",
    id: "update.cancel/unknown-and-releases-fence",
    async run({ runner, session, signal }) {
      const advert = runner.describe().capabilities.selfUpdate;
      if (!advert) {
        await rejectsWith(
          runner.call("update.cancel", {
            attempt: randomUUID(),
            reason: "policy_changed",
          }),
          "unsupported"
        );
        return;
      }
      const unknown = await runner.call("update.cancel", {
        attempt: randomUUID(),
        reason: "policy_changed",
      });
      expect(
        unknown.phase === "deferred" && unknown.reason === "cancelled",
        `Unknown cancel attempt was not cancelled: ${JSON.stringify(unknown)}`
      );
      const attempt = randomUUID();
      const target = {
        version: advert.version,
        os: advert.os,
        arch: advert.arch,
        sha256: "5".repeat(64),
        revision: advert.revision,
      };
      try {
        await stageUpdateReady(runner, attempt, target, signal);
        const fenced = applied(
          await runner.call("update.fence", { attempt, retained: true })
        );
        expect(
          fenced.phase === "deferred" && fenced.reason === "fence_ready",
          `Fence failed before cancel: ${JSON.stringify(fenced)}`
        );
        await rejectsWith(
          runner.call("workspace.describe", { session }),
          "fenced"
        );
        const cancelled = await runner.call("update.cancel", {
          attempt,
          reason: "quiesce_timeout",
        });
        expect(
          cancelled.phase === "deferred" && cancelled.reason === "cancelled",
          `Cancel did not return cancelled: ${JSON.stringify(cancelled)}`
        );
        const repeated = await runner.call("update.cancel", {
          attempt,
          reason: "quiesce_timeout",
        });
        expect(
          repeated.phase === "deferred" && repeated.reason === "cancelled",
          `Repeated cancel was not idempotent: ${JSON.stringify(repeated)}`
        );
      } finally {
        await runner
          .call("update.cancel", { attempt, reason: "policy_changed" })
          .catch(() => {});
      }
      await runner.call("workspace.describe", { session });
    },
  },
];

const engineSignIn: Scenario[] = [
  {
    op: "engine.login.start",
    id: "engine.login.start/events-and-waiting",
    async run({ runner }) {
      const events: Event<"engine.login.start">[] = [];
      const started = applied(
        await runner.call(
          "engine.login.start",
          {
            engine: "claude",
            restart: true,
            requestId: "login-start-events",
          },
          { onEvent: (event) => events.push(event) }
        )
      );
      try {
        expect(
          started.engine === "claude" &&
            started.status === "waiting" &&
            started.needsCode &&
            typeof started.url === "string",
          `Unexpected sign-in start result: ${JSON.stringify(started)}`
        );
        expect(
          events.some(
            (event) =>
              event.type === "login_update" &&
              event.login.id === started.id &&
              event.login.status === "starting"
          ),
          "Sign-in start did not emit the starting login_update before its reply."
        );
      } finally {
        await runner.call("engine.login.cancel", { loginId: started.id });
      }
    },
  },
  {
    op: "engine.login.status",
    id: "engine.login.status/waiting-and-missing",
    async run({ runner }) {
      await rejectsWith(
        runner.call("engine.login.status", {
          loginId: "conformance-missing-status",
        }),
        "not_found"
      );
      const started = applied(
        await runner.call("engine.login.start", {
          engine: "claude",
          restart: true,
          requestId: "login-status-start",
        })
      );
      try {
        const waiting = await runner.call("engine.login.status", {
          loginId: started.id,
        });
        expect(
          waiting.id === started.id &&
            waiting.engine === "claude" &&
            waiting.status === "waiting" &&
            waiting.needsCode &&
            waiting.url === started.url,
          `Unexpected waiting login status: ${JSON.stringify(waiting)}`
        );
      } finally {
        await runner.call("engine.login.cancel", { loginId: started.id });
      }
      const cancelled = await runner.call("engine.login.status", {
        loginId: started.id,
      });
      expect(
        cancelled.id === started.id &&
          cancelled.status === "cancelled" &&
          cancelled.url === undefined &&
          typeof cancelled.finishedAt === "string",
        `Unexpected cancelled login status: ${JSON.stringify(cancelled)}`
      );
    },
  },
  {
    op: "engine.login.cancel",
    id: "engine.login.cancel/repeat-and-missing",
    async run({ runner }) {
      await rejectsWith(
        runner.call("engine.login.cancel", {
          loginId: "conformance-missing-cancel",
        }),
        "not_found"
      );
      const started = applied(
        await runner.call("engine.login.start", {
          engine: "claude",
          restart: true,
          requestId: "login-cancel-start",
        })
      );
      const cancelled = await runner.call("engine.login.cancel", {
        loginId: started.id,
      });
      expect(
        cancelled.id === started.id &&
          cancelled.status === "cancelled" &&
          cancelled.url === undefined &&
          typeof cancelled.finishedAt === "string",
        `Cancel did not finish the login: ${JSON.stringify(cancelled)}`
      );
      const repeated = await runner.call("engine.login.cancel", {
        loginId: started.id,
      });
      expect(
        repeated.id === started.id &&
          repeated.status === "cancelled" &&
          repeated.finishedAt === cancelled.finishedAt,
        "Repeated cancel changed the finished login state."
      );
    },
  },
  {
    op: "engine.login.submit",
    id: "engine.login.submit/success-and-failure",
    async run({ runner, signal }) {
      await rejectsWith(
        runner
          .call("engine.login.submit", {
            loginId: "conformance-missing-submit",
            code: "fixture-ok",
            requestId: "login-submit-missing",
          })
          .then(applied),
        "not_found"
      );
      const okStart = applied(
        await runner.call("engine.login.start", {
          engine: "claude",
          restart: true,
          requestId: "login-submit-ok-start",
        })
      );
      try {
        const verifying = applied(
          await runner.call("engine.login.submit", {
            loginId: okStart.id,
            code: "fixture-ok",
            requestId: "login-submit-ok",
          })
        );
        expect(
          verifying.id === okStart.id && verifying.status === "verifying",
          `Expected verifying status after submit, got: ${JSON.stringify(verifying)}`
        );
        const settled = await waitForState(
          runner,
          signal,
          (callSignal) =>
            runner.call(
              "engine.login.status",
              { loginId: okStart.id },
              { signal: callSignal }
            ),
          (current) => current.status === "verifying",
          "engine.login.submit success"
        );
        expect(
          settled.status === "succeeded" &&
            settled.detail === "fixture@example.invalid" &&
            settled.url === undefined &&
            typeof settled.finishedAt === "string",
          `Expected succeeded login after fixture-ok, got: ${JSON.stringify(settled)}`
        );
      } finally {
        await runner
          .call("engine.login.cancel", { loginId: okStart.id })
          .catch(() => {});
      }

      const badStart = applied(
        await runner.call("engine.login.start", {
          engine: "claude",
          restart: true,
          requestId: "login-submit-bad-start",
        })
      );
      try {
        const verifying = applied(
          await runner.call("engine.login.submit", {
            loginId: badStart.id,
            code: "fixture-bad",
            requestId: "login-submit-bad",
          })
        );
        expect(
          verifying.id === badStart.id && verifying.status === "verifying",
          `Expected verifying status after bad submit, got: ${JSON.stringify(verifying)}`
        );
        const settled = await waitForState(
          runner,
          signal,
          (callSignal) =>
            runner.call(
              "engine.login.status",
              { loginId: badStart.id },
              { signal: callSignal }
            ),
          (current) => current.status === "verifying",
          "engine.login.submit failure"
        );
        expect(
          settled.status === "failed" &&
            settled.error?.includes("Invalid fixture code") &&
            settled.url === undefined &&
            typeof settled.finishedAt === "string",
          `Expected failed login after fixture-bad, got: ${JSON.stringify(settled)}`
        );
      } finally {
        await runner
          .call("engine.login.cancel", { loginId: badStart.id })
          .catch(() => {});
      }
    },
  },
];

const engineUpdates: Scenario[] = [
  {
    op: "engine.status",
    id: "engine.status/fixture",
    async run({ runner }) {
      const status = await runner.call("engine.status", {});
      expect(
        status.engines.some((row) => row.id === "claude"),
        "Missing fake engine status"
      );
    },
  },
  ...(["engine.install", "engine.update"] as const).map((op) => ({
    op,
    id: `${op}/unsupported-engine`,
    async run({ runner }: LaneFixture) {
      try {
        applied(
          await runner.call(op, {
            engine: "conformance-unsupported",
            requestId: `${op}-unsupported`,
          })
        );
        throw new Error("Unknown engine update was accepted");
      } catch (error) {
        expect(
          error instanceof RunnerCallError && error.code === "unsupported",
          "Unknown engine must be refused before starting a command"
        );
      }
    },
  })),
  {
    op: "engine.operation",
    id: "engine.operation/not-found",
    async run({ runner }) {
      try {
        await runner.call("engine.operation", {
          operationId: "conformance-missing",
        });
        throw new Error("Unknown operation accepted");
      } catch (error) {
        expect(
          error instanceof RunnerCallError && error.code === "not_found",
          "Unknown operation must be not_found"
        );
      }
    },
  },
  {
    op: "engine.models",
    id: "engine.models/fixture-catalog-and-unsupported",
    async run({ runner }) {
      await rejectsWith(
        runner.call("engine.models", { engine: "conformance-unsupported" }),
        "unsupported"
      );
      const catalog = await runner.call("engine.models", { engine: "claude" });
      expect(
        catalog.defaultModel === null && Array.isArray(catalog.models),
        `Unexpected fixture engine.models catalog: ${JSON.stringify(catalog)}`
      );
    },
  },
  {
    op: "engine.usage",
    id: "engine.usage/cached-fixture-report",
    async run({ runner }) {
      const usage = await runner.call("engine.usage", { force: false });
      const claude = usage.providers.find((p) => p.engine === "claude");
      const codex = usage.providers.find((p) => p.engine === "codex");
      const antigravity = usage.providers.find(
        (p) => p.engine === "antigravity"
      );
      expect(
        typeof usage.checkedAt === "string" &&
          claude !== undefined &&
          claude.windows.some(
            (w) =>
              w.id === "session" &&
              w.usedPercent === 42 &&
              w.resetsAt === "2099-01-01T00:00:00.000Z"
          ),
        `Unexpected Claude fixture usage: ${JSON.stringify(usage)}`
      );
      expect(
        codex !== undefined &&
          codex.windows.length === 0 &&
          typeof codex.unavailableReason === "string" &&
          antigravity !== undefined &&
          antigravity.windows.length === 0 &&
          typeof antigravity.unavailableReason === "string",
        `Unexpected offline codex/antigravity usage: ${JSON.stringify(usage)}`
      );
    },
  },
  {
    op: "engine.quota.reset",
    id: "engine.quota.reset/signed-out-error",
    async run({ runner }) {
      const request = {
        engine: "codex",
        account: "conformance-none",
        requestId: "quota-reset-signed-out",
      };
      const first = applied(await runner.call("engine.quota.reset", request));
      expect(
        first.code === "" &&
          first.windowsReset === 0 &&
          first.error?.reason === "not_signed_in" &&
          typeof first.error.message === "string" &&
          first.error.message.length > 0,
        `Unexpected signed-out quota reset result: ${JSON.stringify(first)}`
      );
      const retry = applied(await runner.call("engine.quota.reset", request));
      expect(
        JSON.stringify(retry) === JSON.stringify(first),
        "Retried quota reset did not replay its retained result."
      );
    },
  },
  {
    op: "engine.plugin.status",
    id: "engine.plugin.status/lifecycle-and-unsupported",
    async run({ runner }) {
      await rejectsWith(
        runner.call("engine.plugin.status", {
          engine: "claude",
          plugin: "conformance-unknown",
        }),
        "unsupported"
      );
      await rejectsWith(
        runner.call("engine.plugin.status", {
          engine: "opencode",
          plugin: "dispatch@dispatch",
        }),
        "unsupported"
      );
      const status = await runner.call("engine.plugin.status", {
        engine: "claude",
        plugin: "dispatch@dispatch",
        refresh: true,
      });
      expect(
        status.installed === false &&
          status.enabled === false &&
          status.currentVersion === null &&
          status.latestVersion === null &&
          status.updateAvailable === false &&
          status.detectionError === undefined &&
          JSON.stringify(status.actions) === JSON.stringify(["install"]),
        `Unexpected initial plugin status: ${JSON.stringify(status)}`
      );
    },
  },
  {
    op: "engine.plugin.apply",
    id: "engine.plugin.apply/install-and-update",
    async run({ runner }) {
      await rejectsWith(
        runner
          .call("engine.plugin.apply", {
            engine: "claude",
            plugin: "conformance-unknown",
            action: "install",
            requestId: "plugin-apply-unsupported",
          })
          .then(applied),
        "unsupported"
      );
      const installed = applied(
        await runner.call("engine.plugin.apply", {
          engine: "claude",
          plugin: "dispatch@dispatch",
          action: "install",
          requestId: "plugin-apply-install",
        })
      );
      expect(
        installed.installed === true &&
          installed.enabled === true &&
          installed.currentVersion === "1.0.0" &&
          installed.latestVersion === "1.0.0" &&
          installed.updateAvailable === false &&
          installed.error === null &&
          installed.probeFailed === false &&
          JSON.stringify(installed.actions) === JSON.stringify(["update"]) &&
          JSON.stringify(installed.ranCommands) ===
            JSON.stringify([
              "plugin marketplace add selfcontained/dispatch",
              "plugin marketplace update dispatch",
              "plugin install dispatch@dispatch",
            ]),
        `Unexpected plugin install result: ${JSON.stringify(installed)}`
      );
      const refreshed = await runner.call("engine.plugin.status", {
        engine: "claude",
        plugin: "dispatch@dispatch",
        refresh: true,
      });
      expect(
        refreshed.installed === true &&
          refreshed.currentVersion === "1.0.0" &&
          refreshed.latestVersion === "1.1.0" &&
          refreshed.updateAvailable === true &&
          JSON.stringify(refreshed.actions) === JSON.stringify(["update"]),
        `Expected plugin updateAvailable after refresh, got: ${JSON.stringify(refreshed)}`
      );
      const updated = applied(
        await runner.call("engine.plugin.apply", {
          engine: "claude",
          plugin: "dispatch@dispatch",
          action: "update",
          requestId: "plugin-apply-update",
        })
      );
      expect(
        updated.installed === true &&
          updated.enabled === true &&
          updated.currentVersion === "1.1.0" &&
          updated.latestVersion === "1.1.0" &&
          updated.updateAvailable === false &&
          updated.error === null &&
          updated.probeFailed === false &&
          JSON.stringify(updated.actions) === JSON.stringify(["update"]) &&
          JSON.stringify(updated.ranCommands) ===
            JSON.stringify([
              "plugin marketplace update dispatch",
              "plugin update dispatch@dispatch -y",
            ]),
        `Unexpected plugin update result: ${JSON.stringify(updated)}`
      );
    },
  },
];

export const remoteScenarios: readonly Scenario[] = [
  ...targetMatrix,
  ...runnerUpdates,
  ...engineSignIn,
  ...engineUpdates,
  ...fakeGitHub,
  workspaceRelease,
  workspaceObserveOwnership,
  ...checkoutReads,
  ...offlineScenarios,
  ...runnerGitQueries,
  ...workspacePreparation,
  interactiveTerminal,
  putFile,
  ...scenarios.filter(
    ({ op }) =>
      !runnerUpdates.some((scenario) => scenario.op === op) &&
      !engineSignIn.some((scenario) => scenario.op === op) &&
      !engineUpdates.some((scenario) => scenario.op === op) &&
      !fakeGitHub.some(
        (scenario) => scenario.op === op && op !== "github.account"
      ) &&
      op !== interactiveTerminal.op &&
      op !== putFile.op &&
      op !== workspaceRelease.op &&
      op !== workspaceObserveOwnership.op &&
      !runnerGitQueries.some((scenario) => scenario.op === op) &&
      !checkoutReads.some((scenario) => scenario.op === op) &&
      !workspacePreparation.some((scenario) => scenario.op === op) &&
      !offlineScenarios.some((scenario) => scenario.op === op)
  ),
];

/** Every executable remote scenario also runs against the real local child. */
export const localScenarios: readonly Scenario[] = [
  {
    id: "runner.health/success",
    op: "runner.health",
    async run({ runner }) {
      await runner.call("runner.health", {});
    },
  },
  ...remoteScenarios.filter(({ op }) => op !== "runner.health"),
];
