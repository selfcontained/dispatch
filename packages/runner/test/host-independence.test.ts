import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
const runnerSrc = fileURLToPath(new URL("../src", import.meta.url));
it("reaches no Dispatch module", () => {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest
    );
    for (const statement of source.statements) {
      if (
        !(
          ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)
        ) ||
        !statement.moduleSpecifier ||
        !ts.isStringLiteral(statement.moduleSpecifier)
      )
        continue;
      const specifier = statement.moduleSpecifier.text;
      if (!specifier.startsWith(".")) {
        packages.add(
          specifier.startsWith("node:")
            ? "node:"
            : specifier
                .split("/")
                .slice(0, specifier.startsWith("@") ? 2 : 1)
                .join("/")
        );
        continue;
      }
      const target = path.resolve(path.dirname(file), specifier);
      const resolved = [
        target.replace(/\.js$/, ".ts"),
        target,
        path.join(target, "index.ts"),
      ].find((candidate) => existsSync(candidate));
      if (!resolved)
        throw new Error(`Cannot resolve ${specifier} from ${file}`);
      visit(resolved);
    }
  };
  visit(path.join(runnerSrc, "host/main.ts"));
  const files = [...seen].map((file) => path.relative(runnerSrc, file)).sort();
  expect([...packages].sort()).toEqual([
    "@agentclientprotocol/sdk",
    "@dispatch/runner-client",
    "@dispatch/runner-protocol",
    "jsonc-parser",
    "node:",
    "zod",
  ]);
  expect(files).toEqual([
    // The embedding product's values, as the host reads them.
    "embedding.ts",
    "host/background-ingress.ts",
    "host/background-work.ts",
    "host/driver.ts",
    "host/engine-compatibility.ts",
    "host/engine-spec.ts",
    "host/first-prompt.ts",
    "host/host-command.ts",
    "host/host-env.ts",
    "host/launch-effort.ts",
    "host/launch-speed.ts",
    "host/main.ts",
    "host/mcp-inventory.ts",
    "host/opencode-instructions.ts",
    "host/permissions.ts",
    "host/prompt-images.ts",
    "host/quota.ts",
    "host/types.ts",
    "session-events/adapters.generated.ts",
    "session-events/normalize.ts",
  ]);
});
