#!/usr/bin/env node
// Owner labels and a liveness sweep for the per-run Postgres stacks made by
// scripts/e2e-isolated.sh (`dispatch-e2e-<pid>-<epoch>`) and
// scripts/server-tests-isolated.sh (`dispatch-servertest-<pid>-<epoch>`),
// plus `dispatch-dev-test-<pid>-<epoch ms>`: stacks from the full-stack
// apps/server/test/dispatch-dev.test.ts, deleted in 2a261e870 (#1370). No
// current code makes those, so they are never labelled; they are matched only
// so a straggler from an old checkout is still swept once its run is gone.
//
// Both scripts tear their stack down in an EXIT trap, but CI cancellation
// (scripts/run-owned.mjs) and agent teardown SIGKILL the whole owned tree, so
// the trap never runs and the stack (container, volume, network) survives.
// Enough survivors exhaust Docker's network address pool. A run therefore
// sweeps at startup, removing only projects whose owning run is provably
// gone. There is no age threshold: a run that is still alive is never touched,
// however old, and nothing outside these exact name shapes is considered.
// Labelled stacks carry their owner's host, boot, pid namespace and start;
// unlabelled ones (older checkouts) are judged only when this process can see
// every pid the daemon's other clients could have: a local daemon and the host
// pid namespace. Anywhere else they are kept.
//
//   node scripts/test-stack-sweep.mjs start --owner-pid <pid> --compose-file <f>...
//       Sweep, then print this run's owner label for DISPATCH_TEST_STACK_OWNER.
//       Sweep problems are warnings on stderr; the exit code stays 0.
//   node scripts/test-stack-sweep.mjs sweep --compose-file <f>... [--dry-run]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const OWNER_LABEL = "dev.dispatch.test-owner";
const PROJECT_LABEL = "com.docker.compose.project";
const PROJECT_NAME = /^dispatch-(e2e|servertest)-([1-9][0-9]*)-([1-9][0-9]*)$/;
// bin/dispatch-dev projects are `dispatch-dev-<agent id | dev-<name>-<hash>>`;
// only the retired test's `test-<pid>-<13-digit ms>` suffix is matched.
const RETIRED_DEV_TEST_NAME =
  /^dispatch-dev-(test)-([1-9][0-9]*)-([1-9][0-9]{12})$/;
const LABEL_VERSION = "v2";

/** Parses a project name this sweep owns, or null for any other project. */
export function parseProjectName(name) {
  const match = PROJECT_NAME.exec(name) ?? RETIRED_DEV_TEST_NAME.exec(name);
  if (!match) return null;
  return { kind: match[1], pid: Number(match[2]), epoch: Number(match[3]) };
}

export function formatOwnerLabel(owner) {
  return [
    LABEL_VERSION,
    owner.host,
    owner.boot,
    owner.pidNs,
    String(owner.pid),
    owner.start ?? "",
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
  if (parts.length !== 6 || parts[0] !== LABEL_VERSION || parts.includes(null))
    return null;
  const [, host, boot, pidNs, pid, start] = parts;
  if (!/^[1-9][0-9]*$/.test(pid)) return null;
  return { host, boot, pidNs, pid: Number(pid), start: start || null };
}

/**
 * Decides one project. Pure: everything about this host comes from `host`.
 *   host.hostname, host.boot, host.pidNs: this machine's identity ("" = unknown)
 *   host.seesAllOwners: the daemon is local and this process is in the host
 *     pid namespace, so a pid it cannot see is really gone
 *   host.processStart(pid): null when no such process, otherwise an opaque
 *     start token that never changes for the life of the process (never a
 *     wall-clock-derived value), or undefined when it runs but the start is
 *     unknown.
 * Anything not provably dead is kept.
 */
export function classifyProject(project, host) {
  const parsed = parseProjectName(project.name);
  if (!parsed) return { action: "keep", reason: "not a test project" };
  const labels = [...new Set(project.owners.filter((owner) => owner))];
  if (labels.length > 1)
    return { action: "keep", reason: "conflicting owners" };

  if (labels.length === 0) {
    // Stacks made before owner labels existed: only the pid in the name is
    // evidence, and only if this process could see that pid at all. A
    // running pid is kept even if it might be a reused one; that can only
    // leak a stack, never delete a live one.
    if (!host.seesAllOwners)
      return { action: "keep", reason: "unlabelled, owner not observable" };
    return host.processStart(parsed.pid) === null
      ? { action: "remove", reason: "owner exited" }
      : { action: "keep", reason: "owner pid running" };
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
  const start = host.processStart(owner.pid);
  if (start === null) return { action: "remove", reason: "owner exited" };
  // Start tokens (Linux: ticks since boot) are only comparable within one
  // known boot; without that, a running pid is kept.
  const comparable =
    owner.start && start && owner.boot && host.boot === owner.boot;
  if (comparable && start !== owner.start)
    return { action: "remove", reason: "pid reused" };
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

// Every read of this machine goes through `io`, so the Linux and macOS paths
// can both be exercised deterministically from either platform.
export function realIo() {
  return {
    platform: process.platform,
    env: process.env,
    hostname: os.hostname(),
    homedir: os.homedir(),
    readFile(file) {
      try {
        return readFileSync(file, "utf8").trim();
      } catch {
        return "";
      }
    },
    readlink(file) {
      try {
        return readlinkSync(file);
      } catch {
        return "";
      }
    },
    exec(command, args) {
      return execFileSync(command, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        // A fixed locale and zone, so `ps -o lstart=` reads the same in
        // every run whatever the caller's TZ.
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      });
    },
    isAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error.code === "EPERM";
      }
    },
  };
}

function tryExec(io, command, args) {
  try {
    return io.exec(command, args).trim();
  } catch {
    return "";
  }
}

function bootId(io) {
  if (io.platform === "linux")
    return io.readFile("/proc/sys/kernel/random/boot_id");
  // Only the session UUID: it is fixed for the boot and identical on every
  // read. kern.boottime is not a substitute, since it moves when the clock is
  // set, and two ids for one boot would read as "earlier boot". Unknown ("")
  // only ever keeps a stack.
  if (io.platform === "darwin")
    return tryExec(io, "sysctl", ["-n", "kern.bootsessionuuid"]);
  return "";
}

function pidNamespace(io) {
  return io.platform === "linux" ? io.readlink("/proc/self/ns/pid") : "";
}

/**
 * A start token fixed for the life of the process. null: not running.
 * undefined: running, start unknown. Linux uses the raw starttime ticks since
 * boot from /proc (btime would shift with every wall-clock step); macOS uses
 * `ps -o lstart=`, the start time the kernel recorded when the process began.
 */
export function processStartReader(io) {
  return (pid) => {
    if (!io.isAlive(pid)) return null;
    if (io.platform === "linux") {
      const stat = io.readFile(`/proc/${pid}/stat`);
      if (!stat) return io.isAlive(pid) ? undefined : null;
      // Field 22 (starttime) is index 19 once pid and comm are dropped.
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return /^[0-9]+$/.test(ticks ?? "") ? `ticks:${ticks}` : undefined;
    }
    const lstart = tryExec(io, "ps", ["-o", "lstart=", "-p", String(pid)]);
    if (!lstart) return io.isAlive(pid) ? undefined : null;
    const started = Date.parse(`${lstart} UTC`);
    return Number.isFinite(started) ? `lstart:${started / 1000}` : undefined;
  };
}

export const processStart = (pid) => processStartReader(realIo())(pid);

// PROC_PID_INIT_INO: the kernel's fixed inode for the initial pid namespace.
// NSpid in /proc/self/status cannot answer this: it is relative to whichever
// namespace mounted /proc, so a sandbox with its own /proc looks like the host.
const INIT_PID_NAMESPACE = "pid:[4026531836]";

/** True only where a pid this process cannot see really is gone. */
export function inHostPidNamespace(platform, pidNsLink) {
  if (platform === "darwin") return true;
  return platform === "linux" && pidNsLink === INIT_PID_NAMESPACE;
}

function dockerConfigDir(io) {
  return io.env.DOCKER_CONFIG || path.join(io.homedir, ".docker");
}

/** A context's daemon endpoint, from the CLI's own context store. */
function contextEndpoint(io, name) {
  if (name === "default") return "unix://";
  const id = createHash("sha256").update(name).digest("hex");
  try {
    const meta = JSON.parse(
      io.readFile(
        path.join(dockerConfigDir(io), "contexts/meta", id, "meta.json")
      )
    );
    return meta?.Endpoints?.docker?.Host ?? "";
  } catch {
    return "";
  }
}

/**
 * Whether the Docker CLI talks to a daemon on this machine. Docker Desktop
 * and colima select a named context (`desktop-linux`, `colima`) whose endpoint
 * is still a local socket, so the endpoint decides, not the context's name.
 * Every endpoint that could be in effect (DOCKER_HOST, DOCKER_CONTEXT, the
 * config's currentContext) must be a unix socket; anything unreadable counts
 * as remote, which can only keep a stack, never remove one.
 */
export function dockerIsLocal(io) {
  const endpoints = [];
  if (io.env.DOCKER_HOST) endpoints.push(io.env.DOCKER_HOST);
  if (io.env.DOCKER_CONTEXT)
    endpoints.push(contextEndpoint(io, io.env.DOCKER_CONTEXT));
  const config = io.readFile(path.join(dockerConfigDir(io), "config.json"));
  let current = "default";
  try {
    current = (config ? JSON.parse(config).currentContext : "") || "default";
  } catch {
    return false;
  }
  endpoints.push(contextEndpoint(io, current));
  return endpoints.every((endpoint) => endpoint.startsWith("unix://"));
}

export function thisHost(io = realIo()) {
  const pidNs = pidNamespace(io);
  return {
    hostname: io.hostname,
    boot: bootId(io),
    pidNs,
    seesAllOwners: inHostPidNamespace(io.platform, pidNs) && dockerIsLocal(io),
    processStart: processStartReader(io),
  };
}

// ---- Docker ----------------------------------------------------------------

const run = (command, args) => realIo().exec(command, args);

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
    const start = host.processStart(args.ownerPid);
    process.stdout.write(
      `${formatOwnerLabel({
        host: host.hostname,
        boot: host.boot,
        pidNs: host.pidNs,
        pid: args.ownerPid,
        start: typeof start === "string" ? start : null,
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
