import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as shared from "@dispatch/shared";
import type { EngineScope, RunnerView } from "@dispatch/shared";

// @ts-expect-error The web's scope has no implementation discriminator.
type _ScopeKind = EngineScope["kind"];
// @ts-expect-error The web's runner has no implementation discriminator.
type _RunnerKind = RunnerView["kind"];

it("exposes opaque runner destinations without implementation constants", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8")
  );
  expect(manifest.dependencies).not.toHaveProperty("@dispatch/runner-protocol");
  expect(shared).not.toHaveProperty("LOCAL_RUNNER_ID");
  expect(shared).not.toHaveProperty("LOCAL_ENGINE_SCOPE");
  expect(shared.engineScopeKey({ runnerId: "arbitrary-id" })).toBe(
    "runner:arbitrary-id"
  );
  const root = new URL("../", import.meta.url).pathname;
  function inspect(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) inspect(file);
      else if (
        /\.[jt]sx?$/.test(file) &&
        !file.endsWith("runner-public-surface.test.ts")
      ) {
        const source = readFileSync(file, "utf8");
        expect(source, file).not.toMatch(/@dispatch\/runner-protocol/);
        // Nor through a server file: release tag shapes and ordering come
        // from @dispatch/shared, never from a server module that wraps the
        // runner protocol's comparator.
        expect(source, file).not.toMatch(/server\/src\/release-version/);
        expect(source, file).not.toMatch(
          /(?:runnerId|runner|scope)\s*:\s*["']local["']|(?:\.id|\.runnerId|\brunnerId)\s*[!=]==?\s*["']local["']|scope=local|LOCAL_ENGINE_SCOPE|LOCAL_RUNNER_ID/
        );
      }
    }
  }
  inspect(root);
});
