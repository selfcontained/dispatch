import { fifoWriter, writeFifo } from "./helpers/fifo-slice-g.js";
/*
 * A read sent to the local child is waited for, as main's read is, until it
 * answers, its connection is lost, or the caller cancels: never read twice.
 * A lost or absent child surfaces its transport error. A live child that is
 * merely slow or stopped keeps its read; nothing kills it.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pathFromWire,
  RunnerCallError,
  type Req,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runnerDirectory } from "./helpers/operation-directory-slice-g.js";
import { controllerPlacement } from "./helpers/operation-directory-slice-g.js";
import {
  startTestLocalRunner,
  type TestLocalRunner,
} from "./helpers/native-local-runner-child.js";

let root: string;
let child: TestLocalRunner;
let stopped: number | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "read-wait-")));
  await mkdir(join(root, "state"));
  await writeFile(join(root, "a.md"), "content");
  // A long restart backoff: any wait for a restarted child shows as time.
  child = startTestLocalRunner(join(root, "state"), { backoffMs: 60_000 });
  await child.ready();
  await child.session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5000) }
  );
}, 60_000);

afterEach(async () => {
  if (stopped) process.kill(stopped, "SIGCONT");
  stopped = undefined;
  vi.restoreAllMocks();
  await child.stop();
  await rm(root, { recursive: true, force: true });
});

const adapter = () =>
  runnerDirectory({ child: () => child.session }).for(controllerPlacement());

/** A folder's native read (persona folders): it opens what it finds. */
const nativeRead = (path: string, signal?: AbortSignal) =>
  adapter().call(
    "checkout.read",
    {
      target: { path: pathFromWire(root) },
      path,
      mode: "native",
      encoding: "utf8",
      maxBytes: null,
    } as Req<"checkout.read">,
    signal && { signal }
  ) as Promise<{ data: string }>;

it("waits on a live child's slow read: one reader, all the bytes", async () => {
  const fifo = join(root, "slow.fifo");
  execFileSync("mkfifo", [fifo]);

  const read = nativeRead("slow.fifo");
  const payload = "x".repeat(1024 * 1024);
  await writeFifo(fifo, payload);
  expect((await read).data).toBe(payload);
}, 30_000);
