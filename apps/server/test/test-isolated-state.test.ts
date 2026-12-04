import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  assertNoInstallPaths,
  isInstallPath,
} from "../../../scripts/test-support/isolated-state.js";
import { stateDir, statePath } from "../src/state-dir.js";

it("runs with a per-run state dir, so default files and recovery paths are temporary", () => {
  expect(
    stateDir().startsWith(os.tmpdir()) || stateDir().startsWith("/tmp")
  ).toBe(true);
  for (const location of [
    stateDir(),
    statePath("files"),
    `${stateDir()}.recovery`,
    `${stateDir()}-recovery`,
  ])
    expect(isInstallPath(location)).toBe(false);
  expect(process.env.DISPATCH_FILES_DIR).toBeUndefined();
});

it("names every real installation location and refuses it loudly", () => {
  const home = "/Users/someone";
  for (const location of [
    "~/.dispatch",
    "~/.dispatch/files/agt_1",
    "~/.dispatch.recovery/pre-v2",
    "~/.dispatch-mac/postgres",
    "~/.dispatch-mac-recovery",
    "~/.dispatch-staging",
  ])
    expect(isInstallPath(location.replace("~", home), home)).toBe(true);
  expect(isInstallPath(path.join(home, "dev/dispatch"), home)).toBe(false);
  expect(() =>
    assertNoInstallPaths({
      DISPATCH_FILES_ROOT: path.join(os.homedir(), ".dispatch", "files"),
    })
  ).toThrow(/real Dispatch installation: DISPATCH_FILES_ROOT=/);
  expect(() =>
    assertNoInstallPaths(
      {},
      { stateDir: path.join(os.homedir(), ".dispatch-mac") }
    )
  ).toThrow(/stateDir=/);
});
