import type { RunnerUpdateTarget } from "@dispatch/runner-protocol";
export const identity: RunnerUpdateTarget & {
  handoff: { reads: number[]; writes: number };
} = {
  os: "linux",
  arch: "x64",
  version: "1.7.28",
  revision: "1".repeat(40),
  sha256: "c".repeat(64),
  handoff: { reads: [1, 2], writes: 2 },
};
export const attemptId = "6f1c1d1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f";
export const target: RunnerUpdateTarget = {
  version: "1.7.29",
  os: "linux",
  arch: "x64",
  sha256: "a".repeat(64),
  revision: "b".repeat(40),
};
