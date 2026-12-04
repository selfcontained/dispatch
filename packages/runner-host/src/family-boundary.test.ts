import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const packages = fileURLToPath(new URL("../../", import.meta.url));
const apps = path.resolve(packages, "../apps");
const appPackages = readdirSync(apps, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) => {
    try {
      return [
        JSON.parse(
          readFileSync(path.join(apps, entry.name, "package.json"), "utf8")
        ).name as string,
      ];
    } catch {
      return [];
    }
  });
const family = [
  "runner-protocol",
  "runner-client",
  "runner-utils",
  "runner",
  "runner-host",
  "runner-conformance",
];
function imports(source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      found.push(node.moduleSpecifier.text);
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      found.push(node.argument.literal.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      found.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true));
  return found;
}
function forbidden(specifier: string, directory: string): boolean {
  return (
    appPackages.some(
      (name) => specifier === name || specifier.startsWith(name + "/")
    ) ||
    specifier === "@dispatch/shared" ||
    specifier.startsWith("@dispatch/shared/") ||
    /(^|\/)apps\//.test(specifier) ||
    (specifier.startsWith(".") &&
      [path.resolve(packages, "../apps"), path.join(packages, "shared")].some(
        (root) => {
          const resolved = path.resolve(directory, specifier);
          return resolved === root || resolved.startsWith(root + path.sep);
        }
      ))
  );
}
it("recognizes runtime, re-export and inline type dependencies", () => {
  expect(
    imports(
      'import { x } from "@dispatch/shared"; export * from "../../apps/a"; type T = import("@dispatch/shared").T; require("apps/a"); import("apps/b");'
    )
  ).toHaveLength(5);
});
it("rejects shared by package name and relative path", () => {
  const directory = path.join(packages, "runner-host/src");
  expect(forbidden("@dispatch/shared", directory)).toBe(true);
  expect(forbidden("../../shared/src/index.ts", directory)).toBe(true);
  expect(forbidden("../../runner-protocol/src/index.ts", directory)).toBe(
    false
  );
});
it("keeps every runner-family package independent of shared and apps", () => {
  const violations: string[] = [];
  for (const name of family) {
    const root = path.join(packages, name);
    const manifest = JSON.parse(
      readFileSync(path.join(root, "package.json"), "utf8")
    );
    for (const section of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ])
      for (const [dependency, version] of Object.entries(
        manifest[section] ?? {}
      ))
        if (forbidden(dependency, root) || forbidden(String(version), root))
          violations.push(`${name}/package.json: ${dependency}`);
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.[cm]?[jt]sx?$/.test(file))
          for (const dependency of imports(readFileSync(file, "utf8")))
            if (forbidden(dependency, directory))
              violations.push(
                `${path.relative(packages, file)}: ${dependency}`
              );
      }
    };
    walk(path.join(root, "src"));
    for (const entry of readdirSync(root, { withFileTypes: true }))
      if (entry.isDirectory() && ["test", "tests"].includes(entry.name))
        walk(path.join(root, entry.name));
  }
  expect(violations).toEqual([]);
});
