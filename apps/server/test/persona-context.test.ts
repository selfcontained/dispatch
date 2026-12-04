import { expect, it } from "vitest";
import {
  extractPersonaContext,
  PERSONA_CONTEXT_ARG,
} from "../src/agents/acp/persona-context.js";
it("extracts persisted context without changing legacy launches", () => {
  expect(
    extractPersonaContext(["--append-system-prompt", "legacy"])
  ).toBeNull();
  expect(extractPersonaContext([PERSONA_CONTEXT_ARG, "full context"])).toBe(
    "full context"
  );
});
