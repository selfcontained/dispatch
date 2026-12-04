import { testCheckoutRunners } from "./helpers/public-checkout-runner.js";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  defaultBranchFiles,
  inspectCheckout,
} from "./helpers/checkout-inspection.js";
import { createPersonaHandlers } from "../src/server/mcp-persona-handlers.js";
import { DefaultBranchFiles } from "./helpers/default-branch-files.js";
import { RunnerCapabilityUnavailable } from "@dispatch/runner-host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PersonaCatalogCache } from "./helpers/persona-catalog.js";
import { runCommand } from "../src/shared/lib/run-command.js";
import { listPersonas, resolvePersona } from "../src/personas/resolve.js";

import {
  launchPersonaScope,
  personaScopeFor,
} from "./helpers/persona-scope.js";

let directory: string,
  remote: string,
  author: string,
  checkout: string,
  worktree: string;
const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout;
async function publish(body: string, name = "builder") {
  await mkdir(path.join(author, ".agents/personas"), { recursive: true });
  await writeFile(
    path.join(author, `.agents/personas/${name}.md`),
    `---\nname: ${name}\ntype: task\n---\n${body}`
  );
  await git(author, "add", ".");
  await git(author, "commit", "-m", body);
  await git(author, "push", "origin", "trunk");
}
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "persona-catalog-"));
  remote = path.join(directory, "remote.git");
  author = path.join(directory, "author");
  checkout = path.join(directory, "checkout");
  worktree = path.join(directory, "worktree");
  await git(directory, "init", "--bare", "--initial-branch=trunk", remote);
  await git(directory, "clone", remote, author);
  await git(author, "config", "user.email", "test@example.com");
  await git(author, "config", "user.name", "Test");
  await git(author, "commit", "--allow-empty", "-m", "initial");
  await git(author, "push", "origin", "trunk");
  await git(directory, "clone", remote, checkout);
  await git(checkout, "worktree", "add", "-b", "feature", worktree);
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("shared remote persona catalog", () => {
  it("MCP discovery reports a default-file refresh immediately", async () => {
    await publish("remote");
    const spy = vi.spyOn(defaultBranchFiles, "get").mockResolvedValue({
      kind: "defaultBranchFiles",
      hasOrigin: true,
      files: [],
      warnings: [],
      refreshing: true,
      updatedAt: null,
      truncated: false,
    });
    const handlers = createPersonaHandlers({
      agentManager: {
        getAgent: async () => ({ cwd: checkout }),
        inspectCheckout: (
          _agent: unknown,
          query: Parameters<typeof inspectCheckout>[1]
        ) => inspectCheckout(checkout, query),
      },
    } as never);
    try {
      const result = await handlers.listPersonas("author");
      expect(result.warnings.join()).toContain("refreshing in the background");
    } finally {
      spy.mockRestore();
    }
  });
  it.each(["local", "runner"])(
    "lists and resolves a %s session's personas with checkout precedence",
    async (placement) => {
      await publish("default instructions");
      const agent = {
        id: "author",
        cwd: placement === "local" ? worktree : "/srv/checkout",
      } as never;
      const manager = {
        getAgent: async () => agent,
        inspectCheckout: (
          _agent: unknown,
          query: Parameters<typeof inspectCheckout>[1]
        ) => inspectCheckout(worktree, query),
      } as never;
      const handlers = createPersonaHandlers({
        agentManager: manager,
      } as never);
      expect(
        (await resolvePersona(personaScopeFor({ manager, agent }), "builder"))
          .body
      ).toBe("default instructions");
      expect((await handlers.listPersonas("author")).personas).toContainEqual(
        expect.objectContaining({ slug: "builder", name: "builder" })
      );
      await mkdir(path.join(worktree, ".agents/personas"), { recursive: true });
      await writeFile(
        path.join(worktree, ".agents/personas/builder.md"),
        "---\ntype: task\nname: Local Builder\n---\ncheckout instructions"
      );
      expect((await handlers.listPersonas("author")).personas).toContainEqual(
        expect.objectContaining({ slug: "builder", name: "Local Builder" })
      );
      expect(
        (await resolvePersona(personaScopeFor({ manager, agent }), "builder"))
          .body
      ).toBe("checkout instructions");
    }
  );

  it("keeps checkout personas and built-ins available to an older runner", async () => {
    const agent = { id: "author", cwd: "/srv/checkout" } as never;
    const manager = {
      getAgent: async () => agent,
      inspectCheckout: async (
        _agent: unknown,
        query: { kind: string; path?: string }
      ) => {
        if (query.kind === "defaultBranchFiles")
          throw new RunnerCapabilityUnavailable(
            "Update the runner to read default-branch files."
          );
        if (query.kind === "listFiles")
          return {
            kind: "listFiles",
            names: query.path === ".agents/personas" ? ["local.md"] : [],
          };
        return {
          kind: "readFile",
          content:
            query.path === ".agents/personas/local.md"
              ? "Checkout instructions"
              : null,
        };
      },
    } as never;
    const handlers = createPersonaHandlers({ agentManager: manager } as never);
    const list = await handlers.listPersonas("author");
    expect(list.personas.map(({ slug }) => slug)).toEqual([
      "local",
      "code-review",
    ]);
    expect(list.warnings.join()).toContain("Update the runner");
    expect(
      (await resolvePersona(personaScopeFor({ manager, agent }), "code-review"))
        .slug
    ).toBe("code-review");
  });

  it("drops deleted definitions after a successful refresh and retains other valid files", async () => {
    await publish("one");
    await git(author, "rm", ".agents/personas/builder.md");
    await publish("two", "replacement");
    await writeFile(
      path.join(author, ".agents/personas/bad.md"),
      "---\ntype: typo\n---\nbad"
    );
    await git(author, "add", ".");
    await git(author, "commit", "-m", "bad file");
    await git(author, "push");
    const result = await new PersonaCatalogCache().get(checkout, true);
    expect(result.personas.map((p) => p.slug)).toEqual(["replacement"]);
    expect(result.warnings.join()).toContain("bad.md");
  });
  it("counts only Markdown personas toward the default-branch file cap", async () => {
    const personas = path.join(author, ".agents/personas");
    await mkdir(personas, { recursive: true });
    await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        writeFile(path.join(personas, `a-${index}.txt`), "supporting text")
      )
    );
    await publish("instructions", "z");

    const result = await new PersonaCatalogCache().get(checkout, true);
    expect(result.personas.map(({ slug }) => slug)).toEqual(["z"]);
    expect(result.warnings).toEqual([]);
  });

  it("counts raw Git blob sizes toward the default-branch byte cap", async () => {
    const personas = path.join(author, ".agents/personas");
    await mkdir(personas, { recursive: true });
    const header = "---\ntype: task\n---\n";
    const content = header + '"'.repeat(256 * 1024 - header.length);
    const slugs = Array.from(
      { length: 16 },
      (_, index) => `persona-${String(index).padStart(2, "0")}`
    );
    await Promise.all(
      slugs.map((slug) => writeFile(path.join(personas, `${slug}.md`), content))
    );
    await git(author, "add", ".");
    await git(author, "commit", "-m", "Catalog with 4 MiB of raw Markdown");
    await git(author, "push", "origin", "trunk");

    const result = await new PersonaCatalogCache().get(checkout, true);
    expect(result.personas.map(({ slug }) => slug)).toEqual(slugs);
    expect(result.warnings).toEqual([]);
  });

  it("names a committed persona symlink in a warning instead of skipping it", async () => {
    await publish("one");
    await symlink("builder.md", path.join(author, ".agents/personas/alias.md"));
    await git(author, "add", ".");
    await git(author, "commit", "-m", "symlink");
    await git(author, "push");
    const result = await new PersonaCatalogCache().get(checkout, true);
    expect(result.personas.map((p) => p.slug)).toEqual(["builder"]);
    expect(result.warnings).toEqual([
      "Could not load persona .agents/personas/alias.md: unsupported file or larger than 256 KiB.",
    ]);
  });
  it("uses worktree overrides for existing agents but the catalog for new launches", async () => {
    await publish("remote");
    await mkdir(path.join(worktree, ".agents/personas"), { recursive: true });
    await writeFile(
      path.join(worktree, ".agents/personas/builder.md"),
      "---\ntype: task\n---\nlocal override"
    );
    expect(
      (
        await resolvePersona(
          personaScopeFor({ cwd: checkout }),
          "builder",
          "task"
        )
      ).body
    ).toBe("remote");
    expect(
      (
        await resolvePersona(
          personaScopeFor({ cwd: worktree, source: "workspace" }),
          "builder",
          "task"
        )
      ).body
    ).toBe("local override");
    expect(
      (
        await listPersonas(
          personaScopeFor({ cwd: worktree, source: "workspace" }),
          "task",
          true
        )
      ).personas.find((p) => p.slug === "builder")?.body
    ).toBe("local override");
    await writeFile(
      path.join(worktree, ".agents/personas/builder.md"),
      "---\ntype: typo\n---\nbad override"
    );
    await expect(
      resolvePersona(
        personaScopeFor({ cwd: worktree, source: "workspace" }),
        "builder",
        "task"
      )
    ).rejects.toThrow("Invalid persona type");
  });
  it.each([
    ["local folder", (root: string) => personaScopeFor({ cwd: root })],
    ["local project", (root: string) => personaScopeFor({ projectRoot: root })],
  ] as const)(
    "lists the same task definition it resolves for a %s",
    async (_name, target) => {
      await publish("catalog instructions");
      const scope = target(checkout);
      const listed = await listPersonas(scope, "task", true);
      expect(listed.personas.map((persona) => persona.slug)).toEqual([
        "builder",
      ]);
      expect(await resolvePersona(scope, "builder", "task")).toEqual(
        listed.personas[0]
      );
    }
  );

  it("never lists the controller's copy of a runner project", async () => {
    await publish("catalog instructions");
    const scope = launchPersonaScope(
      { checkoutReadRunners: () => testCheckoutRunners() } as never,
      {
        placement: { runner: "rnr_test" } as never,
        cwd: "/srv/checkout",
        projectRoot: checkout,
        repository: null,
      }
    );
    const listed = await listPersonas(scope, "task", true);
    expect(listed.personas).toEqual([]);
    expect(listed.warnings).toEqual([
      "Could not read default-branch files from the runner.",
    ]);
    await expect(resolvePersona(scope, "builder", "task")).rejects.toThrow(
      'Persona "builder" not found.'
    );
  });

  it("limits a runner repository without a project to built-ins", async () => {
    const scope = launchPersonaScope(
      { checkoutReadRunners: () => testCheckoutRunners() } as never,
      { placement: { runner: "rnr_test" } as never, repository: null }
    );
    const listed = await listPersonas(scope, "review", true);
    expect(listed.personas.map((persona) => persona.slug)).toEqual([
      "code-review",
    ]);
    expect(await resolvePersona(scope, "code-review", "review")).toEqual(
      listed.personas[0]
    );
    expect((await listPersonas(scope, "task")).personas).toEqual([]);
    await expect(resolvePersona(scope, "builder", "task")).rejects.toThrow(
      "not found"
    );
  });

  it("keeps local personas usable without a remote or a git repository", async () => {
    await git(checkout, "remote", "remove", "origin");
    await mkdir(path.join(checkout, ".agents/personas"), { recursive: true });
    await writeFile(
      path.join(checkout, ".agents/personas/local.md"),
      "---\ntype: task\n---\nlocal"
    );
    expect(
      (await new PersonaCatalogCache().get(worktree, true)).personas[0].slug
    ).toBe("local");
  });
});

it.each([
  ["a-invalid", "b-link"],
  ["b-invalid", "a-link"],
])(
  "keeps main's catalog warning order for %s and %s",
  async (invalid, link) => {
    await publish("valid", "c-valid");
    const dir = ".agents/personas";
    await writeFile(
      path.join(author, dir, invalid + ".md"),
      "---\ntype: typo\n---\nbad"
    );
    await symlink("c-valid.md", path.join(author, dir, link + ".md"));
    await git(author, "add", ".");
    await git(author, "commit", "-m", "ordered definitions");
    await git(author, "push");
    const catalog = await new PersonaCatalogCache().get(checkout, true);
    expect(catalog.personas.map(({ slug }) => slug)).toEqual(["c-valid"]);
    const invalidWarning = `Could not load persona ${dir}/${invalid}.md: invalid persona definition.`;
    const linkWarning = `Could not load persona ${dir}/${link}.md: unsupported file or larger than 256 KiB.`;
    expect(catalog.warnings).toEqual(
      invalid < link
        ? [invalidWarning, linkWarning]
        : [linkWarning, invalidWarning]
    );
  }
);

it("renders the runner refresh diagnostic as a catalog warning", async () => {
  const spy = vi.spyOn(DefaultBranchFiles.prototype, "get").mockResolvedValue({
    kind: "defaultBranchFiles",
    hasOrigin: true,
    files: [],
    diagnostics: [{ code: "refresh", fileIndex: 0 }],
    warnings: [],
    refreshing: false,
    updatedAt: null,
    truncated: false,
  });
  try {
    expect(
      (await new PersonaCatalogCache().get(checkout, true)).warnings.join()
    ).toContain("Could not refresh");
  } finally {
    spy.mockRestore();
  }
});
