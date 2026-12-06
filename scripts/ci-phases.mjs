import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const phases = [
  [
    "playwright-policy",
    [
      "node",
      "--test",
      "scripts/playwright-policy.test.mjs",
      "scripts/ci-phases.test.mjs",
    ],
  ],
  ...["format", "check", "lint:web", "build", "test", "test:e2e"].map(
    (name) => [name, ["pnpm", "run", name]]
  ),
];

export function budgetReport(rows, startedAt, now) {
  const lines = rows.flatMap(({ name, start, end, lanes }) => {
    const entry = [`${name}: ${((end - start) / 1000).toFixed(1)}s`];
    if (Array.isArray(lanes)) {
      for (const lane of lanes)
        entry.push(
          `  ${lane.name}: ${((lane.end - lane.start) / 1000).toFixed(1)}s`
        );
    }
    return entry;
  });
  if (rows.length) {
    lines.unshift(`setup: ${((rows[0].start - startedAt) / 1000).toFixed(1)}s`);
    lines.push(
      `after CI phases (artifact smoke/upload/cleanup): ${((now - rows.at(-1).end) / 1000).toFixed(1)}s`
    );
  }
  const elapsed = (now - startedAt) / 1000;
  lines.push(
    `Total observed: ${elapsed.toFixed(1)}s / 300s target (${elapsed > 300 ? "over" : "within"} budget; report only)`
  );
  return lines.join("\n");
}

function readLaneTimings(laneTimingFile) {
  if (!laneTimingFile) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(laneTimingFile, "utf8"));
    return Array.isArray(parsed?.lanes) ? parsed.lanes : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(laneTimingFile, { force: true });
  }
}

function main() {
  const timingFile = process.env.DISPATCH_CI_TIMINGS;
  if (process.argv.includes("--report")) {
    let rows = [];
    try {
      rows = readFileSync(timingFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse);
    } catch {
      console.log(
        "No completed CI phases recorded (setup failure or docs path)."
      );
    }
    const startedAt = Number(process.env.DISPATCH_CI_STARTED_AT) * 1000;
    if (Number.isFinite(startedAt))
      console.log(budgetReport(rows, startedAt, Date.now()));
    else console.log("CI start clock unavailable; elapsed time unknown.");
    return;
  }
  for (const [name, [command, ...args]] of phases) {
    const start = Date.now();
    const env = { ...process.env };
    const laneTimingFile =
      name === "test"
        ? path.join(
            tmpdir(),
            `dispatch-test-lanes-${process.pid}-${start}.json`
          )
        : undefined;
    if (laneTimingFile) env.DISPATCH_TEST_LANES_TIMINGS = laneTimingFile;
    const result = spawnSync(command, args, { stdio: "inherit", env });
    const end = Date.now();
    const lanes = readLaneTimings(laneTimingFile);
    console.log(`CI phase ${name}: ${((end - start) / 1000).toFixed(1)}s`);
    if (lanes) {
      for (const lane of lanes)
        console.log(
          `  CI phase ${name} ${lane.name}: ${((lane.end - lane.start) / 1000).toFixed(1)}s`
        );
    }
    if (timingFile)
      appendFileSync(
        timingFile,
        JSON.stringify({ name, start, end, ...(lanes ? { lanes } : {}) }) + "\n"
      );
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      return;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
