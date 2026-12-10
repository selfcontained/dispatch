import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  DEFAULT_LANES,
  resolveLaneWorkerCaps,
  runLanes,
} from "./test-lanes.mjs";

function makeSink() {
  let text = "";
  const stream = new PassThrough();
  stream.on("data", (chunk) => {
    text += chunk.toString("utf8");
  });
  return { stream, text: () => text };
}

function nodeStep(name, script) {
  return { name, command: process.execPath, args: ["-e", script] };
}

function alive(pid) {
  try {
    const state = execFileSync("ps", ["-p", String(pid), "-o", "stat="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return !state.trim().startsWith("Z");
  } catch {
    return false;
  }
}

async function gone(pid) {
  for (let i = 0; i < 100 && alive(pid); i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(pid), false, `owned PID ${pid} survived`);
}

function killPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

test("DEFAULT_LANES partitions server into lane A, web into lane B, and other groups in order into lane C", () => {
  assert.deepEqual(
    DEFAULT_LANES.map((lane) => ({
      id: lane.id,
      steps: lane.commands.map((c) => c.name),
    })),
    [
      {
        id: "laneC",
        steps: [
          "runner-tunnel",
          "runner-update-keys",
          "runner-protocol",
          "runner-client",
          "runner",
          "runner-conformance",
          "runner-host",
          "local-parity",
          "browser-extension",
        ],
      },
      {
        id: "laneB",
        steps: ["web"],
      },
      {
        id: "laneA",
        steps: ["server"],
      },
    ]
  );
  assert.deepEqual(resolveLaneWorkerCaps(16), {
    server: 5,
    runner: 2,
  });
  assert.deepEqual(resolveLaneWorkerCaps(8), { server: 3, runner: 1 });
  assert.deepEqual(resolveLaneWorkerCaps(4), { server: 3, runner: 1 });

  // pnpm 9 forwards `--` literally to scripts, causing Vitest to ignore flags
  // after it. Verify no lane step injects `--` and worker caps reach Vitest.
  for (const lane of DEFAULT_LANES) {
    for (const step of lane.commands) {
      assert.equal(
        (step.args ?? []).includes("--"),
        false,
        `${step.name} args must not contain --`
      );
      assert.equal(
        (step.concurrentArgs ?? []).includes("--"),
        false,
        `${step.name} concurrentArgs must not contain --`
      );
    }
  }
  const serverStep = DEFAULT_LANES.find((l) => l.id === "laneA").commands[0];
  assert.match(serverStep.concurrentArgs?.[0] ?? "", /^--maxWorkers=\d+$/);
  const webStep = DEFAULT_LANES.find((l) => l.id === "laneB").commands[0];
  assert.equal(webStep.concurrentArgs, undefined);

  // Guard against drift between package.json's test:runner-packages and laneC.
  const rootPkg = JSON.parse(readFileSync("package.json", "utf8"));
  const runnerPkgFilters = [
    ...rootPkg.scripts["test:runner-packages"].matchAll(
      /--filter\s+(\S+)\s+test/g
    ),
  ].map((m) => m[1]);
  const laneCFilters = DEFAULT_LANES.find((l) => l.id === "laneC")
    .commands.filter((c) => c.args?.[0] === "--filter")
    .map((c) => c.args[1]);
  for (const pkg of runnerPkgFilters) {
    assert.ok(
      laneCFilters.includes(pkg),
      `test:runner-packages entry ${pkg} missing from laneC`
    );
  }
  const laneCRunnerOrder = laneCFilters.filter((pkg) =>
    runnerPkgFilters.includes(pkg)
  );
  assert.deepEqual(laneCRunnerOrder, runnerPkgFilters);
});

test("both lanes run concurrently, pass, record timings, and print lane B then lane A without interleaving", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "test-lanes-pass-"));
  const timingFile = path.join(dir, "timings.json");
  const eventsFile = path.join(dir, "events.log");
  try {
    const stdout = makeSink();
    const stderr = makeSink();
    const lanes = [
      {
        id: "laneB",
        name: "lane B",
        commands: [
          nodeStep(
            "b1",
            `const fs = require("node:fs");
             fs.appendFileSync(${JSON.stringify(eventsFile)}, "b1-start\\n");
             for (let i = 0; i < 3; i++) console.log("B1:" + i);
             setTimeout(() => { console.error("B1-err"); fs.appendFileSync(${JSON.stringify(eventsFile)}, "b1-end\\n"); }, 80);`
          ),
          nodeStep("b2", `console.log("B2:done");`),
        ],
      },
      {
        id: "laneA",
        name: "lane A",
        commands: [
          nodeStep(
            "a1",
            `const fs = require("node:fs");
             fs.appendFileSync(${JSON.stringify(eventsFile)}, "a1-start\\n");
             for (let i = 0; i < 3; i++) console.log("A1:" + i);
             setTimeout(() => { console.error("A1-err"); fs.appendFileSync(${JSON.stringify(eventsFile)}, "a1-end\\n"); }, 80);`
          ),
        ],
      },
    ];

    const result = await runLanes({
      lanes,
      env: {},
      stdout: stdout.stream,
      stderr: stderr.stream,
      timingFile,
    });

    assert.equal(result.status, 0);
    assert.equal(result.results.length, 2);

    // Both started before either finished (overlapping execution).
    const events = readFileSync(eventsFile, "utf8").trim().split("\n");
    const bStart = events.indexOf("b1-start");
    const aStart = events.indexOf("a1-start");
    const bEnd = events.indexOf("b1-end");
    const aEnd = events.indexOf("a1-end");
    assert.ok(
      bStart >= 0 && aStart >= 0 && bEnd >= 0 && aEnd >= 0,
      events.join(",")
    );
    assert.ok(
      Math.max(bStart, aStart) < Math.min(bEnd, aEnd),
      events.join(",")
    );

    // Output is printed whole: lane B before lane A, never interleaved.
    const out = stdout.text();
    const bHeader = out.indexOf(
      "==================== lane B ===================="
    );
    const aHeader = out.indexOf(
      "==================== lane A ===================="
    );
    const b2Done = out.indexOf("B2:done");
    const a1First = out.indexOf("A1:0");
    assert.ok(bHeader >= 0 && aHeader > bHeader, out);
    assert.ok(b2Done > bHeader && b2Done < aHeader, out);
    assert.ok(a1First > aHeader, out);
    assert.match(
      out,
      /Test lanes: lane B: \d+\.\ds \(pass\); lane A: \d+\.\ds \(pass\); wall: \d+\.\ds/
    );

    const err = stderr.text();
    assert.ok(err.indexOf("B1-err") < err.indexOf("A1-err"), err);

    const timings = JSON.parse(readFileSync(timingFile, "utf8"));
    assert.equal(timings.lanes.length, 2);
    assert.equal(timings.lanes[0].id, "laneB");
    assert.equal(timings.lanes[1].id, "laneA");
    assert.ok(timings.lanes[0].end >= timings.lanes[0].start);
    assert.ok(timings.lanes[1].end >= timings.lanes[1].start);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("when one lane fails, the other lane still completes, exit is non-zero, and output stays ordered", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "test-lanes-fail-"));
  try {
    for (const failingLane of ["laneB", "laneA"]) {
      const slowerDone = path.join(dir, `done-${failingLane}`);
      const skippedFile = path.join(dir, `skipped-${failingLane}`);
      const stdout = makeSink();
      const stderr = makeSink();

      const lanes = [
        {
          id: "laneB",
          name: "lane B",
          commands:
            failingLane === "laneB"
              ? [
                  nodeStep(
                    "b-fail",
                    `console.log("B-failed-out"); console.error("B-failed-err"); process.exit(3);`
                  ),
                  nodeStep(
                    "b-skipped",
                    `require("node:fs").writeFileSync(${JSON.stringify(skippedFile)}, "ran");`
                  ),
                ]
              : [
                  nodeStep(
                    "b-slow",
                    `setTimeout(() => { console.log("B-slow-finished"); require("node:fs").writeFileSync(${JSON.stringify(slowerDone)}, "ok"); }, 120);`
                  ),
                ],
        },
        {
          id: "laneA",
          name: "lane A",
          commands:
            failingLane === "laneA"
              ? [
                  nodeStep(
                    "a-fail",
                    `console.log("A-failed-out"); console.error("A-failed-err"); process.exit(7);`
                  ),
                ]
              : [
                  nodeStep(
                    "a-slow",
                    `setTimeout(() => { console.log("A-slow-finished"); require("node:fs").writeFileSync(${JSON.stringify(slowerDone)}, "ok"); }, 120);`
                  ),
                ],
        },
      ];

      const result = await runLanes({
        lanes,
        env: {},
        stdout: stdout.stream,
        stderr: stderr.stream,
      });

      assert.equal(result.status, failingLane === "laneB" ? 3 : 7);
      assert.ok(
        existsSync(slowerDone),
        `other lane did not complete when ${failingLane} failed`
      );
      assert.ok(
        !existsSync(skippedFile),
        "lane B should stop after failing step"
      );

      const out = stdout.text();
      assert.ok(
        out.indexOf("==================== lane B ====================") <
          out.indexOf("==================== lane A ===================="),
        out
      );
      if (failingLane === "laneB") {
        assert.match(out, /B-failed-out/);
        assert.match(out, /A-slow-finished/);
        assert.match(stderr.text(), /B-failed-err/);
      } else {
        assert.match(out, /B-slow-finished/);
        assert.match(out, /A-failed-out/);
        assert.match(stderr.text(), /A-failed-err/);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DISPATCH_TEST_LANES=1 runs sequentially and stops on first failure", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "test-lanes-seq-"));
  const logFile = path.join(dir, "seq.log");
  try {
    const stdout = makeSink();
    const stderr = makeSink();
    const lanes = [
      {
        id: "laneB",
        name: "lane B",
        commands: [
          nodeStep(
            "b1",
            `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, "b1\\n");`
          ),
          nodeStep(
            "b2-fail",
            `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, "b2\\n"); process.exit(5);`
          ),
        ],
      },
      {
        id: "laneA",
        name: "lane A",
        commands: [
          nodeStep(
            "a1",
            `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, "a1\\n");`
          ),
        ],
      },
    ];

    const result = await runLanes({
      lanes,
      env: { ...process.env, DISPATCH_TEST_LANES: "1" },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(result.status, 5);
    assert.deepEqual(readFileSync(logFile, "utf8").trim().split("\n"), [
      "b1",
      "b2",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "SIGINT/SIGTERM cleans up graceful and detached owned processes across both lanes",
  { skip: process.platform === "win32", timeout: 10000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "test-lanes-sig-"));
    const runnerPath = path.join(dir, "run.mjs");
    const gracefulFile = path.join(dir, "graceful.txt");
    const pidFile = path.join(dir, "detached.pid");
    const sleeper =
      "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 6000)";

    writeFileSync(
      runnerPath,
      `
import { runLanes } from ${JSON.stringify(new URL("./test-lanes.mjs", import.meta.url).href)};
const lanes = [
  {
    id: "laneB",
    name: "lane B",
    commands: [{
      name: "graceful",
      command: process.execPath,
      args: ["-e", ${JSON.stringify(`
        const fs = require("node:fs");
        process.on("SIGTERM", () => {
          setTimeout(() => { fs.writeFileSync(${JSON.stringify(gracefulFile)}, "cleaned"); process.exit(0); }, 80);
        });
        console.log("B-READY");
        setInterval(() => {}, 1000);
      `)}],
    }],
  },
  {
    id: "laneA",
    name: "lane A",
    commands: [{
      name: "detached-child",
      command: process.execPath,
      args: ["-e", ${JSON.stringify(`
        const { spawn } = require("node:child_process");
        const fs = require("node:fs");
        const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(sleeper)}], { detached: true, stdio: "ignore" });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
        grandchild.unref();
        console.log("A-READY");
        setInterval(() => {}, 1000);
      `)}],
    }],
  },
];
const { status } = await runLanes({ lanes, graceMs: 250 });
process.exitCode = status;
`
    );

    let wrapper;
    let grandchildPid;
    try {
      wrapper = spawn(process.execPath, [runnerPath], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Wait until both lanes have spawned and recorded readiness.
      const start = Date.now();
      while (
        (!existsSync(pidFile) || !readFileSync(pidFile, "utf8").trim()) &&
        Date.now() - start < 4000
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      // Also give lane B a moment to install its SIGTERM handler.
      await new Promise((r) => setTimeout(r, 120));
      grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(
        alive(grandchildPid),
        "expected detached grandchild to be running"
      );

      const exited = once(wrapper, "exit");
      wrapper.kill("SIGINT");
      const [code] = await exited;
      assert.equal(code, 130);
      assert.equal(readFileSync(gracefulFile, "utf8"), "cleaned");
      await gone(grandchildPid);
    } finally {
      killPid(grandchildPid);
      if (wrapper && wrapper.exitCode === null) wrapper.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "run-owned.mjs cleans up detached descendants across both lanes on SIGTERM",
  { skip: process.platform === "win32", timeout: 10000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "test-lanes-run-owned-"));
    const runnerPath = path.join(dir, "run.mjs");
    const pidBFile = path.join(dir, "pidB");
    const pidAFile = path.join(dir, "pidA");
    const sleeper =
      "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 6000)";

    const spawner = (pidFile) => `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(sleeper)}], { detached: true, stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      child.unref();
      setInterval(() => {}, 1000);
    `;

    writeFileSync(
      runnerPath,
      `
import { runLanes } from ${JSON.stringify(new URL("./test-lanes.mjs", import.meta.url).href)};
const lanes = [
  { id: "laneB", name: "lane B", commands: [{ name: "b", command: process.execPath, args: ["-e", ${JSON.stringify(spawner(pidBFile))}] }] },
  { id: "laneA", name: "lane A", commands: [{ name: "a", command: process.execPath, args: ["-e", ${JSON.stringify(spawner(pidAFile))}] }] },
];
const { status } = await runLanes({ lanes });
process.exitCode = status;
`
    );

    let ownedWrapper;
    let pidA;
    let pidB;
    try {
      ownedWrapper = spawn(
        process.execPath,
        ["scripts/run-owned.mjs", process.execPath, runnerPath],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      const start = Date.now();
      while (
        (!existsSync(pidAFile) || !existsSync(pidBFile)) &&
        Date.now() - start < 4000
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      pidB = Number(readFileSync(pidBFile, "utf8").trim());
      pidA = Number(readFileSync(pidAFile, "utf8").trim());
      assert.ok(alive(pidB));
      assert.ok(alive(pidA));

      const exited = once(ownedWrapper, "exit");
      ownedWrapper.kill("SIGTERM");
      await exited;
      await gone(pidB);
      await gone(pidA);
    } finally {
      killPid(pidB);
      killPid(pidA);
      if (ownedWrapper && ownedWrapper.exitCode === null)
        ownedWrapper.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
