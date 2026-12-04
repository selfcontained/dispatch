import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const sdkPrefix = ["@agentclientprotocol", "/"].join("");
const updateKey = ["session", "Update"].join("");
// These programs impersonate engines; application code must never interpret their wire format.
const fakeEngines = new Set([
  "apps/server/test/helpers/remote-acp-fixture.ts",
  "apps/server/test/helpers/recycle-acp-fixture.ts",
]);
function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (
      entry.name.startsWith(".") ||
      ["node_modules", "dist"].includes(entry.name)
    )
      return [];
    const file = path.join(directory, entry.name);
    return entry.isDirectory()
      ? sources(file)
      : /\.[cm]?tsx?$/.test(file)
        ? [file]
        : [];
  });
}
it("contains ACP dependencies and update interpretation inside the runner", () => {
  const violations: string[] = [];
  const manifests = [
    "package.json",
    ...["apps", "packages"].flatMap((directory) =>
      readdirSync(path.join(root, directory), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${directory}/${entry.name}/package.json`)
    ),
  ];
  for (const manifest of manifests) {
    if (manifest === "packages/runner/package.json") continue;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(readFileSync(path.join(root, manifest), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
      "bundledDependencies",
      "bundleDependencies",
    ]) {
      const declared = data[field] ?? {};
      const dependencies: [string, unknown][] = Array.isArray(declared)
        ? declared.map((name) => [String(name), null])
        : Object.entries(declared as Record<string, unknown>);
      for (const [dependency, version] of dependencies)
        if (
          dependency.startsWith(sdkPrefix) ||
          (typeof version === "string" && version.includes(sdkPrefix))
        )
          violations.push(`${manifest}: ${field}.${dependency}`);
    }
  }
  for (const file of ["apps", "packages"].flatMap((directory) =>
    sources(path.join(root, directory))
  )) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (relative.startsWith("packages/runner/") || fakeEngines.has(relative))
      continue;
    const source = readFileSync(file, "utf8");
    if (
      !source.includes("@agentclientprotocol") &&
      !source.includes(updateKey) &&
      !source.includes("\\u")
    )
      continue;
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isStringLiteralLike(node) && node.text.startsWith(sdkPrefix))
        violations.push(`${relative}: ACP package reference`);
      if (
        (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
        node.text === updateKey
      )
        violations.push(`${relative}: ACP update key`);
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  expect(violations).toEqual([]);
}, 15_000);
