import { describe, expect, expectTypeOf, it } from "vitest";
import {
  applied,
  mapOperationOutcome,
  mutationOutcome,
  op,
  operationOutcome,
  operations,
  RunnerCallError,
  type CallResult,
  type Infer,
  type MutationOutcome,
  type OperationOutcome,
  type Req,
  type Res,
  type Runner,
} from "../src/contract/index.js";

const lost = () =>
  new RunnerCallError({
    code: "unknown_outcome",
    message: "The runner disconnected before acknowledging the mutation.",
  });

// Compile-only consumer. Neither concrete nor generic callers can expose raw mutation results.
async function consumer(runner: Runner, request: Req<"checkout.exec">) {
  const result = await runner.call("checkout.exec", request);
  // @ts-expect-error The outcome must be narrowed before the response is consumed.
  result.exitCode;
  // @ts-expect-error A mutation result cannot be assigned to its raw wire response.
  const raw: Res<"checkout.exec"> = result;
  void raw;
  if (result.outcome === "confirmed") {
    expectTypeOf(result.value).toEqualTypeOf<Res<"checkout.exec">>();
  } else {
    expectTypeOf(result.error).toEqualTypeOf<RunnerCallError>();
  }
  expectTypeOf(await runner.call("runner.health", {})).toEqualTypeOf<
    Res<"runner.health">
  >();
  const generic = <K extends "checkout.exec" | "runner.health">(
    operation: K,
    input: Req<K>
  ) => runner.call(operation, input);
  expectTypeOf(generic("checkout.exec", request)).toEqualTypeOf<
    Promise<CallResult<"checkout.exec">>
  >();
}
void consumer;

// A new entry gets its result shape from its retry rule, without a second registry.
const extended = {
  ...operations,
  "example.write": op({
    ...operations["checkout.exec"],
    retry: { kind: "none" },
  }),
};
type Added = (typeof extended)["example.write"];
expectTypeOf<OperationOutcome<Added, Infer<Added["response"]>>>().toEqualTypeOf<
  MutationOutcome<Res<"checkout.exec">>
>();
expectTypeOf<CallResult<"session.stop">>().toEqualTypeOf<Res<"session.stop">>();
expectTypeOf<CallResult<"engine.login.status">>().toEqualTypeOf<
  Res<"engine.login.status">
>();

describe("contract-derived mutation outcomes", () => {
  it("returns confirmed and unknown outcomes at the transport boundary", async () => {
    await expect(
      operationOutcome("checkout.exec", async () => 42)
    ).resolves.toEqual({ outcome: "confirmed", value: 42 });
    const error = lost();
    await expect(
      operationOutcome("checkout.exec", async () => {
        throw error;
      })
    ).resolves.toEqual({ outcome: "unknown_outcome", error });
  });

  it("keeps repeat-safe responses and definitive failures unchanged", async () => {
    await expect(
      operationOutcome("runner.health", async () => 42)
    ).resolves.toBe(42);
    const error = new RunnerCallError({
      code: "conflict",
      message: "Changed request.",
    });
    await expect(
      operationOutcome("checkout.exec", async () => {
        throw error;
      })
    ).rejects.toBe(error);
  });

  it("reconciles outcome values without nesting or treating an unknown retry as confirmed", async () => {
    const error = lost();
    const unknown = Promise.resolve({
      outcome: "unknown_outcome" as const,
      error,
    });
    await expect(
      mutationOutcome(unknown, async () => ({
        outcome: "confirmed",
        value: 42,
      }))
    ).resolves.toEqual({ outcome: "confirmed", value: 42 });
    await expect(
      mutationOutcome(unknown, async () => ({
        outcome: "unknown_outcome",
        error,
      }))
    ).resolves.toEqual({ outcome: "unknown_outcome", error });
    expect(() => applied({ outcome: "unknown_outcome", error })).toThrow(error);
  });

  it("preserves uncertainty when mapping transport representations", () => {
    const error = lost();
    let mapped = false;
    expect(
      mapOperationOutcome(
        "checkout.exec",
        { outcome: "unknown_outcome", error },
        () => {
          mapped = true;
          return 42;
        }
      )
    ).toEqual({ outcome: "unknown_outcome", error });
    expect(mapped).toBe(false);
  });
});
