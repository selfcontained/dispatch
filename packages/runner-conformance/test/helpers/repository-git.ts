import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkloadCommand } from "../../../runner/src/workload/agents/remote/session-storage.js";

/** Git's external facts, not repository-selection policy; all decisions stay in RunnerRepositories. */
export class RepositoryGit {
  defaultBranch = "main";
  remote = new Map([
    ["main", "a".repeat(40)],
    ["topic", "b".repeat(40)],
  ]);
  refs = new Map<string, string>();
  worktrees = new Map<string, string>();
  configs = new Map<string, string>();
  upstreams = new Map<string, string>();
  pulls = new Map([
    [1, "b".repeat(40)],
    [2, "a".repeat(40)],
  ]);
  ancestors = new Set<string>();
  calls: string[][] = [];
  failReviewBase = false;
  failTracking = false;
  private fetched = "";
  run: WorkloadCommand = async (bin, raw) => {
    if (bin !== "git") throw new Error(`Unexpected executable ${bin}`);
    this.calls.push(raw);
    const args = [...raw];
    let cwd = "",
      bare = "";
    if (args[0]?.startsWith("--git-dir=")) bare = args.shift()!.slice(10);
    if (args[0] === "-C") {
      args.shift();
      cwd = args.shift()!;
    }
    const op = args.shift();
    if (op === "init") {
      const root = args.at(-1)!;
      await mkdir(root, { recursive: true });
      await writeFile(path.join(root, "HEAD"), "ref: refs/heads/main\n");
      return "";
    }
    if (op === "ls-remote")
      return `ref: refs/heads/${this.defaultBranch}\tHEAD\n`;
    if (op === "config") {
      const [key, value] = args.filter((x) => x !== "--replace-all");
      if (this.failReviewBase && key!.endsWith(".runnerReviewBase")) {
        this.failReviewBase = false;
        throw new Error("Interrupted review-base write");
      }
      this.configs.set(key!, value!);
      return "";
    }
    if (op === "fetch") {
      const pull = /refs\/pull\/(\d+)\/head/.exec(args.at(-1)!);
      if (pull) this.fetched = this.pulls.get(Number(pull[1])) ?? "";
      return "";
    }
    if (op === "for-each-ref") {
      const ref = args.at(-1)!;
      const hash = ref.startsWith("refs/heads/")
        ? this.refs.get(ref.slice(11))
        : this.remote.get(ref.slice("refs/remotes/origin/".length));
      return hash ? `${ref} ${hash}\n` : "";
    }
    if (op === "rev-parse") {
      if (args.includes("--show-toplevel")) return cwd + "\n";
      if (args.includes("FETCH_HEAD^{commit}")) return this.fetched + "\n";
      throw new Error(`Unexpected rev-parse ${args}`);
    }
    if (op === "symbolic-ref") return this.worktrees.get(cwd) + "\n";
    if (op === "merge-base") {
      const [a, b] = args.slice(-2);
      if (!this.ancestors.has(`${a}:${b}`)) throw new Error("Not an ancestor");
      return "";
    }
    if (op === "merge") {
      this.refs.set(this.worktrees.get(cwd)!, args.at(-1)!);
      return "";
    }
    if (op === "branch") {
      const branch = args.at(-1)!;
      if (this.failTracking) {
        this.failTracking = false;
        throw new Error("Interrupted upstream write");
      }
      this.upstreams.set(branch, args[0]!.slice("--set-upstream-to=".length));
      return "";
    }
    if (op === "worktree") {
      const action = args.shift();
      if (action === "list")
        return [...this.worktrees]
          .map(
            ([dir, branch]) =>
              `worktree ${dir}\0branch refs/heads/${branch}\0\0`
          )
          .join("");
      if (action === "remove") {
        const dir = args.at(-1)!;
        this.worktrees.delete(dir);
        await rm(dir, { recursive: true, force: true });
        return "";
      }
      if (action === "add") {
        const delimiter = args.indexOf("--"),
          dir = args[delimiter + 1]!;
        const branch = args.includes("-b")
          ? args[args.indexOf("-b") + 1]!
          : args.at(-1)!;
        if ([...this.worktrees.values()].includes(branch))
          throw new Error("Occupied");
        if (args.includes("-b")) this.refs.set(branch, args.at(-1)!);
        this.worktrees.set(dir, branch);
        await mkdir(dir, { recursive: true });
        return "";
      }
    }
    throw new Error(
      `Unexpected Git request ${bare} ${cwd} ${op} ${args.join(" ")}`
    );
  };
}
