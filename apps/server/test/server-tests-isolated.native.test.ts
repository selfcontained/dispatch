import { describe, it } from "vitest";
import { fixture, cleanups } from "./helpers/server-tests-isolated-fixture.js";
import { assertScriptTreeCleanup } from "./helpers/native-script-cleanup.js";
describe("server-tests-isolated.sh native process cleanup", () => {
  it.each(["SIGINT", "SIGTERM"] as const)(
    "forwards %s through to a worker the launcher forked but never itself signals, and still tears down",
    (signal) =>
      assertScriptTreeCleanup({
        signal,
        cleanups,
        fixture: (command) => fixture({ ...{}, bun: command }),
      })
  );
  it("escalates to SIGKILL for a worker that ignores the forwarded signal, without touching an unrelated process", () =>
    assertScriptTreeCleanup({
      signal: "SIGTERM",
      stubborn: true,
      cleanups,
      fixture: (command) => fixture({ ...{}, bun: command }),
    }));
});
