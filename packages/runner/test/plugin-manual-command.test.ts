import { expect, it } from "vitest";
import { DISPATCH_PLUGIN } from "@dispatch/runner-protocol/distribution";
import { pluginManualCommand } from "../src/workload/shared/plugin-status.js";

it("reports install and update commands in marketplace refresh order", () => {
  expect(pluginManualCommand(DISPATCH_PLUGIN, "claude", false)).toBe(
    [
      "claude plugin marketplace add selfcontained/dispatch",
      "claude plugin marketplace update dispatch",
      "claude plugin install dispatch@dispatch",
    ].join("\n")
  );
  expect(pluginManualCommand(DISPATCH_PLUGIN, "codex", true)).toBe(
    [
      "codex plugin marketplace upgrade dispatch",
      "codex plugin add dispatch@dispatch",
    ].join("\n")
  );
});

it("uses the embedding's plugin source and quotes shell-sensitive values", () => {
  const plugin = {
    ...DISPATCH_PLUGIN,
    source: {
      ...DISPATCH_PLUGIN.source,
      repo: "https://example.test/a'b.git",
      directory: "plugins/with $space",
    },
  };
  expect(pluginManualCommand(plugin, "antigravity", false)).toContain(
    "'https://example.test/a'\"'\"'b.git'"
  );
  expect(pluginManualCommand(plugin, "antigravity", false)).toContain(
    "\"$dir\"/'plugins/with $space'"
  );
});
