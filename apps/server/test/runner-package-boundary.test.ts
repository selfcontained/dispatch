import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

async function sources(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((entry) => {
        const file = path.join(directory, entry.name);
        return entry.isDirectory()
          ? sources(file)
          : /\.tsx?$/.test(file)
            ? [file]
            : [];
      })
    )
  ).flat();
}

it("application modules cannot select runner implementations or legacy identity policies", async () => {
  const root = path.resolve("src");
  const violations: string[] = [];
  const removed = new Set([
    "LOCAL_RUNNER_ID",
    "controllerPlacement",
    "enrolledRunnerId",
    "placementForEnrolledId",
    "sessionLocation",
    "isOnEnrolledRunner",
    "LocalRunner",
    "LocalSessionRunner",
  ]);
  for (const file of [
    ...(await sources(root)),
    ...(await sources(path.resolve("../web/src"))),
  ]) {
    if (/\.(?:test|spec)\.tsx?$/.test(file)) continue;
    const source = await readFile(file, "utf8");
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      // builtIn is an intentional identity label, never an application policy input.
      if (
        (ts.isStringLiteral(node) ||
          (ts.isIdentifier(node) &&
            ((ts.isPropertyAccessExpression(node.parent) &&
              node.parent.name === node) ||
              (ts.isPropertyAssignment(node.parent) &&
                node.parent.name === node) ||
              (ts.isBindingElement(node.parent) &&
                (node.parent.propertyName ?? node.parent.name) === node)))) &&
        node.text === "builtIn"
      ) {
        let parent: ts.Node | undefined = node.parent;
        // The badges' pure label helper is display-only, including its return expression.
        // Its four identity combinations are covered by last-known.test.tsx.
        let display = Boolean(
          ts.findAncestor(
            node,
            (ancestor) =>
              ts.isFunctionDeclaration(ancestor) &&
              ancestor.name?.text === "runnerLabels" &&
              ancestor.type?.getText(ast) === "string[]" &&
              file ===
                path.resolve("../web/src/components/runner-settings/parts.tsx")
          )
        );
        while (parent && !ts.isStatement(parent)) {
          if (
            ts.isPropertyAssignment(parent) &&
            parent.name.getText(ast) === "builtIn" &&
            file === path.join(root, "routes/runners.ts")
          )
            display = true;
          // A label rendered directly in JSX may choose its literal wording.
          if (
            ts.isConditionalExpression(parent) &&
            ts.isStringLiteralLike(parent.whenTrue) &&
            ts.isStringLiteralLike(parent.whenFalse) &&
            ts.isJsxExpression(parent.parent)
          )
            display = true;
          parent = parent.parent;
        }
        if (!display)
          violations.push(
            `${path.relative(root, file)}: builtIn is display-only`
          );
      }
      if (ts.isIdentifier(node) && removed.has(node.text))
        violations.push(`${path.relative(root, file)}: ${node.text}`);
      if (
        ts.isStringLiteral(node) &&
        (ts.isImportDeclaration(node.parent) ||
          ts.isExportDeclaration(node.parent) ||
          ts.isCallExpression(node.parent))
      ) {
        const target = path.resolve(path.dirname(file), node.text);
        if (
          /[/\\]runners[/\\](?:local(?:\.js|-bindings\.js)|enrolled[/\\])/.test(
            target
          ) ||
          target.endsWith("/agents/remote/service.js")
        )
          violations.push(`${path.relative(root, file)}: ${node.text}`);
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === "kind" &&
        /(?:EngineScope|scope)/.test(node.expression.getText(ast))
      ) {
        const context = node.parent.getText(ast);
        if (/['"](?:local|enrolled|remote)['"]/.test(context))
          violations.push(`${path.relative(root, file)}: ${context}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  expect(violations).toEqual([]);
});
