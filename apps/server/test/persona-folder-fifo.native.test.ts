import { nativeDeadline } from "./helpers/native-process-exits.js";
import { testCheckoutRunners } from "./helpers/public-checkout-runner.js";
import { writeFifo } from "./helpers/fifo.js";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { checkoutOperations } from "./helpers/public-checkout-operations.js";
import { loadPersonas as loadThroughRunner } from "../src/personas/loader.js";
import { loadCheckoutPersonas } from "../src/personas/loader.js";

// origin/main loader.ts: readdir, sorted matching names, seen before readFile.
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "persona-native-pin-"));
  roots.push(root);
  for (const dir of [".agents/personas", ".dispatch/personas"])
    await mkdir(path.join(root, dir), { recursive: true });
  return root;
}
async function mainLoad(root: string, onRead?: () => void) {
  const warnings: string[] = [];
  const personas = await loadCheckoutPersonas(
    (dir) => readdir(path.join(root, dir)),
    (file) => {
      onRead?.();
      return readFile(path.join(root, file), "utf8");
    },
    warnings
  );
  return {
    personas,
    warnings: warnings.map((s) => s.replaceAll(root, "<root>")),
  };
}

async function runnerLoad(root: string, onRead?: () => void) {
  const warnings: string[] = [];
  const personas = await loadCheckoutPersonas(
    async (dir) => {
      const reply = await checkoutOperations.run(
        "checkout.list",
        { directory: root, request: { path: dir, mode: "native" } },
        {}
      );
      return reply.names!;
    },
    async (file) => {
      onRead?.();
      const reply = await checkoutOperations.run(
        "checkout.read",
        {
          directory: root,
          request: {
            path: file,
            mode: "native",
            encoding: "utf8",
            maxBytes: null,
          },
        },
        {}
      );
      return reply?.data ?? null;
    },
    warnings
  );
  return {
    personas,
    warnings: warnings.map((s) => s.replaceAll(root, "<root>")),
  };
}
async function controllerLoad(root: string, onRead?: () => void) {
  const warnings: string[] = [];
  const runner = testCheckoutRunners();
  const peer = runner.child();
  const call: typeof peer.call = async (op, input, options) => {
    if (op === "checkout.read") onRead?.();
    return peer.call(op, input, options);
  };
  const personas = await loadThroughRunner(root, warnings, {
    child: () => ({ ...peer, call }),
  });
  return {
    personas,
    warnings: warnings.map((s) => s.replaceAll(root, "<root>")),
  };
}
it.each([mainLoad, runnerLoad, controllerLoad])(
  "lists FIFO names without opening them and blocks the read until a writer appears (%#)",
  async (load) => {
    const root = await fixture();
    const fifo = path.join(root, ".agents/personas/fifo.md");
    execFileSync("mkfifo", [fifo]);
    expect(await readdir(path.dirname(fifo))).toEqual(["fifo.md"]);
    let settled = false;
    const requested = Promise.withResolvers<void>();
    const deadline = nativeDeadline();
    try {
      const pending = load(root, () => requested.resolve()).finally(() => {
        settled = true;
      });
      try {
        await deadline.wait(requested.promise);
        expect(settled).toBe(false);
      } finally {
        await writeFifo(fifo, "fifo content");
      }
      expect(await deadline.wait(pending)).toEqual({
        personas: [
          {
            type: "review",
            slug: "fifo",
            name: "fifo",
            description: "",
            body: "fifo content",
          },
        ],
        warnings: [],
      });
    } finally {
      deadline.close();
    }
  }
);
