import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, expect, it } from "vitest";
import {
  streamCheckoutRead,
  streamCommandOutput,
} from "../src/workload/agents/remote/runner.js";

// A checkout read is pulled only once the peer grants stream credit, which a
// fast worker can outlive. Its reply must still arrive after it has exited.
const reply = JSON.stringify({ data: { data: "reply" } });
const runner = new URL(
  "../src/workload/agents/remote/runner.ts",
  import.meta.url
).href;
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function pidFile() {
  const dir = await mkdtemp(join(tmpdir(), "late-read-"));
  dirs.push(dir);
  return join(dir, "pid");
}

const worker = (file: string) =>
  `require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); process.stdout.write(${JSON.stringify(reply)});`;

// Resolves once the worker has been reaped and its pipes have closed.
const reaped = (file: string) => `(async () => {
  const { readFile } = await import("node:fs/promises");
  for (;;) {
    const pid = Number(await readFile(${JSON.stringify(file)}, "utf8").catch(() => ""));
    if (pid) try { process.kill(pid, 0); } catch { break; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
})()`;

async function waitReaped(file: string) {
  for (;;) {
    const pid = Number(await readFile(file, "utf8").catch(() => ""));
    if (pid)
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}

async function runBun(entry: string) {
  const child = spawn(process.env.BUN_BINARY ?? "bun", ["-e", entry]);
  const [stdout, stderr, status] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    new Promise<number | null>((resolve) => child.once("close", resolve)),
  ]);
  return { status, stdout, stderr };
}

it("keeps a fast worker's reply when the read starts after it exits (Node)", async () => {
  const file = await pidFile();
  const output = streamCheckoutRead(
    [process.execPath, "-e", worker(file)],
    process.env,
    "",
    new AbortController().signal
  );
  await waitReaped(file);
  await expect(text(output)).resolves.toBe(reply);
});

it("keeps a fast worker's reply when the read starts after it exits (Bun)", async () => {
  const file = await pidFile();
  const entry = `import { streamCheckoutRead } from ${JSON.stringify(runner)};
const output = streamCheckoutRead([process.execPath, "-e", ${JSON.stringify(worker(file))}], process.env, "", new AbortController().signal);
await ${reaped(file)};
for await (const bytes of output) process.stdout.write(bytes);`;
  const { status, stdout, stderr } = await runBun(entry);
  expect({ status, stdout, stderr }).toEqual({
    status: 0,
    stdout: reply,
    stderr: "",
  });
  expect(await readFile(file, "utf8")).toMatch(/^\d+$/);
}, 20_000);

// A short repo-tool command: output, then the worker's status trailer on stderr.
const command = (file: string) =>
  `require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); process.stdout.write("command output"); const t = Buffer.alloc(8192); t.write(JSON.stringify({ exitCode: 0 })); process.stderr.write(t);`;

it("delivers a fast command's output when both transfers start after it exits (Node)", async () => {
  const file = await pidFile();
  const sent: Record<string, string> = {};
  const result = await streamCommandOutput(
    [process.execPath, "-e", command(file)],
    process.env,
    "",
    null,
    async (name, source) => {
      await waitReaped(file);
      sent[name] = await text(source);
    },
    new AbortController().signal
  );
  expect({ result, sent }).toEqual({
    result: { exitCode: 0, truncated: false },
    sent: { stdout: "command output", stderr: "" },
  });
});

it("delivers a fast command's output when both transfers start after it exits (Bun)", async () => {
  const file = await pidFile();
  const entry = `import { streamCommandOutput } from ${JSON.stringify(runner)};
const sent = {};
const result = await streamCommandOutput([process.execPath, "-e", ${JSON.stringify(command(file))}], process.env, "", null, async (name, source) => {
  await ${reaped(file)};
  let text = ""; for await (const bytes of source) text += bytes; sent[name] = text;
}, new AbortController().signal);
process.stdout.write(JSON.stringify({ result, sent }));`;
  const { status, stdout, stderr } = await runBun(entry);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual({
    result: { exitCode: 0, truncated: false },
    sent: { stdout: "command output", stderr: "" },
  });
}, 20_000);
