import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("CHECK_TARGETS covers all 19 workspace and test typecheck projects", () => {
  const names = CHECK_TARGETS.map((target) => target.name);
  assert.equal(names.length, 19);
  for (const expected of [
    "@dispatch/runner-utils",
    "@dispatch/runner-protocol",
    "@dispatch/runner-protocol (portable)",
    "@dispatch/runner-protocol (test)",
    "@dispatch/runner-client",
    "@dispatch/runner-client (test)",
    "@dispatch/runner",
    "@dispatch/runner (test)",
    "@dispatch/runner-conformance",
    "@dispatch/runner-conformance (test)",
    "@dispatch/shared",
    "@dispatch/runner-host",
    "@dispatch/runner-host (test)",
    "@dispatch/server",
    "@dispatch/server (test-support)",
    "@dispatch/web",
    "@dispatch/site",
    "@dispatch/browser-extension",
    "runner-tunnel",
  ]) {
    assert.ok(names.includes(expected), `missing check target: ${expected}`);
  }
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
