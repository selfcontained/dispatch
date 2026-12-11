import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  SESSION_EVENTS_VERSION,
  toolKind,
  toolStatus,
  turnErrorKind,
  stopReason,
  settingRole,
} from "../src/contract/session-events.js";

// Closed enum sets define semantics. A change requires a new event version;
// retain prior hashes as historical version baselines.
const baselines: Record<number, string> = {
  1: "595d71a76bd1a424f41c9a7f7271c92999d53e582269624260915ea3e3dcd3bd",
};
it("closed session-event unions match their version", () => {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        toolKind.shape,
        toolStatus.shape,
        turnErrorKind.shape,
        stopReason.shape,
        settingRole.shape,
      ])
    )
    .digest("hex");
  expect(hash).toBe(baselines[SESSION_EVENTS_VERSION]);
});
