import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  CHECK_TARGETS,
  resolveConcurrency,
  runChecks,
} from "./check-parallel.mjs";

function makeSink() {
  let text = "";
  const stream = new PassThrough();
  stream.on("data", (chunk) => {
    text += chunk.toString("utf8");
  });
  return { stream, text: () => text };
}

function nodeTarget(name, script) {
  return {
    name,
    command: process.execPath,
    args: ["-e", script],
  };
}

test("CHECK_TARGETS covers every workspace package.json check script without drift", () => {
  const repoRoot = process.cwd();
  const normalizeProject = (cwd, args) => {
    const pIndex = args.indexOf("-p");
    const project = pIndex >= 0 ? args[pIndex + 1] : "tsconfig.json";
    return path.resolve(cwd, project);
  };

  const configuredTscProjects = new Set(
    CHECK_TARGETS.filter((t) => path.basename(t.command) === "tsc").map((t) =>
      normalizeProject(t.cwd, t.args)
    )
  );
  const configuredCommands = new Set(
    CHECK_TARGETS.map((t) => `${t.command} ${(t.args ?? []).join(" ")}`)
  );

  const expectedTscProjects = [];
  for (const parent of ["apps", "packages"]) {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.resolve(repoRoot, parent, entry.name);
      const pkgPath = path.join(pkgDir, "package.json");
      if (!existsSync(pkgPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const checkScript = pkg.scripts?.check;
      if (!checkScript) continue;
      for (const segment of checkScript.split("&&").map((s) => s.trim())) {
        if (segment.startsWith("tsc")) {
          const tokens = segment.split(/\s+/).slice(1);
          expectedTscProjects.push(normalizeProject(pkgDir, tokens));
        } else if (segment.startsWith("astro check")) {
          assert.ok(
            configuredCommands.has("pnpm run check:site"),
            `missing astro check target for ${pkg.name}`
          );
        }
      }
    }
  }

  const rootPkg = JSON.parse(readFileSync("package.json", "utf8"));
  for (const [key, script] of Object.entries(rootPkg.scripts ?? {})) {
    if (!key.startsWith("check:") || !script.startsWith("tsc")) continue;
    const tokens = script.split(/\s+/).slice(1);
    expectedTscProjects.push(normalizeProject(repoRoot, tokens));
  }

  assert.equal(expectedTscProjects.length, 18);
  for (const project of expectedTscProjects) {
    assert.ok(
      configuredTscProjects.has(project),
      `workspace check project missing from CHECK_TARGETS: ${path.relative(repoRoot, project)}`
    );
  }
  assert.equal(CHECK_TARGETS.length, 19);
  assert.equal(resolveConcurrency({}, 16), 4);
  assert.equal(resolveConcurrency({}, 8), 2);
  assert.equal(resolveConcurrency({}, 4), 2);
  assert.equal(resolveConcurrency({ DISPATCH_CHECK_CONCURRENCY: "3" }, 16), 3);
});

test("runChecks overlaps targets within concurrency cap and buffers output in order", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "check-parallel-"));
  const eventsFile = path.join(dir, "events.log");
  try {
    const stdout = makeSink();
    const stderr = makeSink();
    const targets = [
      nodeTarget(
        "first",
        `const fs = require("node:fs");
         fs.appendFileSync(${JSON.stringify(eventsFile)}, "first-start\\n");
         console.log("FIRST-OUT");
         setTimeout(() => fs.appendFileSync(${JSON.stringify(eventsFile)}, "first-end\\n"), 80);`
      ),
      nodeTarget(
        "second",
        `const fs = require("node:fs");
         fs.appendFileSync(${JSON.stringify(eventsFile)}, "second-start\\n");
         console.log("SECOND-OUT");
         setTimeout(() => fs.appendFileSync(${JSON.stringify(eventsFile)}, "second-end\\n"), 80);`
      ),
    ];

    const result = await runChecks({
      targets,
      prepareStep: null,
      concurrency: 2,
      env: {},
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(result.status, 0);
    const events = readFileSync(eventsFile, "utf8").trim().split("\n");
    assert.ok(
      Math.max(events.indexOf("first-start"), events.indexOf("second-start")) <
        Math.min(events.indexOf("first-end"), events.indexOf("second-end")),
      events.join(",")
    );
    const out = stdout.text();
    assert.ok(out.indexOf("FIRST-OUT") < out.indexOf("SECOND-OUT"), out);
    assert.match(out, /Typecheck \(2\/2 targets, concurrency 2\): all passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runChecks reports failing target output and exits non-zero", async () => {
  const stdout = makeSink();
  const stderr = makeSink();
  const result = await runChecks({
    targets: [
      nodeTarget("ok", `console.log("OK-OUT");`),
      nodeTarget("bad", `console.error("BAD-ERR"); process.exit(2);`),
    ],
    prepareStep: null,
    concurrency: 2,
    env: {},
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

  assert.equal(result.status, 2);
  assert.match(stdout.text(), /1 failed/);
  assert.match(stderr.text(), /BAD-ERR/);
});

test("runChecks defers @dispatch/site until marker file appears", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "check-parallel-defer-"));
  const marker = path.join(dir, "build-done");
  const eventsFile = path.join(dir, "events.log");
  try {
    const stdout = makeSink();
    const stderr = makeSink();
    const timer = setTimeout(() => {
      writeFileSync(eventsFile, "marker-written\n", { flag: "a" });
      writeFileSync(marker, "done\n", "utf8");
    }, 120);
    try {
      const result = await runChecks({
        targets: [
          nodeTarget(
            "@dispatch/web",
            `require("node:fs").appendFileSync(${JSON.stringify(eventsFile)}, "web-ran\\n");`
          ),
          nodeTarget(
            "@dispatch/site",
            `require("node:fs").appendFileSync(${JSON.stringify(eventsFile)}, "site-ran\\n");`
          ),
        ],
        prepareStep: null,
        deferSiteUntil: marker,
        concurrency: 2,
        env: {},
        stdout: stdout.stream,
        stderr: stderr.stream,
      });
      assert.equal(result.status, 0);
      const events = readFileSync(eventsFile, "utf8").trim().split("\n");
      assert.ok(events.indexOf("web-ran") < events.indexOf("marker-written"));
      assert.ok(events.indexOf("marker-written") < events.indexOf("site-ran"));
    } finally {
      clearTimeout(timer);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
