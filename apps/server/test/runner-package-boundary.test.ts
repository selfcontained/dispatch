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
          : file.endsWith(".ts")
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
  for (const file of await sources(root)) {
    if (file.startsWith(path.join(root, "runners") + path.sep)) continue;
    const source = await readFile(file, "utf8");
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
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
