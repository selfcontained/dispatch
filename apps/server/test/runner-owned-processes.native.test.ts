import { once } from "node:events";
import { spawn } from "node:child_process";
import { expect, it } from "vitest";
import * as controllerOwned from "../src/shared/process/owned-processes.js";
import * as runnerOwned from "@dispatch/runner-utils/shared/process/owned-processes";
import { nativeKeepAlive } from "./helpers/process-tree-fixture.js";
import { nativeDeadline } from "./helpers/native-process-exits.js";
async function outcome<T>(action: () => Promise<T> | T) {
  try {
    return { value: await action() };
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    return { code: e.code, message: e.message };
  }
}
it("recognizes and cleans up only the fixture's uniquely marked process", async () => {
  async function exercise(impl: typeof controllerOwned) {
    const { env, marker } = impl.ownedEnvironment({ KEEP: "yes" });
    expect(marker).toMatch(/^RUNNER_OWNED_[a-f0-9]{32}=1$/);
    const [key] = marker.split("=");
    expect(env).toEqual({ KEEP: "yes", [key]: "1" });
    const invalid = await outcome(() => impl.killOwnedProcesses("invalid"));
    if (process.platform === "win32")
      return [invalid, impl.ownedProcessPids(marker)];
    const child = spawn(process.execPath, ["-e", nativeKeepAlive], {
      env,
      stdio: "ignore",
    });
    const exited = once(child, "exit");
    const deadline = nativeDeadline();
    try {
      await deadline.wait(once(child, "spawn"));
      const onlyChild = impl.ownedProcessPids(marker);
      expect(onlyChild).toEqual([child.pid]);
      impl.killOwnedProcesses(marker);
      return [
        invalid,
        await deadline.wait(exited),
        impl.ownedProcessPids(marker),
      ];
    } finally {
      child.kill("SIGKILL");
      try {
        await exited;
      } finally {
        deadline.close();
      }
    }
  }
  expect(await exercise(runnerOwned)).toEqual(await exercise(controllerOwned));
});
