import type { GitContext } from "@dispatch/runner-protocol/git-context";
import { expect, expectTypeOf, it } from "vitest";
import type { AgentGitContext as SharedContext } from "@dispatch/shared";
import type { AgentGitContext as AppContext } from "../src/agents/types.js";

it("keeps the app and shared context types identical", () => {
  expectTypeOf<AppContext>().toEqualTypeOf<SharedContext>();
  expectTypeOf<AppContext>().toEqualTypeOf<GitContext>();
  expectTypeOf<SharedContext>().toEqualTypeOf<{
    repoRoot: string;
    branch: string;
    worktreePath: string;
    worktreeName: string;
    isWorktree: boolean;
    repoIconPath?: string | null;
  }>();
});
