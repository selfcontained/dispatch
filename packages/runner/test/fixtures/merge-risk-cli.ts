import type { CommandRunner } from "@dispatch/runner-utils/shared/lib/run-command";
export const URL_ = "https://github.com/acme/widgets/pull/9";
export const HEAD = "1".repeat(40);
export const BASE = "2".repeat(40);

const big = Array.from(
  { length: 300 },
  (_, i) => `+const line${i} = ${i}; // padding so the hunk is clipped`
).join("\n");

const files = [
  { path: "src/auth/login.ts", additions: 40, deletions: 3 },
  { path: "db/migrations/0042_add_users.sql", additions: 12, deletions: 0 },
  { path: "src/auth/login.test.ts", additions: 25, deletions: 1 },
  { path: "pnpm-lock.yaml", additions: 900, deletions: 400 },
  { path: ".env.production", additions: 1, deletions: 0 },
  { path: "docs/auth.md", additions: 4, deletions: 0 },
  { path: "src/ui/Button.tsx", additions: 2, deletions: 2 },
];

export const PR_VIEW = {
  number: 9,
  title: "Harden login",
  body: "Checks the session token before redirecting.\n\nCloses #4.",
  state: "OPEN",
  isDraft: false,
  mergedAt: null,
  additions: 984,
  deletions: 406,
  baseRefName: "main",
  headRefName: "harden-login",
  headRefOid: HEAD,
  files,
  statusCheckRollup: [
    {
      __typename: "CheckRun",
      name: "test",
      status: "COMPLETED",
      conclusion: "SUCCESS",
    },
  ],
};

export const COMPARE = files.map((f, i) => ({
  ...f,
  ...(f.path === "pnpm-lock.yaml"
    ? {}
    : {
        patch:
          i === 0
            ? `@@ -1,3 +1,40 @@\n${big}\n@@ -90,2 +127,5 @@\n+tail();`
            : `@@ -0,0 +1,${f.additions} @@\n+change in ${f.path}`,
      }),
}));

export type GhCall = { args: string[]; options: unknown };

/** main's local `gh` commands, answered from the recording above. */
export function fixtureGh() {
  const calls: GhCall[] = [];
  const run: CommandRunner = async (bin, args, options) => {
    if (bin !== "gh") throw new Error(`unexpected ${bin}`);
    calls.push({ args: [...args], options });
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    if (args[0] === "pr" && args[1] === "view")
      return ok(JSON.stringify(PR_VIEW));
    if (args[0] === "api" && args[1] === "repos/acme/widgets/pulls/9")
      return ok(`${BASE}\n`);
    if (
      args[0] === "api" &&
      args[1] === `repos/acme/widgets/compare/${BASE}...${HEAD}`
    )
      return ok(JSON.stringify(COMPARE));
    return { exitCode: 1, stdout: "", stderr: "not recorded" };
  };
  return { run, calls };
}
