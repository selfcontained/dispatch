/*
 * Who owns a loopback socket, read from the operating system. A port grant
 * is only for a listener held by the requesting session's processes, and
 * the connected peer must be that same process (pid and kernel start time)
 * when the stream opens. Every answer that cannot be read is `null`, which
 * callers refuse: this module never guesses.
 *
 * Linux reads `/proc/net/tcp*` for socket inodes, `/proc/<pid>/fd` for
 * their holders, `/proc/<pid>/stat` for parentage and start time, and
 * `/proc/<pid>/environ` for the session's inherited ownership marker. macOS
 * uses `lsof` and `ps`. Other platforms verify nothing.
 */
import { execFile } from "node:child_process";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

export type ProcessLease = { pid: number; startTime: string };

/** A session's process tree: its host roots and its inherited marker. */
export type SessionProcesses = { roots: number[]; marker?: string };

/** The caller's end of a connected socket, as `net.Socket` reports it. */
export type SocketTuple = {
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  remotePort: number;
};

/** The injectable seam: tests script races; platforms read the kernel. */
export interface PortOwnership {
  /**
   * Processes holding a socket listening for `host:port`; null if unreadable.
   * When the `likely` process holds it, the answer may be just that process.
   */
  listeners(
    host: string,
    port: number,
    likely?: ProcessLease
  ): Promise<ProcessLease[] | null>;
  /**
   * Processes holding the accepted end of this connection. Empty while the
   * listener has not accepted it yet; null when it cannot be read. When the
   * `likely` process holds it, the answer may be just that process.
   */
  peers(
    connection: SocketTuple,
    likely?: ProcessLease
  ): Promise<ProcessLease[] | null>;
  /** Whether this exact process (pid and start time) is in the session. */
  inSession(lease: ProcessLease, session: SessionProcesses): Promise<boolean>;
}

export const sameLease = (a: ProcessLease, b: ProcessLease) =>
  a.pid === b.pid && a.startTime === b.startTime;

/** Strip an IPv4-mapped prefix so both families compare as one literal. */
export function plainAddress(address: string): string {
  const lower = address.toLowerCase();
  return lower.startsWith("::ffff:") && lower.includes(".")
    ? lower.slice(7)
    : lower;
}

/** Whether a listener bound to `bound` accepts connections for `target`. */
export function listenerCovers(bound: string, target: string): boolean {
  const address = plainAddress(bound);
  if (address === target) return true;
  // IPv4 any covers IPv4 loopback; IPv6 any is dual-stack unless V6ONLY.
  if (address === "0.0.0.0") return target.includes(".");
  return address === "::";
}

// ---------------------------------------------------------------------------
// Linux
// ---------------------------------------------------------------------------

type NetRow = {
  local: { address: string; port: number };
  remote: { address: string; port: number };
  state: string;
  inode: number;
};

function hexV4(hex: string): string {
  const value = parseInt(hex, 16);
  // /proc prints the address in host (little-endian) byte order.
  return [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, value >>> 24]
    .map(String)
    .join(".");
}

function hexV6(hex: string): string {
  const bytes: number[] = [];
  for (let word = 0; word < 4; word++) {
    const chunk = hex.slice(word * 8, word * 8 + 8);
    for (let index = 3; index >= 0; index--)
      bytes.push(parseInt(chunk.slice(index * 2, index * 2 + 2), 16));
  }
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2)
    groups.push(((bytes[index]! << 8) | bytes[index + 1]!).toString(16));
  const full = groups.join(":");
  if (/^0:0:0:0:0:ffff:/.test(full))
    return `::ffff:${bytes.slice(12).join(".")}`;
  try {
    return new URL(`http://[${full}]/`).hostname.slice(1, -1);
  } catch {
    return full;
  }
}

/** Parse one `/proc/net/tcp` or `tcp6` table. */
export function parseNetTable(text: string, v6: boolean): NetRow[] {
  const rows: NetRow[] = [];
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    const [localHex, localPort] = fields[1]!.split(":");
    const [remoteHex, remotePort] = fields[2]!.split(":");
    if (!localHex || !localPort || !remoteHex || !remotePort) continue;
    const decode = v6 ? hexV6 : hexV4;
    rows.push({
      local: { address: decode(localHex), port: parseInt(localPort, 16) },
      remote: { address: decode(remoteHex), port: parseInt(remotePort, 16) },
      state: fields[3]!,
      inode: Number(fields[9]),
    });
  }
  return rows;
}

const LISTEN = "0A";

/** The kernel start time of `pid` (clock ticks since boot) and its parent. */
export async function procStat(
  pid: number,
  root = "/proc"
): Promise<{ startTime: string; parent: number } | null> {
  let text: string;
  try {
    text = await readFile(join(root, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  // The command name is parenthesized and may itself contain ") ".
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const parent = Number(fields[1]);
  const startTime = fields[19];
  if (!startTime || !Number.isSafeInteger(parent)) return null;
  return { startTime, parent };
}

/**
 * Reads `/proc` as the workload account. A runner running as root inside a
 * container usually lacks CAP_SYS_PTRACE, so root cannot read another
 * UID's `/proc/<pid>/fd` or `environ`; the workload itself can.
 */
export type ProcWorkloadReader = {
  uid: number;
  /** Run a command as the workload; rejects like `execFile` (code, stdout). */
  run(bin: string, args: string[]): Promise<string>;
};

const denied = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
};

/** `ls -l` over fd directories: socket links per pid. */
export function parseFdListing(
  listing: string,
  dirs: readonly string[]
): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const pidOf = (dir: string) => Number(/\/(\d+)\/fd\/?$/.exec(dir)?.[1]);
  // With one directory ls prints no "<dir>:" header.
  let current = dirs.length === 1 ? pidOf(dirs[0]!) : NaN;
  for (const line of listing.split("\n")) {
    const header = /^(.*\/\d+\/fd):$/.exec(line);
    if (header) {
      current = pidOf(header[1]!);
      continue;
    }
    const link = / -> (socket:\[\d+\])$/.exec(line);
    if (!link || !Number.isSafeInteger(current)) continue;
    const links = out.get(current) ?? [];
    links.push(link[1]!);
    out.set(current, links);
  }
  return out;
}

export function procOwnership(
  root = "/proc",
  workload?: ProcWorkloadReader
): PortOwnership {
  const asWorkload = async (bin: string, args: string[]) =>
    workload!
      .run(bin, args)
      .catch((error: { code?: unknown; stdout?: unknown }) => {
        // Partial output is still an answer: entries can vanish mid-read.
        if (error.code === 1 || error.code === 2)
          return String(error.stdout ?? "");
        throw error;
      });
  /** Workload-owned pids whose fd directory root may not read. */
  const workloadPids = async (pids: string[]) => {
    if (!workload) return [];
    const owned: string[] = [];
    await Promise.all(
      pids.map(async (pid) => {
        const info = await stat(join(root, pid)).catch(() => null);
        if (info?.uid === workload.uid) owned.push(pid);
      })
    );
    return owned;
  };
  const tables = async (): Promise<NetRow[] | null> => {
    try {
      const v4 = await readFile(join(root, "net/tcp"), "utf8");
      const v6 = await readFile(join(root, "net/tcp6"), "utf8").catch(() => "");
      return [...parseNetTable(v4, false), ...parseNetTable(v6, true)];
    } catch {
      return null;
    }
  };
  /** Whether one process holds one of these links; "denied" if unreadable. */
  const holds = async (
    name: string,
    links: Set<string>
  ): Promise<boolean | "denied"> => {
    const fdDir = join(root, name, "fd");
    let fds: string[];
    try {
      fds = await readdir(fdDir);
    } catch (error) {
      return denied(error) ? "denied" : false;
    }
    for (const fd of fds) {
      // In a container root may list the directory yet not read links.
      try {
        if (links.has(await readlink(join(fdDir, fd)))) return true;
      } catch (error) {
        if (denied(error)) return "denied";
      }
    }
    return false;
  };
  /**
   * Read fd directories as the workload: pids holding one of these links.
   * Null when a read fails (timeout, output cap, spawn), so callers fail closed.
   */
  const workloadHolders = async (
    names: string[],
    links: Set<string>
  ): Promise<number[] | null> => {
    const out: number[] = [];
    const retry = await workloadPids(names);
    for (let offset = 0; offset < retry.length; offset += 128) {
      const dirs = retry
        .slice(offset, offset + 128)
        .map((pid) => join(root, pid, "fd"));
      let text: string;
      try {
        text = await asWorkload("/bin/ls", ["-l", "--", ...dirs]);
      } catch {
        return null;
      }
      const listing = parseFdListing(text, dirs);
      for (const [pid, held] of listing)
        if (held.some((link) => links.has(link))) out.push(pid);
    }
    return out;
  };
  /**
   * Every process holding one of these socket inodes, with its lease. When
   * `likely` holds one, it alone is returned: a full scan reads every fd on
   * the machine, which costs seconds beside fd-heavy processes.
   */
  const holders = async (
    inodes: Set<number>,
    likely?: ProcessLease
  ): Promise<ProcessLease[] | null> => {
    const links = new Set([...inodes].map((inode) => `socket:[${inode}]`));
    if (likely) {
      const name = String(likely.pid);
      let held = await holds(name, links);
      // An unreadable hint falls through to the full scan, which decides.
      if (held === "denied")
        held = Boolean((await workloadHolders([name], links))?.length);
      if (
        held &&
        (await procStat(likely.pid, root))?.startTime === likely.startTime
      )
        return [likely];
    }
    const pids = (await readdir(root).catch(() => [] as string[])).filter(
      (name) => /^\d+$/.test(name)
    );
    const found: ProcessLease[] = [];
    const unreadable: string[] = [];
    const add = async (pid: number) => {
      const stat = await procStat(pid, root);
      if (stat) found.push({ pid, startTime: stat.startTime });
    };
    await Promise.all(
      pids.map(async (name) => {
        const held = await holds(name, links);
        if (held === "denied") unreadable.push(name);
        else if (held) await add(Number(name));
      })
    );
    const theirs = await workloadHolders(unreadable, links);
    if (!theirs) return null;
    for (const pid of theirs) await add(pid);
    return found.sort((a, b) => a.pid - b.pid);
  };
  return {
    async listeners(host, port, likely) {
      const rows = await tables();
      if (!rows) return null;
      const inodes = new Set(
        rows
          .filter(
            (row) =>
              row.state === LISTEN &&
              row.local.port === port &&
              row.inode > 0 &&
              listenerCovers(row.local.address, host)
          )
          .map((row) => row.inode)
      );
      return inodes.size ? holders(inodes, likely) : [];
    },
    async peers(connection, likely) {
      const rows = await tables();
      if (!rows) return null;
      const local = plainAddress(connection.localAddress);
      const remote = plainAddress(connection.remoteAddress);
      // The listener's accepted socket: its local end is our remote end.
      const inodes = new Set(
        rows
          .filter(
            (row) =>
              // Established, or already half-closed by a quick listener.
              row.state !== LISTEN &&
              row.inode > 0 &&
              row.local.port === connection.remotePort &&
              row.remote.port === connection.localPort &&
              plainAddress(row.local.address) === remote &&
              plainAddress(row.remote.address) === local
          )
          .map((row) => row.inode)
      );
      return inodes.size ? holders(inodes, likely) : [];
    },
    async inSession(lease, session) {
      const own = await procStat(lease.pid, root);
      if (!own || own.startTime !== lease.startTime) return false;
      const roots = new Set(session.roots);
      let pid = lease.pid;
      let parent = own.parent;
      for (let depth = 0; depth < 512; depth++) {
        if (roots.has(pid)) return true;
        if (parent <= 1) break;
        pid = parent;
        const next = await procStat(pid, root);
        if (!next) break;
        parent = next.parent;
      }
      if (!session.marker) return false;
      const file = join(root, String(lease.pid), "environ");
      let environ: string;
      try {
        environ = await readFile(file, "utf8");
      } catch (error) {
        if (!denied(error) || !(await workloadPids([String(lease.pid)])).length)
          return false;
        try {
          environ = await asWorkload("/bin/cat", ["--", file]);
        } catch {
          return false;
        }
        // The pid may have been recycled while the workload read it.
        const again = await procStat(lease.pid, root);
        if (again?.startTime !== lease.startTime) return false;
      }
      return environ.split("\0").includes(session.marker);
    },
  };
}

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

const run = promisify(execFile);
async function output(bin: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run(bin, args, {
      timeout: 3_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { PATH: "/usr/sbin:/usr/bin:/bin:/sbin" },
    });
    return stdout;
  } catch (error) {
    // lsof exits 1 when nothing matched.
    const status = (error as { code?: unknown }).code;
    return status === 1 ? "" : null;
  }
}

/** `lsof -F pn` records: each `p<pid>` followed by its `n<name>` lines. */
function lsofNames(text: string): Array<{ pid: number; name: string }> {
  const entries: Array<{ pid: number; name: string }> = [];
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid > 0)
      entries.push({ pid, name: line.slice(1) });
  }
  return entries;
}

function lsofEndpoint(name: string): { address: string; port: number } | null {
  const match = /^\[?([^\]]*?)\]?:(\d+)$/.exec(name);
  if (!match) return null;
  return {
    address: match[1] === "*" ? "::" : match[1]!.toLowerCase(),
    port: Number(match[2]),
  };
}

async function psStart(pid: number): Promise<string | null> {
  const text = await output("/bin/ps", ["-o", "lstart=", "-p", String(pid)]);
  const value = text?.trim();
  return value ? value : null;
}

export function lsofOwnership(): PortOwnership {
  const leases = async (pids: number[]) => {
    const found: ProcessLease[] = [];
    for (const pid of [...new Set(pids)].sort((a, b) => a - b)) {
      const startTime = await psStart(pid);
      if (startTime) found.push({ pid, startTime });
    }
    return found;
  };
  return {
    async listeners(host, port) {
      const text = await output("/usr/sbin/lsof", [
        "-nP",
        `-iTCP:${port}`,
        "-sTCP:LISTEN",
        "-Fpn",
      ]);
      if (text === null) return null;
      return leases(
        lsofNames(text)
          .filter(({ name }) => {
            const endpoint = lsofEndpoint(name);
            return (
              endpoint?.port === port && listenerCovers(endpoint.address, host)
            );
          })
          .map(({ pid }) => pid)
      );
    },
    async peers(connection) {
      const text = await output("/usr/sbin/lsof", [
        "-nP",
        `-iTCP:${connection.localPort}`,
        "-Fpn",
      ]);
      if (text === null) return null;
      const local = plainAddress(connection.localAddress);
      const remote = plainAddress(connection.remoteAddress);
      return leases(
        lsofNames(text)
          .filter(({ pid, name }) => {
            if (pid === process.pid) return false;
            const [from, to] = name.split("->");
            const own = from && lsofEndpoint(from);
            const peer = to && lsofEndpoint(to);
            return (
              !!own &&
              !!peer &&
              own.port === connection.remotePort &&
              plainAddress(own.address) === remote &&
              peer.port === connection.localPort &&
              plainAddress(peer.address) === local
            );
          })
          .map(({ pid }) => pid)
      );
    },
    async inSession(lease, session) {
      if ((await psStart(lease.pid)) !== lease.startTime) return false;
      const roots = new Set(session.roots);
      let pid = lease.pid;
      for (let depth = 0; depth < 512 && pid > 1; depth++) {
        if (roots.has(pid)) return true;
        const parent = Number(
          (await output("/bin/ps", ["-o", "ppid=", "-p", String(pid)]))?.trim()
        );
        if (!Number.isSafeInteger(parent) || parent <= 0) break;
        pid = parent;
      }
      if (!session.marker) return false;
      const command = await output("/bin/ps", [
        "eww",
        "-p",
        String(lease.pid),
        "-o",
        "command=",
      ]);
      return !!command && command.split(/\s+/).includes(session.marker);
    },
  };
}

/** Nothing can be verified: every grant is refused. */
export const unverifiedOwnership: PortOwnership = {
  listeners: async () => null,
  peers: async () => null,
  inSession: async () => false,
};

export function platformPortOwnership(): PortOwnership {
  if (process.platform === "linux") return procOwnership();
  if (process.platform === "darwin") return lsofOwnership();
  return unverifiedOwnership;
}
