/** Manifest policy in-process; real archive/metadata proof is pack-release.native.test.ts. */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
const root = path.resolve(import.meta.dirname, "../../..");
const source = readFileSync(path.join(root, "bin/pack-release"), "utf8");
it("pins the default release manifest without requiring local build outputs", () => {
  const literal = source.match(/cat > "\$MANIFEST" <<'LIST'\n([\s\S]*?)\nLIST/);
  expect(literal).not.toBeNull();
  const files = literal![1]!.split("\n");
  expect(files).toEqual(["dist/bun", "README.md", ".env.example", "bin"]);
  expect(files).not.toContain("node_modules");
  expect(files).not.toContain(".env");
  expect(files.some((file) => file.endsWith(".ts"))).toBe(false);
  expect(source).toContain(
    'echo "apps/server/src/db/migrations" >> "$MANIFEST"'
  );
  expect(source).toContain('echo "release-notes/current.md" >> "$MANIFEST"');
});
it("keeps required install/runtime helpers in the selected bin directory", () => {
  const files = readdirSync(path.join(root, "bin"));
  for (const name of [
    "install-dispatch.sh",
    "install-dispatch-runner.sh",
    "dispatch-runner",
    "dispatch-runner.service",
    "dispatch-runner-update@.service",
    "dispatch-runner-trial.service",
    "50-dispatch-trial.conf",
  ])
    expect(files).toContain(name);
});
it("requests archive metadata exclusion in both pack modes", () => {
  expect(source.match(/COPYFILE_DISABLE=1 tar --no-xattrs -czf/g)).toHaveLength(
    2
  );
});
