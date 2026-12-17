import type { DiffStats } from "@dispatch/shared";

export type DiffStatsComputation =
  | { kind: "success"; stats: DiffStats; revision?: string }
  | { kind: "no-data"; stats: null }
  | { kind: "partial"; stats: DiffStats; error: unknown; revision?: string }
  | { kind: "failure"; stats: null; error: unknown };
