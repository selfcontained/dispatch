import { once } from "node:events";
import net from "node:net";
import { runCommand } from "../../src/workload/shared/lib/run-command.js";

const [node, mode] = process.argv.slice(2);
// Native packaging still executes real children. Its deadline begins only
// after the child acknowledges readiness; the clock itself stays in memory.
let closed: Promise<unknown> = Promise.resolve();
let readyScript = "";
if (mode === "timeout" || mode === "kill") {
  let now = 0;
  const timers = new Map<object, { at: number; run: () => void }>();
  const advance = (milliseconds: number) => {
    const target = now + milliseconds;
    for (;;) {
      const next = [...timers]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at;
      timers.delete(next[0]);
      next[1].run();
    }
    now = target;
  };
  const server = net.createServer((peer) => {
    closed = once(peer, "close").finally(() => server.close());
    peer.once("data", () => {
      setImmediate(() => {
        advance(500);
        setImmediate(() => advance(5_000));
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const nativeTimeout = globalThis.setTimeout,
    nativeClear = globalThis.clearTimeout;
  globalThis.setTimeout = ((callback: () => void, ms = 0) => {
    if (ms !== 500 && ms !== 5_000) return nativeTimeout(callback, ms);
    const handle = {
      ref() {
        return handle;
      },
      unref() {
        return handle;
      },
    };
    timers.set(handle, { at: now + ms, run: callback });
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: object) => {
    if (!timers.delete(handle))
      nativeClear(handle as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;
  const address = server.address() as net.AddressInfo;
  readyScript = `const ready=require('node:net').connect({host:'127.0.0.1',port:${address.port}},()=>process.stderr.write(${JSON.stringify(mode === "kill" ? "" : "install pending")}+${mode === "kill" ? "String(process.pid)" : "''"},()=>ready.write('ready')));`;
}
const script =
  mode === "output"
    ? `const { once } = require('node:events');
       (async () => {
         for (let i = 0; i < 2048; i++) {
           for (const stream of [process.stdout, process.stderr]) {
             if (!stream.write('x'.repeat(8192))) await once(stream, 'drain');
           }
         }
       })();`
    : mode === "exit"
      ? `process.stderr.write('x'.repeat(16384), () => process.exit(42));`
      : mode === "kill"
        ? `process.on('SIGTERM', () => {});${readyScript}`
        : readyScript;
try {
  const result = await runCommand(
    mode === "missing" ? "/dispatch/nonexistent-command" : node!,
    ["-e", script],
    { timeoutMs: mode === "timeout" || mode === "kill" ? 500 : 10_000 }
  );
  console.log(
    JSON.stringify({
      exitCode: result.exitCode,
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    })
  );
} catch (error) {
  await closed;
  console.log(
    JSON.stringify(
      error instanceof Error
        ? { ...error, message: error.message, name: error.name }
        : { message: String(error) }
    )
  );
}
