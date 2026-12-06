import { describe, it } from "vitest";
import { fixture, cleanups } from "./helpers/e2e-isolated-cleanup-fixture.js";
import { assertScriptTreeCleanup } from "./helpers/native-script-cleanup.js";
describe("e2e-isolated.sh native process cleanup", () => {
  it.each(["SIGINT", "SIGTERM"] as const)(
    "forwards %s through to a worker the launcher forked but never itself signals, and still tears down",
    (signal) =>
      assertScriptTreeCleanup({
        signal,
        cleanups,
        fixture: (command) =>
          fixture({ ...{ up: "exit 0" }, playwrightTest: command }),
      })
  );
  it("escalates to SIGKILL for a worker that ignores the forwarded signal, without touching an unrelated process", () =>
    assertScriptTreeCleanup({
      signal: "SIGTERM",
      stubborn: true,
      cleanups,
      fixture: (command) =>
        fixture({ ...{ up: "exit 0" }, playwrightTest: command }),
    }));
});
