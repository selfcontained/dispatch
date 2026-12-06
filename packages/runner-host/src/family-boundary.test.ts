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
      ts.isExternalModuleReference(node) &&
      node.expression &&
      ts.isStringLiteralLike(node.expression)
    )
      found.push(node.expression.text);
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      if (
        expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(expression) && expression.text === "require") ||
        (ts.isPropertyAccessExpression(expression) &&
          ["mock", "doMock", "unmock", "importActual", "importMock"].includes(
            expression.name.text
          )) ||
        (ts.isPropertyAccessExpression(expression) &&
          expression.name.text === "resolve" &&
          ts.isIdentifier(expression.expression) &&
          expression.expression.text === "require")
      ) {
        let value: ts.Expression | undefined = node.arguments[0];
        if (
          value &&
          ts.isPropertyAccessExpression(value) &&
          value.name.text === "href"
        )
          value = value.expression;
        if (
          value &&
          ts.isNewExpression(value) &&
          ts.isIdentifier(value.expression) &&
          value.expression.text === "URL"
        )
          value = value.arguments?.[0];
        if (value && ts.isStringLiteralLike(value)) found.push(value.text);
      }
    }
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
function resolvedImport(specifier: string, file: string) {
  return specifier.startsWith("file:")
    ? fileURLToPath(specifier)
    : specifier.startsWith(".") || path.isAbsolute(specifier)
      ? path.resolve(path.dirname(file), specifier)
      : undefined;
}
function testSupportImport(specifier: string, file: string) {
  const resolved = resolvedImport(specifier, file);
  return ["runner", "runner-host"].some(
    (name) =>
      specifier === `@dispatch/${name}/testing` ||
      resolved?.replace(/\.[cm]?[jt]sx?$/, "") ===
        path.join(packages, name, "src/testing")
  );
}
// The host composes the runner through declared exports. Its source-local
// tests obey the same package boundary as its runtime modules.
function packageViolation(specifier: string, file: string) {
  const relative = path.relative(packages, file).split(path.sep).join("/");
  const ownRoot = path.join(packages, relative.split("/")[0]!);
  const resolved = resolvedImport(specifier, file);
  if (
    resolved &&
    resolved !== ownRoot &&
    !resolved.startsWith(ownRoot + path.sep)
  )
    return true;
  const testFile =
    /(?:^|\/)(?:test|tests)\//.test(relative) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relative);
  const facade =
    file === path.join(packages, "runner-host/src/testing.ts") &&
    specifier === "@dispatch/runner/testing";
  return testSupportImport(specifier, file) && !testFile && !facade;
}
it("rejects cross-package relative imports and restricts test support to tests and its explicit facade", () => {
  const host = path.join(packages, "runner-host/src/example.ts");
  for (const specifier of [
    "../../runner/src/core/checkout.js",
    "../../runner/src/testing.js",
    "../../runner-client/src/session-files.js",
    "@dispatch/runner/testing",
    "@dispatch/runner-host/testing",
  ])
    expect(packageViolation(specifier, host), specifier).toBe(true);
  expect(packageViolation("./runners/session-files.js", host)).toBe(false);
  expect(packageViolation("@dispatch/runner/composition", host)).toBe(false);
  for (const file of [
    "runner/test/example.ts",
    "runner-host/src/example.test.ts",
  ])
    for (const specifier of [
      "@dispatch/runner/testing",
      "@dispatch/runner-host/testing",
    ])
      expect(packageViolation(specifier, path.join(packages, file))).toBe(
        false
      );
  for (const specifier of [
    "./testing.js",
    "../src/testing.ts",
    "@dispatch/runner/testing",
  ])
    expect(
      packageViolation(specifier, path.join(packages, "runner/src/cli.ts"))
    ).toBe(true);
  expect(
    packageViolation(
      "@dispatch/runner/testing",
      path.join(packages, "runner-host/src/testing.ts")
    )
  ).toBe(false);
});
it("catches alternate syntax for cross-package imports without matching fixture strings", () => {
  const file = path.join(packages, "runner-host/src/example.ts");
  const target = "../../runner/src/core/checkout.js";
  for (const source of [
    `import {x} from "${target}";`,
    `export * from "${target}";`,
    `type X = import("${target}").X;`,
    `import x = require("${target}");`,
    `require.resolve("${target}");`,
    `vi.mock("${target}");`,
    `import(new URL("${target}", import.meta.url).href);`,
    String.raw`import {x} from "../../\u0072unner/src/core/checkout.js";`,
  ]) {
    const dependencies = imports(source);
    expect(dependencies, source).toHaveLength(1);
    expect(packageViolation(dependencies[0]!, file), source).toBe(true);
  }
  expect(
    imports(`const source = ${JSON.stringify(`import "${target}";`)};`)
  ).toEqual([]);
  expect(imports('const root = path.resolve("/");')).toEqual([]);
});
it("keeps host and runner source inside their packages and test support out of runtime modules", () => {
  const violations: string[] = [];
  const walk = (directory: string, crossPackage: boolean) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file, crossPackage);
      else if (/\.[cm]?[jt]sx?$/.test(file))
        for (const dependency of imports(readFileSync(file, "utf8")))
          if (
            (crossPackage || testSupportImport(dependency, file)) &&
            packageViolation(dependency, file)
          )
            violations.push(`${path.relative(packages, file)}: ${dependency}`);
    }
  };
  walk(path.join(packages, "runner-host/src"), true);
  walk(path.join(packages, "runner/src"), true);
  for (const name of family.filter(
    (name) => !["runner-host", "runner"].includes(name)
  ))
    walk(path.join(packages, name, "src"), false);
  expect(violations).toEqual([]);
});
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
