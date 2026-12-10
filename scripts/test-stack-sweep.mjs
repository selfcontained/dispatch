#!/usr/bin/env node
// Owner labels and a liveness sweep for the per-run Postgres stacks made by
// scripts/e2e-isolated.sh (`dispatch-e2e-<pid>-<epoch>`) and
// scripts/server-tests-isolated.sh (`dispatch-servertest-<pid>-<epoch>`).
//
// Both scripts tear their stack down in an EXIT trap, but CI cancellation
// (scripts/run-owned.mjs) and agent teardown SIGKILL the whole owned tree, so
// the trap never runs and the stack (container, volume, network) survives.
// Enough survivors exhaust Docker's network address pool. A run therefore
// sweeps at startup, removing only projects whose owning run is provably
// gone. There is no age threshold: a run that is still alive is never touched,
// however old, and nothing outside the two prefixes is ever considered.
//
//   node scripts/test-stack-sweep.mjs start --owner-pid <pid> --compose-file <f>...
//       Sweep, then print this run's owner label for DISPATCH_TEST_STACK_OWNER.
//       Sweep problems are warnings on stderr; the exit code stays 0.
//   node scripts/test-stack-sweep.mjs sweep --compose-file <f>... [--dry-run]
import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const OWNER_LABEL = "dev.dispatch.test-owner";
const PROJECT_LABEL = "com.docker.compose.project";
const PROJECT_NAME = /^dispatch-(e2e|servertest)-([1-9][0-9]*)-([1-9][0-9]*)$/;
// Process start times derive from clock ticks; the name's epoch comes from
// `date +%s` taken after the owner started. Allow for rounding only.
const START_SLACK_SECONDS = 2;

/** Parses a project name this sweep owns, or null for any other project. */
export function parseProjectName(name) {
  const match = PROJECT_NAME.exec(name);
  if (!match) return null;
  return { kind: match[1], pid: Number(match[2]), epoch: Number(match[3]) };
}

export function formatOwnerLabel(owner) {
  return [
    "v1",
    owner.host,
    owner.boot,
    owner.pidNs,
    String(owner.pid),
    String(owner.start ?? ""),
  ]
    .map((part) => encodeURIComponent(part))
    .join("|");
}

export function parseOwnerLabel(value) {
  const parts = value.split("|").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return null;
    }
  });
  if (parts.length !== 6 || parts[0] !== "v1" || parts.includes(null))
    return null;
  const [, host, boot, pidNs, pid, start] = parts;
  if (!/^[1-9][0-9]*$/.test(pid) || !/^([0-9]+)?$/.test(start)) return null;
  return {
    host,
    boot,
    pidNs,
    pid: Number(pid),
    start: start === "" ? null : Number(start),
  };
}

/**
 * Decides one project. Pure: everything about this host comes from `host`.
 *   host.hostname, host.boot, host.pidNs: this machine's identity ("" = unknown)
 *   host.processStart(pid): null when no such process, otherwise its start time
 *     in epoch seconds, or undefined when it runs but the start is unknown.
 * Anything not provably dead is kept.
 */
export function classifyProject(project, host) {
  const parsed = parseProjectName(project.name);
  if (!parsed) return { action: "keep", reason: "not a test project" };
  const labels = [...new Set(project.owners.filter((owner) => owner))];
  if (labels.length > 1)
    return { action: "keep", reason: "conflicting owners" };

  if (labels.length === 0) {
    // Stacks made before owner labels existed: the pid and start epoch in the
    // name are the only evidence.
    return ownerProcessGone(parsed.pid, host, (start) =>
      start > parsed.epoch + START_SLACK_SECONDS ? "pid reused" : null
    );
  }

  const owner = parseOwnerLabel(labels[0]);
  if (!owner) return { action: "keep", reason: "unreadable owner label" };
  if (owner.pid !== parsed.pid)
    return { action: "keep", reason: "owner pid does not match name" };
  if (!owner.host || owner.host !== host.hostname)
    return { action: "keep", reason: "owned by another host" };
  if (owner.boot && host.boot && owner.boot !== host.boot)
    return { action: "remove", reason: "owner was on an earlier boot" };
  if (owner.pidNs !== host.pidNs)
    return { action: "keep", reason: "owned in another pid namespace" };
  return ownerProcessGone(owner.pid, host, (start) =>
    owner.start !== null && Math.abs(start - owner.start) > START_SLACK_SECONDS
      ? "pid reused"
      : null
  );
}

function ownerProcessGone(pid, host, reusedReason) {
  const start = host.processStart(pid);
  if (start === null) return { action: "remove", reason: "owner exited" };
  const reused = start === undefined ? null : reusedReason(start);
  if (reused) return { action: "remove", reason: reused };
  return { action: "keep", reason: "owner alive" };
}

/** Groups `project<TAB>owner` rows from containers, volumes and networks. */
export function collectProjects(rows) {
  const byName = new Map();
  for (const row of rows) {
    if (!row.trim()) continue;
    const [name, owner = ""] = row.split("\t");
    if (!parseProjectName(name)) continue;
    if (!byName.has(name)) byName.set(name, { name, owners: [] });
    byName.get(name).owners.push(owner.trim());
  }
  return [...byName.values()];
}

/** The projects a sweep would remove, with why each was chosen. */
export function selectStale(projects, host) {
  return projects
    .map((project) => ({ ...project, ...classifyProject(project, host) }))
    .filter((project) => project.action === "remove");
}

// ---- This host -------------------------------------------------------------

function readText(file) {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function run(command, args) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LC_ALL: "C" },
  });
}

function bootId() {
  if (process.platform === "linux")
    return readText("/proc/sys/kernel/random/boot_id");
  if (process.platform === "darwin") {
    try {
      return run("sysctl", ["-n", "kern.bootsessionuuid"]).trim();
    } catch {
      return "";
    }
  }
  return "";
}

function pidNamespace() {
  if (process.platform !== "linux") return "";
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return "";
  }
}

let linuxClock;
function linuxClockBase() {
  if (linuxClock) return linuxClock;
  const btime = /^btime\s+(\d+)$/m.exec(readText("/proc/stat"));
  let ticks = 100;
  try {
    ticks = Number(run("getconf", ["CLK_TCK"]).trim()) || 100;
  } catch {
    // 100 is the Linux userspace USER_HZ on every supported architecture.
  }
  linuxClock = { btime: btime ? Number(btime[1]) : null, ticks };
  return linuxClock;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** null: not running. undefined: running, start unknown. */
export function processStart(pid) {
  if (!alive(pid)) return null;
  if (process.platform === "linux") {
    const stat = readText(`/proc/${pid}/stat`);
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // Field 22 (starttime) is index 19 once pid and comm are dropped.
    const ticks = Number(afterComm[19]);
    const { btime, ticks: hz } = linuxClockBase();
    if (!stat || !Number.isFinite(ticks) || btime === null) return undefined;
    return btime + Math.floor(ticks / hz);
  }
  try {
    const started = Date.parse(run("ps", ["-o", "lstart=", "-p", String(pid)]));
    return Number.isFinite(started) ? Math.floor(started / 1000) : undefined;
  } catch {
    return alive(pid) ? undefined : null;
  }
}

export function thisHost() {
  return {
    hostname: os.hostname(),
    boot: bootId(),
    pidNs: pidNamespace(),
    processStart,
  };
}

// ---- Docker ----------------------------------------------------------------

function listRows(docker) {
  const format = `{{.Label "${PROJECT_LABEL}"}}\t{{.Label "${OWNER_LABEL}"}}`;
  const filter = ["--filter", `label=${PROJECT_LABEL}`, "--format", format];
  return [
    ["ps", "-a", ...filter],
    ["volume", "ls", ...filter],
    ["network", "ls", ...filter],
  ].flatMap((args) => run(docker, args).split("\n"));
}

function sweep({ composeCommand, composeFiles, dryRun, log }) {
  const docker = process.env.DISPATCH_TEST_STACK_DOCKER || "docker";
  const stale = selectStale(collectProjects(listRows(docker)), thisHost());
  const [composeBin, ...composeArgs] = composeCommand;
  for (const project of stale) {
    log(
      `==> ${dryRun ? "Would remove" : "Removing"} stale test stack ${project.name} (${project.reason})`
    );
    if (dryRun) continue;
    try {
      run(composeBin, [
        ...composeArgs,
        "-p",
        project.name,
        ...composeFiles.flatMap((file) => ["-f", file]),
        "down",
        "-v",
        "--remove-orphans",
      ]);
    } catch (error) {
      // A concurrent run may have swept it first; the next run retries.
      log(
        `Warning: could not remove ${project.name}: ${String(error.stderr || error.message).trim()}`
      );
    }
  }
  return stale;
}

function parseArgs(argv) {
  const args = { composeFiles: [], composeCommand: ["docker", "compose"] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
      return argv[++i];
    };
    if (flag === "--owner-pid") args.ownerPid = Number(value());
    else if (flag === "--compose-file") args.composeFiles.push(value());
    else if (flag === "--compose-command")
      args.composeCommand = value().split(" ").filter(Boolean);
    else if (flag === "--dry-run") args.dryRun = true;
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (args.composeFiles.length === 0)
    throw new Error("At least one --compose-file is required");
  return args;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command !== "start" && command !== "sweep") {
    console.error(
      "Usage: test-stack-sweep.mjs start --owner-pid <pid> --compose-file <f>... | sweep --compose-file <f>... [--dry-run]"
    );
    return 2;
  }
  const args = parseArgs(rest);
  if (
    command === "start" &&
    (!Number.isInteger(args.ownerPid) || args.ownerPid <= 0)
  )
    throw new Error("start needs --owner-pid");
  const log = (line) => console.error(line);
  try {
    sweep({ ...args, log });
  } catch (error) {
    // Never block a run on housekeeping: no Docker, a daemon hiccup, or a
    // listing that changed underneath us leaves the next run to retry.
    log(
      `Warning: stale test stack sweep skipped: ${String(error.stderr || error.message).trim()}`
    );
  }
  if (command === "start") {
    const host = thisHost();
    const start = processStart(args.ownerPid);
    process.stdout.write(
      `${formatOwnerLabel({
        host: host.hostname,
        boot: host.boot,
        pidNs: host.pidNs,
        pid: args.ownerPid,
        start: typeof start === "number" ? start : null,
      })}\n`
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = main(process.argv.slice(2));
}
