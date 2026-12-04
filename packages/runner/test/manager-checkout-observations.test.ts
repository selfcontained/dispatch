import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, writeFile, rm, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { workspaceWorkload } from "../src/workload/agents/checkout-worker.js";
import recorded from "./fixtures/manager-checkout-states.json" with { type: "json" };

it.each(["clean", "dirty", "committed", "gone", "unreadable"] as const)(
  "produces the manager's recorded %s checkout observation",
  async (state) => {
    const root = await realpath(
      await mkdtemp("/tmp/runner-manager-observation-")
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "pipe" });
    try {
      git("init", "-b", "main");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "Initial"
      );
      if (state === "dirty")
        await writeFile(path.join(root, "dirty.txt"), "x\n");
      if (state === "committed") {
        await writeFile(path.join(root, "work.txt"), "x\n");
        git("add", "work.txt");
        git(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "Work"
        );
      }
      if (state === "gone") await rm(root, { recursive: true, force: true });
      if (state === "unreadable") {
        const marker = path.join(root, ".git/FETCH_HEAD");
        await writeFile(
          path.join(root, ".git/index"),
          Buffer.from("invalid index")
        );
        await writeFile(marker, "previous fetch\n");
        await expect(workspaceWorkload.observe(root)).rejects.toThrow(
          recorded.unreadable.error.replace(/^Error: /, "")
        );
        expect(await readFile(marker, "utf8")).toBe("previous fetch\n");
        return;
      }
      const checkout = await workspaceWorkload.observe(root);
      if (checkout) expect(checkout.stateId).toMatch(/^[0-9a-f]{64}$/);
      expect({
        checkout: checkout && {
          ...checkout,
          path: "<checkout>",
          stateId: "<state>",
        },
      }).toEqual(recorded[state]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
