/** Actual shell/tar proof uses a tiny isolated build fixture, never ambient dist outputs. */
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
const repo = path.resolve(import.meta.dirname, "../../..");
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture(build: boolean) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pack-release-native-"));
  roots.push(root);
  await cp(path.join(repo, "bin"), path.join(root, "bin"), { recursive: true });
  await writeFile(path.join(root, "package.json"), "{}");
  await writeFile(path.join(root, "README.md"), "release fixture");
  await writeFile(path.join(root, ".env.example"), "EXAMPLE=1\n");
  await writeFile(path.join(root, ".env"), "PRIVATE=must-not-pack\n");
  await mkdir(path.join(root, "node_modules"));
  await writeFile(path.join(root, "node_modules", "ignored"), "not runtime");
  await mkdir(path.join(root, "apps/server/src/db/migrations"), {
    recursive: true,
  });
  await writeFile(
    path.join(root, "apps/server/src/db/migrations/0001.sql"),
    "SELECT 1;"
  );
  await writeFile(
    path.join(root, "apps/server/src/excluded.ts"),
    "source excluded"
  );
  await mkdir(path.join(root, "release-notes"));
  await writeFile(path.join(root, "release-notes/current.md"), "release notes");
  if (build) {
    await mkdir(path.join(root, "dist/bun"), { recursive: true });
    await writeFile(
      path.join(root, "dist/bun/dispatch-bun-fixture"),
      "small compiled fixture"
    );
    await writeFile(
      path.join(root, "dist/bun/SHA256SUMS.txt"),
      "fixture checksum\n"
    );
  }
  return root;
}
it("packs required runtime files without source, dependencies, secrets or xattr headers", async () => {
  const root = await fixture(true),
    output = path.join(root, "release.tar.gz");
  if (process.platform === "darwin")
    execFileSync("xattr", [
      "-w",
      "com.dispatch.fixture",
      "fixture",
      path.join(root, "dist/bun/dispatch-bun-fixture"),
    ]);
  expect(
    execFileSync(path.join(root, "bin/pack-release"), ["--output", output], {
      cwd: root,
      encoding: "utf8",
    })
  ).toContain("packed release artifact");
  const files = execFileSync("tar", ["tzf", output], { encoding: "utf8" })
    .trim()
    .split("\n");
  for (const file of [
    "dist/bun/SHA256SUMS.txt",
    "README.md",
    ".env.example",
    "bin/install-dispatch.sh",
    "bin/install-dispatch-runner.sh",
    "bin/dispatch-runner",
    "bin/dispatch-runner.service",
    "bin/dispatch-runner-update@.service",
    "bin/dispatch-runner-trial.service",
    "bin/50-dispatch-trial.conf",
    "apps/server/src/db/migrations/0001.sql",
    "release-notes/current.md",
  ])
    expect(files).toContain(file);
  expect(
    files.some(
      (file) =>
        file.includes("node_modules") ||
        file === ".env" ||
        (file.endsWith(".ts") && !file.endsWith(".d.ts"))
    )
  ).toBe(false);
  const bytes = gunzipSync(await readFile(output))
    .toString("latin1")
    .replaceAll("\0", "\n");
  expect(bytes).not.toMatch(/^[0-9]+ (LIBARCHIVE|SCHILY)\.xattr\./m);
});
it("refuses a missing build instead of publishing an archive", async () => {
  const root = await fixture(false),
    output = path.join(root, "missing.tar.gz");
  expect(() =>
    execFileSync(path.join(root, "bin/pack-release"), ["--output", output], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    })
  ).toThrow("missing build outputs");
  await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("packs runner maintenance bytes from its build snapshot despite later source drift", async () => {
  const root = await fixture(true);
  const binary = path.join(
    root,
    "dist/runner/dist/bun/dispatch-fixture-bun-linux-x64"
  );
  await mkdir(path.dirname(binary), { recursive: true });
  await writeFile(binary, "compiled runner fixture");
  await writeFile(path.join(root, "dist/bun/BUILD_IDENTITY.json"), "{}");
  await mkdir(binary + ".tools/bin", { recursive: true });
  for (const name of ["install-dispatch-runner.sh", "dispatch-runner"]) {
    const bytes = await readFile(path.join(root, "bin", name));
    await writeFile(path.join(binary + ".tools/bin", name), bytes, {
      mode: 0o755,
    });
    await writeFile(path.join(root, "bin", name), "later checkout bytes");
  }
  const output = path.join(root, "runner.tar.gz");
  execFileSync(
    path.join(root, "bin/pack-release"),
    ["--runner-arch", "x64", "--output", output],
    { cwd: root }
  );
  for (const name of ["install-dispatch-runner.sh", "dispatch-runner"]) {
    expect(execFileSync("tar", ["xOzf", output, "bin/" + name])).toEqual(
      await readFile(path.join(binary + ".tools/bin", name))
    );
  }
});

it("refuses runner packaging without the build's embedded maintenance snapshot", async () => {
  const root = await fixture(true);
  await mkdir(path.join(root, "dist/runner/dist/bun"), { recursive: true });
  await writeFile(
    path.join(root, "dist/runner/dist/bun/dispatch-fixture-bun-linux-x64"),
    "runner"
  );
  await writeFile(path.join(root, "dist/bun/BUILD_IDENTITY.json"), "{}");
  expect(() =>
    execFileSync(
      path.join(root, "bin/pack-release"),
      ["--runner-arch", "x64"],
      { cwd: root }
    )
  ).toThrow("missing embedded maintenance snapshot");
});
