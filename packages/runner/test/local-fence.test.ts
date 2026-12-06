import { afterEach, describe, expect, it } from "vitest";
import { WriteFence } from "../src/local/fence.js";
const fences: WriteFence[] = [];
const make = (frozen = false) => {
  const fence = new WriteFence(frozen);
  fences.push(fence);
  return fence;
};
afterEach(() => {
  for (const fence of fences.splice(0)) fence.thaw();
});
it("refuses writes before a handler runs while preserving frozen reads, then admits writes after thaw", async () => {
  const fence = make();
  const before = fence.enter("session.launch")!;
  before();
  await fence.freeze();
  for (const op of [
    "session.launch",
    "checkout.exec",
    "engine.update.spawn",
    "engine.update.release",
    "engine.models",
  ])
    expect(fence.enter(op), op).toBeNull();
  for (const op of [
    "runner.health",
    "runner.describe",
    "engine.update.inspect",
    "engine.update.probe",
    "engine.operation",
  ]) {
    const release = fence.enter(op);
    expect(release, op).not.toBeNull();
    release!();
  }
  fence.thaw();
  const after = fence.enter("session.launch");
  expect(after).not.toBeNull();
  after!();
});
it("answers a freeze only after its previously admitted writes complete", async () => {
  const fence = make(),
    release = fence.enter("session.launch")!;
  let settled = false;
  const freezing = fence.freeze().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(fence.enter("session.launch")).toBeNull();
  release();
  await freezing;
  expect(settled).toBe(true);
});
it("does not wait for an already admitted command, and refuses new commands", async () => {
  const fence = make(),
    release = fence.enter("checkout.exec")!;
  await fence.freeze();
  expect(fence.enter("checkout.exec")).toBeNull();
  release();
});
it("starts frozen again when the in-process admission state is recreated", async () => {
  const first = make(true);
  expect(first.frozen).toBe(true);
  expect(first.enter("session.launch")).toBeNull();
  first.thaw();
  const second = make(true);
  expect(second.frozen).toBe(true);
  expect(second.enter("session.launch")).toBeNull();
  expect(second.enter("runner.health")).not.toBeNull();
});
it("admits an idle-only stop while frozen without counting it as a write", async () => {
  const fence = make(true);
  const release = fence.enter("session.stop", { idleOnly: true });
  expect(release).not.toBeNull();
  for (const input of [{ force: false }, { idleOnly: false }])
    expect(fence.enter("session.stop", input)).toBeNull();
  expect(fence.enter("session.launch", {})).toBeNull();
  expect(fence.enter("session.discard", {})).toBeNull();
  await fence.freeze();
  release!();
});
