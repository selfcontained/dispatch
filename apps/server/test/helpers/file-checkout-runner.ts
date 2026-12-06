/** Typed runner replies backed only by the test's explicit filesystem fixture. */
import { readdir, readFile, access } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import { fakeRunner } from "./fake-runner.js";

export function fileCheckoutRunners(directory: string) {
  const root = path.resolve(directory);
  const fake = fakeRunner({ now: () => 0 });
  const file = (target: object, relative: string) => {
    if (!("path" in target) || target.path !== root)
      throw new Error("Unexpected fixture checkout target");
    const selected = path.resolve(root, relative);
    if (selected !== root && !selected.startsWith(root + path.sep))
      throw new Error("Unexpected fixture path outside checkout");
    return selected;
  };
  const failure = (error: unknown): never => {
    const value = error as NodeJS.ErrnoException;
    throw new RunnerCallError({
      code: "failed",
      message: value.message,
      details: {
        ...(typeof value.code === "string" && { code: value.code }),
        ...(typeof value.path === "string" && { path: value.path }),
        ...(typeof value.syscall === "string" && { syscall: value.syscall }),
      },
    });
  };
  fake.on("checkout.list", async (request) => {
    if (request.mode !== "native")
      throw new Error("Script non-native checkout listings explicitly");
    try {
      return {
        entries: [],
        names: await readdir(file(request.target, request.path)),
        truncated: false,
      };
    } catch (error) {
      return failure(error);
    }
  });
  fake.on("checkout.read", async (request) => {
    if (request.mode !== "native" || request.bindRoot)
      throw new Error("Script non-native or bound reads explicitly");
    try {
      let bytes = await readFile(file(request.target, request.path));
      if (request.encoding === "utf8")
        bytes = Buffer.from(bytes.toString("utf8"));
      if (request.maxBytes !== null && bytes.length > request.maxBytes)
        throw new RunnerCallError({
          code: "too_large",
          message: "Fixture read exceeds requested byte limit",
        });
      return {
        data: bytes.toString(request.encoding),
        digest: createHash("sha256").update(bytes).digest("hex"),
      };
    } catch (error) {
      if (error instanceof RunnerCallError) throw error;
      return failure(error);
    }
  });
  fake.on("checkout.access", async (request) => {
    try {
      await access(file(request.target, request.path));
      return true;
    } catch {
      return false;
    }
  });
  return { child: () => fake.runner, fixture: fake };
}
