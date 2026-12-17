import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import YAML from "yaml";
import {
  budgetReport,
  phases,
  resolveE2eWorkers,
  runWaves,
  waves,
} from "./ci-phases.mjs";
import SlowTestsReporter from "./test-support/slow-tests-reporter.mjs";

test("CI keeps its existing ordered verification and reports without rerunning", () => {
  assert.deepEqual(
    phases.map(([name]) => name),
    [
      "playwright-policy",
      "format",
      "check",
      "lint:web",
      "build",
      "test",
      "test:e2e",
    ]
  );
  const output = budgetReport(
    [
      {
        name: "test",
        start: 10_000,
        end: 20_000,
        lanes: [
          {
            name: "lane B (keys, runner, parity, web, extension)",
            start: 10_000,
            end: 20_000,
          },
          { name: "lane A (server)", start: 10_000, end: 16_000 },
        ],
      },
    ],
    0,
    310_000
  );
  assert.match(output, /setup: 10.0s/);
  assert.match(output, /test: 10.0s/);
  assert.match(output, /CI phases wall: 10.0s/);
  assert.match(
    output,
    /  lane B \(keys, runner, parity, web, extension\): 10.0s/
  );
  assert.match(output, /  lane A \(server\): 6.0s/);
  assert.match(output, /310.0s \/ 300s target \(over budget; report only\)/);
  assert.match(budgetReport([], 0, 1_000), /1.0s \/ 300s/);
  assert.match(
    budgetReport([{ name: "format", start: 0, end: 2_500 }], 0, 3_000),
    /format: 2.5s/
  );
  const overlapped = budgetReport(
    [
      { name: "format", start: 5_000, end: 25_000 },
      { name: "check", start: 4_000, end: 30_000 },
      { name: "test", start: 30_000, end: 100_000 },
    ],
    0,
    115_000
  );
  assert.match(overlapped, /setup: 4.0s/);
  assert.match(overlapped, /CI phases wall: 96.0s/);
  assert.match(
    overlapped,
    /after CI phases \(artifact smoke\/upload\/cleanup\): 15.0s/
  );
});

test("runWaves overlaps parallel waves, buffers output whole, streams solo waves, and stops on failure", async () => {
  assert.deepEqual(waves.flat().sort(), phases.map(([name]) => name).sort());
  assert.equal(resolveE2eWorkers(16), 2);
  assert.equal(resolveE2eWorkers(8), 2);
  assert.equal(resolveE2eWorkers(4), 1);

  const dir = mkdtempSync(path.join(tmpdir(), "ci-waves-"));
  const eventsFile = path.join(dir, "events.log");
  const timingFile = path.join(dir, "timings.jsonl");
  const makeSink = () => {
    const chunks = [];
    const stream = new PassThrough();
    stream.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
    return { stream, chunks, text: () => chunks.join("") };
  };
  const nodePhase = (name, script) => [name, [process.execPath, "-e", script]];

  try {
    const stdout = makeSink();
    const stderr = makeSink();
    const result = await runWaves({
      phases: [
        nodePhase(
          "a",
          `const fs = require("node:fs");
           fs.appendFileSync(${JSON.stringify(eventsFile)}, "a-start\\n");
           console.log("A-OUT");
           setTimeout(() => fs.appendFileSync(${JSON.stringify(eventsFile)}, "a-end\\n"), 80);`
        ),
        nodePhase(
          "b",
          `const fs = require("node:fs");
           fs.appendFileSync(${JSON.stringify(eventsFile)}, "b-start\\n");
           console.log("B-OUT");
           setTimeout(() => fs.appendFileSync(${JSON.stringify(eventsFile)}, "b-end\\n"), 80);`
        ),
        nodePhase(
          "c",
          `require("node:fs").appendFileSync(${JSON.stringify(eventsFile)}, "c-start\\n");
           console.log("C-FIRST");
           setTimeout(() => console.log("C-SECOND"), 60);`
        ),
      ],
      waves: [["a", "b"], ["c"]],
      env: {},
      stdout: stdout.stream,
      stderr: stderr.stream,
      timingFile,
    });

    assert.equal(result.status, 0);
    const events = readFileSync(eventsFile, "utf8").trim().split("\n");
    assert.ok(
      Math.max(events.indexOf("a-start"), events.indexOf("b-start")) <
        Math.min(events.indexOf("a-end"), events.indexOf("b-end")),
      events.join(",")
    );
    assert.ok(
      events.indexOf("c-start") >
        Math.max(events.indexOf("a-end"), events.indexOf("b-end"))
    );
    const out = stdout.text();
    assert.ok(
      out.indexOf("==================== CI phase a ====================") <
        out.indexOf("==================== CI phase b ====================")
    );
    assert.ok(
      stdout.chunks.findIndex((c) => c.includes("C-FIRST")) <
        stdout.chunks.findIndex((c) => c.includes("C-SECOND"))
    );
    const rows = readFileSync(timingFile, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.deepEqual(rows.map((r) => r.name).sort(), ["a", "b", "c"]);
    assert.equal(rows.at(-1).name, "c");

    const failStdout = makeSink();
    const failStderr = makeSink();
    const failed = await runWaves({
      phases: [
        nodePhase("a", `console.error("A-FAIL"); process.exit(4);`),
        nodePhase("b", `console.log("B-OK");`),
        nodePhase("c", `console.log("C-SKIPPED");`),
      ],
      waves: [["a", "b"], ["c"]],
      env: {},
      stdout: failStdout.stream,
      stderr: failStderr.stream,
      timingFile: "",
    });
    assert.equal(failed.status, 4);
    assert.equal(failed.results.map((r) => r.name).includes("c"), false);
    assert.match(failStderr.text(), /A-FAIL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native witnesses stay out of ordinary CI and run at release verification", () => {
  const root = JSON.parse(readFileSync("package.json"));
  assert.doesNotMatch(root.scripts.test, /test:native/);
  assert.doesNotMatch(root.scripts.ci, /test:native/);
  // Four package lanes, the runner-tunnel proof and the preview transport
  // proof (Node, Bun, compiled Bun; passes on Linux). The conformance lanes are
  // on demand until they pass on the Linux release machine: the local lane's
  // terminal.open/interactive scenario failed there (PTY dimensions) while
  // passing on macOS, and an unproven gate must not block releases.
  assert.equal(root.scripts["test:native"].split(" && ").length, 6);
  assert.match(
    root.scripts["test:native"],
    /pnpm run test:runner-tunnel:native && pnpm run test:preview-transport:native$/
  );
  assert.doesNotMatch(
    root.scripts["test:native"],
    /conformance:(local|remote)/
  );
  assert.doesNotMatch(root.scripts.test, /conformance:/);
  assert.doesNotMatch(root.scripts.ci, /conformance:/);
  const tunnelNative = readFileSync(
    "scripts/test-support/runner-tunnel/native.vitest.ts",
    "utf8"
  );
  assert.match(tunnelNative, /maxWorkers: 1/);
  assert.match(tunnelNative, /fileParallelism: false/);
  const transportNative = readFileSync(
    "scripts/test-support/preview-transport/native.vitest.ts",
    "utf8"
  );
  assert.match(transportNative, /maxWorkers: 1/);
  assert.match(transportNative, /fileParallelism: false/);
  for (const pkg of [
    "packages/runner-client",
    "packages/runner",
    "packages/runner-conformance",
    "apps/server",
  ]) {
    assert.match(
      readFileSync(`${pkg}/vitest.config.ts`, "utf8"),
      /\*\*\/\*\.native\.test\.ts/
    );
    assert.match(
      readFileSync(`${pkg}/vitest.native.config.ts`, "utf8"),
      /maxWorkers: 1/
    );
    assert.match(
      readFileSync(`${pkg}/vitest.native.config.ts`, "utf8"),
      /fileParallelism: false/
    );
    assert.match(
      JSON.parse(readFileSync(`${pkg}/package.json`)).scripts["test:native"],
      /--passWithNoTests/
    );
  }
  const ci = YAML.parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  assert.equal(ci.jobs.ci["timeout-minutes"], 15);
  assert.equal(
    ci.jobs.ci.steps.find((s) => s.name === "Report CI time budget").if,
    "always()"
  );
  assert.ok(
    !ci.jobs.ci.steps.some((s) => /test:native|conformance:/.test(s.run ?? ""))
  );
  const release = YAML.parse(
    readFileSync(".github/workflows/release.yml", "utf8")
  );
  assert.deepEqual(release.jobs["verify-release"]["runs-on"], [
    "self-hosted",
    "Linux",
  ]);
  assert.match(
    release.jobs["verify-release"].steps.find(
      (s) => s.name === "Start Postgres"
    ).run,
    /docker run/
  );
  assert.match(
    release.jobs["verify-release"].steps.find(
      (s) => s.name === "Native runner smoke"
    ).run,
    /pnpm run test:native/
  );
});

test("every workflow Postgres is labelled per runner install and replaces its leftovers", () => {
  let checked = 0;
  for (const file of readdirSync(".github/workflows").filter((f) =>
    f.endsWith(".yml")
  )) {
    const workflow = YAML.parse(
      readFileSync(`.github/workflows/${file}`, "utf8")
    );
    for (const job of Object.values(workflow.jobs ?? {}))
      for (const step of job.steps ?? []) {
        const run = step.run ?? "";
        if (!/docker run/.test(run) || !/postgres:/.test(run)) continue;
        checked++;
        const where = `${file}: ${step.name}`;
        const sweep = run.indexOf(
          'docker ps -aq --filter "label=dev.dispatch.ci-runner=$CI_RUNNER_KEY"'
        );
        assert.ok(sweep >= 0 && sweep < run.indexOf("docker run"), where);
        assert.match(
          run,
          /CI_RUNNER_KEY="\$\{RUNNER_NAME:-\}@\$\{RUNNER_TEMP:-\}"/,
          where
        );
        assert.match(run, /docker rm -f -v "\$stale"/, where);
        assert.equal(run.split("docker run").length, 2, `${where}: one start`);
        assert.match(
          run,
          /--label "dev\.dispatch\.ci-runner=\$CI_RUNNER_KEY"/,
          where
        );
      }
  }
  assert.equal(checked, 7);
});

test("slow reporter sorts completed durations and limits output to twenty", (t) => {
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  const reporter = new SlowTestsReporter();
  for (let i = 0; i < 25; i++)
    reporter.onTestCaseResult({
      module: { moduleId: "fixture" },
      fullName: String(i),
      diagnostic: () => ({ duration: i }),
    });
  reporter.onTestRunEnd();
  assert.equal(lines.length, 21);
  assert.match(lines[1], /^24.0ms/);
  assert.match(lines.at(-1), /^5.0ms/);
});
