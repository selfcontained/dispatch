import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  SESSION_EVENTS_VERSION,
  toolKind,
  toolStatus,
  turnErrorKind,
  stopReason,
  sessionSetting,
} from "../src/contract/session-events.js";

// Closed enum sets define semantics. A change requires a new event version;
// retain prior hashes as historical version baselines.
const baselines: Record<number, string> = {
  1: "d5b8b6a29c8db04d9fdc5bc8a8a4db2536b0b285aa8a4569bb172f16cd7a4107",
};
it("closed session-event unions match their version", () => {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        toolKind.shape,
        toolStatus.shape,
        turnErrorKind.shape,
        stopReason.shape,
        sessionSetting.shape,
      ])
    )
    .digest("hex");
  expect(hash).toBe(baselines[SESSION_EVENTS_VERSION]);
});
