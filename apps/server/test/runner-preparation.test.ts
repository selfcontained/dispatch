import { afterEach, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { readFile, mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerRunnerArtifacts } from "../src/routes/runner-artifacts.js";
import { createRunnerArtifactSource } from "../src/server/runner-artifacts.js";
import { RUNNER_DOWNLOAD_RETRY_SH } from "../src/server/runner-download-retry.js";

afterEach(() => vi.restoreAllMocks());

it.each(["archive", "manifest", "compressed"] as const)(
  "bounds %s preparation before streaming, logs once, and serves the warmed cache",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "runner-preparation-"));
    const app = Fastify();
    const warnings = vi.spyOn(app.log, "warn");
    const build = {
      revision: "a".repeat(40),
      version: "1.0.0",
      compiled: true,
    };
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const file = join(dir, "bootstrap");
    await writeFile(file, "#!/bin/sh\n", { mode: 0o600 });
    const result = {
      source: "release" as const,
      files: [
        {
          name: "install-dispatch-runner.sh" as const,
          path: file,
          stat: await stat(file),
          sha256: "a".repeat(64),
        },
      ],
    };
    let warmed = false;
    const get = vi.fn(async () => {
      if (!warmed) {
        await ready;
        warmed = true;
      }
      return result;
    });
    const payload = result.files[0]!;
    const update = {
      manifest: {
        version: build.version,
        os: "linux" as const,
        arch: "x64" as const,
        sha256: payload.sha256,
      },
      envelope: { path: file, stat: payload.stat, bytes: Buffer.from("{}") },
      archive: {
        ...payload,
        name: "dispatch-runner-linux-x64.tar.gz" as const,
      },
      executable: { ...payload, name: "dispatch-runner" as const },
    };
    const source = {
      ...createRunnerArtifactSource(build),
      enabled: true,
      get,
      getUpdate: async () => {
        if (kind === "manifest") await get();
        return update;
      },
      getCompressedUpdate: async () => {
        await get();
        return { ...payload, name: "dispatch-runner.gz" as const };
      },
    };
    const timers = new Set<() => void>();
    let started = () => {};
    const clock = {
      after(ms: number, callback: () => void) {
        expect(ms).toBe(20_000);
        timers.add(callback);
        started();
        return () => timers.delete(callback);
      },
    };
    registerRunnerArtifacts(app, build, undefined, source, clock);
    const url =
      kind === "archive"
        ? `/api/v1/runner-artifacts/${build.revision}/install-dispatch-runner-linux-x64.sh`
        : `/api/v1/runner-artifacts/${build.revision}/update/${build.version}/linux/x64/${payload.sha256}/${kind === "manifest" ? "manifest.json" : "dispatch-runner.gz"}`;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const budgetStarted = new Promise<void>((resolve) => {
          started = resolve;
        });
        const response = app.inject(url);
        await budgetStarted;
        expect(timers.size).toBe(1);
        for (const expire of timers) expire();
        const expired = await response;
        expect(expired.statusCode).toBe(503);
        expect(expired.headers["retry-after"]).toBe("10");
        expect(expired.json()).toMatchObject({
          code: "runner_preparing",
          error: expect.stringContaining("still preparing"),
        });
      }
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(1);
      finish();
      await ready;
      const response = await app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(kind === "manifest" ? "{}" : "#!/bin/sh\n");
      expect(warmed).toBe(true);
      expect(timers.size).toBe(0);
    } finally {
      finish();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it("embeds the same bounded retry policy in the standalone installer", async () => {
  const installer = await readFile(
    new URL("../../../bin/install-dispatch-runner.sh", import.meta.url),
    "utf8"
  );
  expect(installer).toContain(RUNNER_DOWNLOAD_RETRY_SH);
});
