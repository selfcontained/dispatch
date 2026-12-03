import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import * as host from "./index.js";

it("exports a factory and contract errors, with no implementation entry paths", () => {
  expect(Object.keys(host).sort()).toEqual(
    [
      "RunnerAcknowledgementLost",
      "RunnerCapabilityUnavailable",
      "RunnerHostGone",
      "RunnerRequestError",
      "RunnerResumeRefused",
      "RunnerRevoked",
      "RunnerUnavailable",
      "RunnerUpdateFenced",
      "RunnerUpdateIneligible",
      "createRunnerDirectory",
    ].sort()
  );
  // A Dispatch worktree can be nested below another checkout's node_modules.
  // Exercise this installation's links without inheriting that unrelated graph.
  const isolated = mkdtempSync(path.join(tmpdir(), "runner-host-resolution-"));
  for (const app of ["server", "web"]) {
    mkdirSync(path.join(isolated, app));
    symlinkSync(
      new URL(`../../../apps/${app}/node_modules`, import.meta.url),
      path.join(isolated, app, "node_modules"),
      "dir"
    );
  }
  const server = createRequire(path.join(isolated, "server/package.json"));
  const web = createRequire(path.join(isolated, "web/package.json"));
  try {
    expect(server.resolve("@dispatch/runner-host")).toContain("runner-host");
    for (const specifier of [
      "@dispatch/runner",
      "@dispatch/runner/composition",
      "@dispatch/runner-client",
      "@dispatch/runner-client/session",
      "@dispatch/runner-host/runners/local",
      "@dispatch/runner-host/src/runners/local.ts",
    ]) {
      expect(() => server.resolve(specifier), specifier).toThrow();
    }
    for (const specifier of [
      "@dispatch/runner-host",
      "@dispatch/runner-client",
      "@dispatch/runner-protocol",
    ]) {
      expect(() => web.resolve(specifier), specifier).toThrow();
    }
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
});
