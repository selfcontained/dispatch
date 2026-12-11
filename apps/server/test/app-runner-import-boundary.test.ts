import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
const root = fileURLToPath(new URL("../../../", import.meta.url));
function privateImports(file: string, source: string) {
  // Escaped string literals still need AST decoding.
  if (!source.includes("runner") && !source.includes("\\")) return [];
  const serverTest = path
    .relative(root, file)
    .split(path.sep)
    .join("/")
    .startsWith("apps/server/test/");
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function check(value: ts.Node | undefined) {
    if (!value) return;
    if (ts.isPropertyAccessExpression(value) && value.name.text === "href")
      value = value.expression;
    if (
      ts.isNewExpression(value) &&
      ts.isIdentifier(value.expression) &&
      value.expression.text === "URL"
    )
      value = value.arguments?.[0];
    if (!value || !ts.isStringLiteralLike(value)) return;
    const specifier = value.text.startsWith("file:")
      ? fileURLToPath(value.text)
      : value.text;
    const target =
      specifier.startsWith(".") || path.isAbsolute(specifier)
        ? path
            .relative(root, path.resolve(path.dirname(file), specifier))
            .split(path.sep)
            .join("/")
        : specifier;
    if (
      /^(?:packages\/|@dispatch\/)runner(?:-[^/]+)?\/(?:src|test)(?:\/|$)/.test(
        target
      ) ||
      /^@dispatch\/runner(?:-client|-conformance)?(?:\/|$)/.test(target) ||
      (target.startsWith("@dispatch/runner-host/") &&
        target !== "@dispatch/runner-host/cli" &&
        !(serverTest && target === "@dispatch/runner-host/testing"))
    )
      found.push(
        `${path.relative(root, file)}:${ast.getLineAndCharacterOfPosition(value.getStart(ast)).line + 1}: ${specifier}`
      );
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      check(node.moduleSpecifier);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      check(node.argument.literal);
    else if (ts.isExternalModuleReference(node)) check(node.expression);
    else if (ts.isCallExpression(node)) {
      const expression = node.expression;
      if (
        expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(expression) && expression.text === "require") ||
        (ts.isPropertyAccessExpression(expression) &&
          (["mock", "doMock", "unmock", "importActual", "importMock"].includes(
            expression.name.text
          ) ||
            (expression.name.text === "resolve" &&
              ts.isIdentifier(expression.expression) &&
              expression.expression.text === "require")))
      )
        check(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return found;
}
it("all app source and tests stay outside runner package implementations", () => {
  const files = [
    ...new Set(
      execFileSync(
        "git",
        [
          "ls-files",
          "--cached",
          "--others",
          "--exclude-standard",
          "-z",
          "--",
          "apps",
        ],
        { cwd: root, encoding: "utf8" }
      ).split("\0")
    ),
  ].filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  const found = files.flatMap((file) =>
    privateImports(
      path.join(root, file),
      readFileSync(path.join(root, file), "utf8")
    )
  );
  expect(found).toEqual([]);
});
it("checks static, type, dynamic, require and mock imports without treating fixture text as an import", () => {
  const file = path.join(root, "apps/server/test/example.ts");
  const target = "../../../packages/runner-host/src/example.js";
  const examples = [
    `import {x} from ${JSON.stringify(target)};`,
    `export {x} from ${JSON.stringify(target)};`,
    `type X = import(${JSON.stringify(target)}).X;`,
    `import(${JSON.stringify(target)});`,
    `require(${JSON.stringify(target)});`,
    `require.resolve(${JSON.stringify(target)});`,
    `vi.mock(${JSON.stringify(target)});`,
    `vi.importActual(${JSON.stringify(target)});`,
    'import {x} from "@dispatch/runner/src/example.js";',
    'import {x} from "@dispatch/runner-client/src/example.js";',
  ];
  examples.push(
    'import {x} from "@dispatch/runner/composition";',
    'import {x} from "@dispatch/runner-client/checkout";',
    'import {x} from "@dispatch/runner-host/internal";',
    'import {x} from "../../../packages/runner/test/helper.js";',
    `import(new URL(${JSON.stringify(target)}, import.meta.url));`,
    `import(new URL(${JSON.stringify(target)}, import.meta.url).href);`,
    `import ${JSON.stringify(new URL(target, pathToFileURL(file)).href)};`
  );
  for (const example of examples)
    expect(privateImports(file, example), example).toHaveLength(1);
  for (const example of [
    'import {createRunnerDirectory} from "@dispatch/runner-host";',
    'import {runRunnerMode} from "@dispatch/runner-host/cli";',
    'import type {Runner} from "@dispatch/runner-protocol/contract";',
    `const fixture = ${JSON.stringify(examples[0])};`,
    `const program = path.resolve(${JSON.stringify(target)});`,
  ])
    expect(privateImports(file, example), example).toEqual([]);
});

it("keeps the runner testing entry behind the host facade for server tests", () => {
  for (const file of [
    "apps/server/src/example.ts",
    "apps/server/test/example.ts",
    "apps/web/src/example.ts",
    "apps/web/test/example.ts",
  ])
    for (const target of [
      "@dispatch/runner/testing",
      "../../../packages/runner/src/testing.js",
    ])
      expect(
        privateImports(path.join(root, file), `import("${target}");`)
      ).toHaveLength(1);
});

it("allows exactly the host test-support subpath only from server tests", () => {
  const support = "@dispatch/runner-host/testing";
  const examples = [
    `import {x} from "${support}";`,
    `export {x} from "${support}";`,
    `type X = import("${support}").X;`,
    `import("${support}");`,
    `require("${support}");`,
    `vi.mock("${support}");`,
  ];
  for (const source of examples) {
    expect(
      privateImports(path.join(root, "apps/server/test/fixture.ts"), source)
    ).toEqual([]);
    expect(
      privateImports(path.join(root, "apps/server/src/example.ts"), source)
    ).toHaveLength(1);
    expect(
      privateImports(path.join(root, "apps/web/test/example.ts"), source)
    ).toHaveLength(1);
  }
  for (const target of [
    support + "/internal",
    "@dispatch/runner-host/src/testing.ts",
  ])
    expect(
      privateImports(
        path.join(root, "apps/server/test/example.ts"),
        `import("${target}");`
      )
    ).toHaveLength(1);
  expect(
    privateImports(
      path.join(root, "apps/server/src/example.ts"),
      String.raw`import {x} from "@dispatch/\u0072unner-host/testing";`
    )
  ).toHaveLength(1);
});
