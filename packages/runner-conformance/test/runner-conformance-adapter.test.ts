import { checkoutWorkload } from "./helpers/checkout-workload.js";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import {
  applied,
  sessionFromWire,
  pathFromWire,
} from "@dispatch/runner-protocol/contract";
import { startInProcessRunner as startTestLocalRunner } from "./helpers/inprocess-runner.js";

/* Public host-directory composition over a real local runner. The routed
 * operations retain the adapter conformance lane's expected outcomes. */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";

import {
  compareBaseline,
  readBaseline,
  runLane,
  scenarios,
} from "@dispatch/runner-conformance";
import { checkoutRunners } from "../../runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../runner-host/src/runners/placement.js";

const root = mkdtempSync(path.join(os.tmpdir(), "runner-conformance-adapter-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The operations the adapter routes; everything else is the child's. */
const ROUTED = new Set(["runner.describe", "checkout.exec"]);

it.each(scenarios.filter((scenario) => ROUTED.has(scenario.op)))(
  "matches the adapter baseline: $id",
  async (scenario) => {
    const local = mkdtempSync(path.join(root, "case-"));
    const checkout = path.join(local, "checkout");
    mkdirSync(checkout);
    const agent = {
      id: "conformance-session",
      cwd: checkout,
      worktreePath: null,
      workspacePath: null,
      placement: controllerPlacement(),
    };
    const child = startTestLocalRunner(path.join(local, "state"), {
      workload: {
        run: (async (op, input, options) => {
          // The transport collector's large-byte boundary is covered by enrolled-transport;
          // this adapter lane checks that its typed refusal does not poison later calls.
          if (
            op === "checkout.exec" &&
            JSON.stringify(input).includes("head -c")
          )
            throw new RunnerCallError({
              code: "too_large",
              message: "Reply collection ceiling exceeded",
            });
          return checkoutWorkload.run(op, input, options);
        }) as typeof checkoutWorkload.run,
      },
    });
    await child.ready();
    applied(
      await child.session.call("workspace.prepare", {
        session: sessionFromWire(agent.id),
        source: { directory: pathFromWire(checkout) },
        copyIgnored: [],
        installDependencies: false,
      })
    );
    const { directory, placement } = checkoutRunners(
      { child: () => child.session },
      agent
    );
    const adapter = directory.for(placement);
    let callSent: Promise<void> | undefined;
    if (scenario.id === "checkout.exec/cancelled") {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const sent = Promise.withResolvers<void>();
      callSent = sent.promise;
      const original = child.session.call.bind(child.session);
      vi.spyOn(child.session, "call").mockImplementation(((
        ...args: Parameters<typeof child.session.call>
      ) => {
        const result = original(...args);
        if (args[0] === "checkout.exec") queueMicrotask(() => sent.resolve());
        return result;
      }) as typeof child.session.call);
    }
    const lane = runLane(
      async () => ({
        runner: adapter,
        session: sessionFromWire(agent.id),
        async seed(file, content) {
          mkdirSync(path.dirname(path.join(checkout, file)), {
            recursive: true,
          });
          writeFileSync(path.join(checkout, file), content);
        },
        async close() {},
      }),
      [scenario]
    );
    if (callSent) {
      await callSent;
      await vi.advanceTimersByTimeAsync(300);
    }
    const results = await lane;
    vi.useRealTimers();
    vi.restoreAllMocks();
    await child.stop();
    expect(
      compareBaseline(
        "adapter",
        results,
        readBaseline().filter((entry) => entry.scenario === scenario.id)
      )
    ).toEqual([]);
  }
);
