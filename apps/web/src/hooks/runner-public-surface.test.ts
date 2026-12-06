import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import ts from "typescript";
import * as shared from "@dispatch/shared";
import type { EngineScope, RunnerView } from "@dispatch/shared";

// @ts-expect-error The web's scope has no implementation discriminator.
type _ScopeKind = EngineScope["kind"];
// @ts-expect-error The web's runner has no implementation discriminator.
type _RunnerKind = RunnerView["kind"];

function runtimeImports(source: string, file: string): string[] {
  if (!/\b(?:import|export|require)\b/.test(source)) return [];
  const imports: string[] = [];
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      const names = clause?.namedBindings;
      if (
        !clause?.name &&
        names &&
        ts.isNamedImports(names) &&
        names.elements.length > 0 &&
        names.elements.every((n) => n.isTypeOnly)
      )
        return;
      if (ts.isStringLiteral(node.moduleSpecifier))
        imports.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) return;
      const names = node.exportClause;
      if (
        names &&
        ts.isNamedExports(names) &&
        names.elements.length > 0 &&
        names.elements.every((n) => n.isTypeOnly)
      )
        return;
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
        imports.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      imports.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return imports;
}

function runnerPaths(
  entries: string[],
  read: (file: string) => string,
  follow: (file: string, specifier: string) => string | undefined
): string[] {
  const seen = new Set<string>();
  const leaks: string[] = [];
  function visit(file: string, chain: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of runtimeImports(read(file), file)) {
      if (
        /^@dispatch\/runner(?:-(?:protocol|host|client))?(?:\/|$)/.test(
          specifier
        )
      ) {
        leaks.push([...chain, file, specifier].join(" → "));
      } else {
        const next = follow(file, specifier);
        if (next) visit(next, [...chain, file]);
      }
    }
  }
  for (const file of entries) visit(file, []);
  return leaks;
}

it("detects runner package imports through server re-exports and dynamic imports", () => {
  const files: Record<string, string> = {
    "/web/entry.ts": 'export { value } from "../server/barrel.js";',
    "/server/barrel.ts": 'export * from "./leaf.js";',
    "/server/leaf.ts":
      'const value = import("@dispatch/runner-protocol/plugin-engines");',
  };
  const follow = (file: string, specifier: string) =>
    specifier.startsWith(".")
      ? resolve(dirname(file), specifier).replace(/\.js$/, ".ts")
      : undefined;
  for (const specifier of [
    "@dispatch/runner-protocol/plugin-engines",
    "@dispatch/runner-host",
    "@dispatch/runner-host/cli",
    "@dispatch/runner-client/host-client",
    "@dispatch/runner/cli",
  ]) {
    files["/server/leaf.ts"] =
      `const value = import(${JSON.stringify(specifier)});`;
    expect(
      runnerPaths(["/web/entry.ts"], (file) => files[file], follow)
    ).toEqual([
      `/web/entry.ts → /server/barrel.ts → /server/leaf.ts → ${specifier}`,
    ]);
  }
  // Erased type edges do not place server implementation modules in the web
  // runtime graph; public contracts still come through @dispatch/shared.
  files["/web/entry.ts"] =
    'import type { Value } from "../server/barrel.js"; export { type Value } from "../server/barrel.js";';
  expect(runnerPaths(["/web/entry.ts"], (file) => files[file], follow)).toEqual(
    []
  );
});

it("exposes opaque runner destinations without implementation constants", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8")
  );
  for (const name of [
    "runner-protocol",
    "runner-host",
    "runner-client",
    "runner",
    "runner-utils",
  ])
    expect(manifest.dependencies).not.toHaveProperty(`@dispatch/${name}`);
  expect(shared).not.toHaveProperty("LOCAL_RUNNER_ID");
  expect(shared).not.toHaveProperty("LOCAL_ENGINE_SCOPE");
  expect(shared.engineScopeKey({ runnerId: "arbitrary-id" })).toBe(
    "runner:arbitrary-id"
  );
  const root = new URL("../", import.meta.url).pathname;
  const entries: string[] = [];
  const sources = new Map<string, string>();
  function readCached(file: string): string {
    let source = sources.get(file);
    if (source === undefined) {
      source = readFileSync(file, "utf8");
      sources.set(file, source);
    }
    return source;
  }
  function inspect(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) inspect(file);
      else if (
        /\.[jt]sx?$/.test(file) &&
        !file.endsWith("runner-public-surface.test.ts")
      ) {
        const source = readCached(file);
        entries.push(file);
        expect(source, file).not.toMatch(
          /@dispatch\/runner(?:-(?:protocol|host|client))?(?:\/|["'])/
        );
        // Nor through a server file: release tag shapes and ordering come
        // from @dispatch/shared, never from a server module that wraps the
        // runner protocol's comparator.
        expect(source, file).not.toMatch(/server\/src\/release-version/);
        expect(source, file).not.toMatch(
          /(?:runnerId|runner|scope)\s*:\s*["']local["']|(?:\.id|\.runnerId|\brunnerId)\s*[!=]==?\s*["']local["']|scope=local|LOCAL_ENGINE_SCOPE|LOCAL_RUNNER_ID/
        );
      }
    }
  }
  inspect(root);
  // Follow runtime imports/re-exports across the workspace boundary. Checking
  // only web text misses a server barrel that imports a runner package.
  expect(
    runnerPaths(entries, readCached, (file, specifier) => {
      if (!specifier.startsWith(".")) return undefined;
      const base = resolve(dirname(file), specifier);
      if (extname(base) && !/\.[cm]?[jt]sx?$/.test(base)) return undefined;
      const candidates = /\.[cm]?jsx?$/.test(base)
        ? [
            base,
            base.replace(/\.[cm]?jsx?$/, ".ts"),
            base.replace(/\.[cm]?jsx?$/, ".tsx"),
          ]
        : [
            base + ".ts",
            base + ".tsx",
            base + ".js",
            join(base, "index.ts"),
            base,
          ];
      const next = candidates.find(existsSync);
      if (!next)
        throw new Error(
          `Unresolved relative runtime import: ${file} → ${specifier}`
        );
      return next;
    })
  ).toEqual([]);
});
