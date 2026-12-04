import {
  json,
  literal,
  object,
  optional,
  string,
  type Infer,
} from "./schema.js";

/** Every failure is `{code, message, details?}`. The caller maps codes to its own statuses and wording. */
export const ERROR_CODES = [
  "invalid",
  "not_found",
  "forbidden",
  "conflict",
  "stale",
  "busy",
  "too_large",
  "unsupported",
  "unauthenticated",
  "unavailable",
  "unknown_outcome",
  "host_gone",
  "host_replaced",
  "fenced",
  "cancelled",
  "timeout",
  "failed",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Any operation may fail with these. Operation entries list only the others. */
export const COMMON_ERRORS = [
  "invalid",
  "unavailable",
  "unknown_outcome",
  "fenced",
  "cancelled",
  "timeout",
  "failed",
] as const satisfies readonly ErrorCode[];

export type CommonError = (typeof COMMON_ERRORS)[number];
export type DeclarableError = Exclude<ErrorCode, CommonError>;

/** When a caller may try again after each code. */
export const ERROR_RETRY = {
  invalid: "never",
  not_found: "never",
  forbidden: "never",
  conflict: "never",
  stale: "after-reread",
  busy: "later",
  too_large: "never",
  unsupported: "never",
  unauthenticated: "after-sign-in",
  unavailable: "yes",
  unknown_outcome: "by-operation-rule",
  host_gone: "after-relaunch",
  host_replaced: "after-relaunch",
  fenced: "when-released",
  cancelled: "by-operation-rule",
  timeout: "by-operation-rule",
  failed: "never",
} as const satisfies Record<ErrorCode, string>;

export const runnerError = object({
  code: literal(...ERROR_CODES),
  message: string,
  details: optional(json),
});

export type RunnerError = Infer<typeof runnerError>;

/** A rejected call carries the protocol error unchanged. */
export class RunnerCallError extends Error {
  readonly code: ErrorCode;
  readonly details: RunnerError["details"];
  constructor(error: RunnerError) {
    super(error.message);
    this.name = "RunnerCallError";
    this.code = error.code;
    this.details = error.details;
  }
}

/** Lost acknowledgements are values at mutation call sites, requiring an explicit branch. */
export type MutationOutcome<T> =
  | { outcome: "confirmed"; value: T }
  | { outcome: "unknown_outcome"; error: RunnerCallError };

export async function mutationOutcome<T>(
  call: Promise<T | MutationOutcome<T>>,
  reread?: (signal: AbortSignal) => Promise<T | MutationOutcome<T>>
): Promise<MutationOutcome<T>> {
  try {
    const result = await call;
    if (isMutationOutcome(result)) {
      if (result.outcome === "unknown_outcome") throw result.error;
      return result;
    }
    return { outcome: "confirmed", value: result };
  } catch (error) {
    if (error instanceof RunnerCallError && error.code === "unknown_outcome") {
      if (reread) {
        const signal = AbortSignal.timeout(5_000);
        while (!signal.aborted) {
          try {
            const result = await reread(signal);
            if (isMutationOutcome(result)) {
              if (result.outcome === "unknown_outcome") throw result.error;
              return result;
            }
            return { outcome: "confirmed", value: result };
          } catch (readError) {
            if (
              !(readError instanceof RunnerCallError) ||
              readError.code !== "unavailable"
            )
              break;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      }
      return { outcome: "unknown_outcome", error };
    }
    throw error;
  }
}

function isMutationOutcome<T>(
  value: T | MutationOutcome<T>
): value is MutationOutcome<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "outcome" in value &&
    (value.outcome === "confirmed" || value.outcome === "unknown_outcome")
  );
}

/** Explicitly surface an uncertain mutation as a retryable protocol error. */
export function applied<T>(result: MutationOutcome<T>): T {
  if (result.outcome === "unknown_outcome") throw result.error;
  return result.value;
}
