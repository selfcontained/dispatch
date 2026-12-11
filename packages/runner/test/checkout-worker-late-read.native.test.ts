import * as childProcess from "node:child_process";
import { text } from "node:stream/consumers";
import { afterEach, expect, it, vi } from "vitest";
import {
  streamCheckoutRead,
  streamCommandOutput,
} from "../src/workload/agents/remote/runner.js";

vi.mock("node:child_process", { spy: true });
const actual =
  await vi.importActual<typeof import("node:child_process")>(
    "node:child_process"
  );
afterEach(() => vi.restoreAllMocks());
const reply = JSON.stringify({ data: { data: "reply" } });
const runner = new URL(
  "../src/workload/agents/remote/runner.ts",
  import.meta.url
).href;
const readWorker = `process.stdout.write(${JSON.stringify(reply)});`;
const commandWorker = `process.stdout.write("command output"); const t=Buffer.alloc(8192);t.write(JSON.stringify({exitCode:0}));process.stderr.write(t);`;

// Subscribe at spawn time: transfer begins only after the actual child closes.
function observeExit() {
  const closed = Promise.withResolvers<void>();
  const original = actual.spawn;
  vi.spyOn(childProcess, "spawn").mockImplementation(((
    ...args: Parameters<typeof childProcess.spawn>
  ) => {
    const child = Reflect.apply(original, childProcess, args);
    child.once("close", () => closed.resolve());
    return child;
  }) as typeof childProcess.spawn);
  return closed.promise;
}
async function runBun(entry: string) {
  const child = childProcess.spawn(process.env.BUN_BINARY ?? "bun", [
    "-e",
    entry,
  ]);
  const [stdout, stderr, status] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    new Promise((resolve) => child.once("close", resolve)),
  ]);
  return { stdout, stderr, status };
}
const bunExitObserver = `const original=Bun.spawn; let exited; Bun.spawn=(...args)=>{const child=original(...args);exited=child.exited;return child;};`;

it("keeps a fast worker's reply when the read starts after it exits (Node)", async () => {
  const closed = observeExit();
  const output = streamCheckoutRead(
    [process.execPath, "-e", readWorker],
    process.env,
    "",
    new AbortController().signal
  );
  await closed;
  expect(await text(output)).toBe(reply);
});
it("keeps a fast worker's reply when the read starts after it exits (Bun)", async () => {
  const result =
    await runBun(`import {streamCheckoutRead} from ${JSON.stringify(runner)};${bunExitObserver}
const output=streamCheckoutRead([process.execPath,"-e",${JSON.stringify(readWorker)}],process.env,"",new AbortController().signal);
await exited;for await(const bytes of output)process.stdout.write(bytes);`);
  expect(result).toEqual({ status: 0, stdout: reply, stderr: "" });
});
it("delivers a fast command's output when both transfers start after it exits (Node)", async () => {
  const closed = observeExit();
  const sent: Record<string, string> = {};
  const result = await streamCommandOutput(
    [process.execPath, "-e", commandWorker],
    process.env,
    "",
    null,
    async (name, source) => {
      await closed;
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
  const result =
    await runBun(`import {streamCommandOutput} from ${JSON.stringify(runner)};${bunExitObserver}
const sent={};const result=await streamCommandOutput([process.execPath,"-e",${JSON.stringify(commandWorker)}],process.env,"",null,async(name,source)=>{await exited;let value="";for await(const bytes of source)value+=bytes;sent[name]=value;},new AbortController().signal);process.stdout.write(JSON.stringify({result,sent}));`);
  expect({ status: result.status, stderr: result.stderr }).toEqual({
    status: 0,
    stderr: "",
  });
  expect(JSON.parse(result.stdout)).toEqual({
    result: { exitCode: 0, truncated: false },
    sent: { stdout: "command output", stderr: "" },
  });
});
