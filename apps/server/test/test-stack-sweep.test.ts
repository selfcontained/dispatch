import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs script, no declaration file
import * as sweep from "../../../scripts/test-stack-sweep.mjs";

type Host = {
  hostname: string;
  boot: string;
  pidNs: string;
  seesAllOwners: boolean;
  processStart: (pid: number) => string | null | undefined;
};
type Project = { name: string; owners: string[] };

const {
  classifyProject,
  collectProjects,
  dockerIsLocal,
  formatOwnerLabel,
  inHostPidNamespace,
  parseOwnerLabel,
  selectStale,
  thisHost,
} = sweep as {
  classifyProject: (p: Project, h: Host) => { action: string; reason: string };
  collectProjects: (rows: string[]) => Project[];
  dockerIsLocal: (io: object) => boolean;
  thisHost: (io: object) => Host;
  inHostPidNamespace: (platform: string, pidNsLink: string) => boolean;
  formatOwnerLabel: (o: object) => string;
  parseOwnerLabel: (v: string) => object | null;
  selectStale: (
    p: Project[],
    h: Host
  ) => Array<Project & { action: string; reason: string }>;
};

type Files = Record<string, string>;
const DESKTOP_SOCKET = "unix:///Users/me/.docker/run/docker.sock";
const contextMeta = (name: string) =>
  `/home/me/.docker/contexts/meta/${createHash("sha256").update(name).digest("hex")}/meta.json`;
/** A config.json selecting `current`, plus context store entries. */
function config(
  current: string,
  endpoint?: string,
  other?: string,
  otherEndpoint?: string
): Files {
  const files: Files = {
    "/home/me/.docker/config.json": JSON.stringify({ currentContext: current }),
  };
  for (const [name, host] of [
    [current, endpoint],
    [other, otherEndpoint],
  ])
    if (name && host)
      files[contextMeta(name)] = JSON.stringify({
        Name: name,
        Endpoints: { docker: { Host: host } },
      });
  return files;
}
function fakeIo(opts: {
  platform: string;
  env?: Record<string, string>;
  files?: Files;
  links?: Files;
  exec?: Files;
  alive?: number[];
}) {
  return {
    platform: opts.platform,
    env: opts.env ?? {},
    hostname: "host",
    homedir: "/home/me",
    readFile: (file: string) => (opts.files?.[file] ?? "").trim(),
    readlink: (file: string) => opts.links?.[file] ?? "",
    exec: (command: string, args: string[]) => {
      const out = opts.exec?.[[command, ...args].join(" ")];
      if (out === undefined) throw new Error(`no ${command}`);
      return out;
    },
    isAlive: (pid: number) => (opts.alive ?? []).includes(pid),
  };
}

// Processes on the injected host: pid -> start token (ticks since boot, which
// no wall-clock step can move). 400 is running but its start is unreadable.
const running = new Map<number, string | undefined>([
  [100, "ticks:1000"],
  [200, "ticks:5000"],
  [300, "ticks:1000"],
  [400, undefined],
]);
const host: Host = {
  hostname: "ubu",
  boot: "boot-now",
  pidNs: "pid:[1]",
  seesAllOwners: true,
  processStart: (pid) => (running.has(pid) ? running.get(pid) : null),
};
const label = (over: Record<string, unknown> = {}) =>
  formatOwnerLabel({
    host: "ubu",
    boot: "boot-now",
    pidNs: "pid:[1]",
    pid: 100,
    start: "ticks:1000",
    ...over,
  });
const decide = (name: string, owners: string[] = [""], on: Host = host) =>
  classifyProject({ name, owners }, on);

describe("test stack sweep selection", () => {
  it("only ever considers the per-run test project name shapes", () => {
    for (const name of [
      "dispatch-dev-agt_50ff36bc3629",
      "dispatch-dev-test-11916-179077540844", // 12-digit epoch
      "dispatch-dev-dev-dispatch-1a2b3c4d",
      "dispatch-dev-test",
      "dispatch-ci-46801740521",
      "dispatch-e2e-12-34-extra",
      "dispatch-e2e-0-1",
      "comfyui",
      "xdispatch-e2e-999-1",
    ])
      expect(decide(name)).toEqual({
        action: "keep",
        reason: "not a test project",
      });
  });

  it("removes an unlabelled stack only when the pid in its name is gone", () => {
    expect(decide("dispatch-e2e-999-1000")).toMatchObject({
      action: "remove",
      reason: "owner exited",
    });
    expect(decide("dispatch-servertest-100-1001").action).toBe("keep");
    // A running pid may be a reused one, but keeping it can only leak.
    expect(decide("dispatch-e2e-200-1").action).toBe("keep");
    expect(decide("dispatch-e2e-400-1").action).toBe("keep");
  });

  it("sweeps the retired dispatch-dev test stacks by the pid in their name", () => {
    expect(decide("dispatch-dev-test-999-1790775408446")).toMatchObject({
      action: "remove",
      reason: "owner exited",
    });
    expect(decide("dispatch-dev-test-100-1790775408446").action).toBe("keep");
    expect(
      decide("dispatch-dev-test-999-1790775408446", [""], {
        ...host,
        seesAllOwners: false,
      }).action
    ).toBe("keep");
  });

  it("keeps every unlabelled stack when this sweeper cannot see all owners", () => {
    const blind = { ...host, seesAllOwners: false };
    expect(decide("dispatch-e2e-999-1000", [""], blind)).toEqual({
      action: "keep",
      reason: "unlabelled, owner not observable",
    });
    // Labelled stacks carry their own proof and are still judged.
    expect(
      decide("dispatch-e2e-999-1001", [label({ pid: 999 })], blind).action
    ).toBe("remove");
  });

  it("keeps a labelled stack while its owner runs and removes it once the owner is gone", () => {
    expect(decide("dispatch-e2e-100-1001", [label()]).action).toBe("keep");
    expect(
      decide("dispatch-e2e-999-1001", [label({ pid: 999 })])
    ).toMatchObject({ action: "remove", reason: "owner exited" });
    // Same pid, different start ticks: the owner exited, the pid was recycled.
    expect(
      decide("dispatch-e2e-300-1", [label({ pid: 300, start: "ticks:900" })])
    ).toMatchObject({ action: "remove", reason: "pid reused" });
    expect(
      decide("dispatch-e2e-100-1001", [label({ boot: "boot-before" })])
    ).toMatchObject({
      action: "remove",
      reason: "owner was on an earlier boot",
    });
  });

  it("keeps a live owner across a wall-clock step, because start ticks do not move", () => {
    // The project name's epoch and any btime-derived time shift with a clock
    // step; the label and host compare ticks since boot, which do not.
    const stepped = { ...host, processStart: () => "ticks:1000" };
    expect(
      decide("dispatch-e2e-100-1799999999", [label()], stepped).action
    ).toBe("keep");
  });

  it("never judges a stack it cannot see the owner of", () => {
    const keep = (owners: string[], on: Host = host) =>
      expect(decide("dispatch-e2e-999-1001", owners, on).action).toBe("keep");
    keep([label({ pid: 999, host: "other-host" })]);
    keep([label({ pid: 999, host: "" })]);
    keep([label({ pid: 999, pidNs: "pid:[2]" })]);
    keep([label({ pid: 998 })]); // label disagrees with the name
    keep([label({ pid: 999 }), label({ pid: 999, start: "ticks:5" })]);
    keep(["garbage"]);
    keep(["v1|ubu|boot-now|pid%3A%5B1%5D|999|1000"]); // older label format
  });

  it("does not compare start ticks without a known, matching boot", () => {
    const owner = [label({ pid: 300, start: "ticks:900", boot: "" })];
    expect(decide("dispatch-e2e-300-1", owner).action).toBe("keep");
    expect(
      decide("dispatch-e2e-300-1", [label({ pid: 300, start: "ticks:900" })], {
        ...host,
        boot: "",
      }).action
    ).toBe("keep");
  });

  it("selects across a mixed listing of live and dead owners", () => {
    const rows = [
      `dispatch-servertest-999-1000\t${label({ pid: 999 })}`, // dead, labelled
      `dispatch-servertest-999-1000\t${label({ pid: 999 })}`, // its volume
      "dispatch-e2e-888-1000\t", // dead, unlabelled (orphan volume only)
      `dispatch-e2e-100-1001\t${label()}`, // live
      "dispatch-servertest-100-1001\t", // live, unlabelled
      `dispatch-e2e-777-1000\t${label({ pid: 777, host: "mac" })}`, // other host
      "open-webui\t",
      "",
    ];
    const stale = selectStale(collectProjects(rows), host);
    expect(stale.map((p) => [p.name, p.reason])).toEqual([
      ["dispatch-servertest-999-1000", "owner exited"],
      ["dispatch-e2e-888-1000", "owner exited"],
    ]);
  });

  it("sees every owner only from the kernel's initial pid namespace", () => {
    expect(inHostPidNamespace("linux", "pid:[4026531836]")).toBe(true);
    // A sandbox (unshare --mount-proc, bwrap --proc) has its own inode even
    // though its /proc shows a single NSpid entry.
    expect(inHostPidNamespace("linux", "pid:[4026532833]")).toBe(false);
    expect(inHostPidNamespace("linux", "")).toBe(false); // unreadable link
    expect(inHostPidNamespace("darwin", "")).toBe(true);
    expect(inHostPidNamespace("win32", "")).toBe(false);
  });

  it("judges the daemon by its endpoint, including Docker Desktop and colima contexts", () => {
    const local = (env: Record<string, string>, files: Files = {}) =>
      dockerIsLocal(fakeIo({ platform: "darwin", env, files }));
    expect(local({})).toBe(true); // no config: the default context
    expect(local({}, config("default"))).toBe(true);
    expect(local({}, config("desktop-linux", DESKTOP_SOCKET))).toBe(true);
    expect(
      local({}, config("colima", "unix:///Users/me/.colima/docker.sock"))
    ).toBe(true);
    expect(local({}, config("ubu", "ssh://me@ubu"))).toBe(false);
    expect(
      local({}, { "/home/me/.docker/config.json": '{"currentContext":"gone"}' })
    ).toBe(false);
    expect(local({}, { "/home/me/.docker/config.json": "{not json" })).toBe(
      false
    );
    expect(local({ DOCKER_HOST: "unix:///var/run/docker.sock" })).toBe(true);
    expect(local({ DOCKER_HOST: "tcp://ubu:2375" })).toBe(false);
    expect(local({ DOCKER_HOST: "ssh://ubu" })).toBe(false);
    expect(
      local(
        { DOCKER_CONTEXT: "ubu" },
        config("default", undefined, "ubu", "tcp://ubu:2375")
      )
    ).toBe(false);
    // Every endpoint that might be in effect must be local.
    expect(
      local(
        { DOCKER_HOST: "unix:///x.sock", DOCKER_CONTEXT: "ubu" },
        config("default", undefined, "ubu", "tcp://ubu:2375")
      )
    ).toBe(false);
  });

  it("reads a Linux host from /proc", () => {
    const io = fakeIo({
      platform: "linux",
      alive: [100],
      files: {
        "/proc/sys/kernel/random/boot_id": "boot-1",
        "/proc/100/stat":
          "100 (node (x)) S 1 100 100 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 11 0 158066869 1 1",
      },
      links: { "/proc/self/ns/pid": "pid:[4026531836]" },
    });
    const linux = thisHost(io);
    expect(linux).toMatchObject({
      boot: "boot-1",
      pidNs: "pid:[4026531836]",
      seesAllOwners: true,
    });
    expect(linux.processStart(100)).toBe("ticks:158066869");
    expect(linux.processStart(999)).toBeNull();
    // A sandboxed pid namespace never judges unlabelled stacks.
    expect(
      thisHost({ ...io, readlink: () => "pid:[4026532833]" }).seesAllOwners
    ).toBe(false);
  });

  it("reads a macOS host from sysctl and ps, and sweeps with it like Linux", () => {
    const macOpts = {
      platform: "darwin",
      alive: [100],
      files: config("desktop-linux", DESKTOP_SOCKET),
      exec: {
        "sysctl -n kern.bootsessionuuid": "A1B2-BOOT\n",
        "ps -o lstart= -p 100": "Wed Dec  9 23:44:34 2026\n",
      },
    };
    const io = fakeIo(macOpts);
    const mac = thisHost(io);
    expect(mac).toMatchObject({
      boot: "A1B2-BOOT",
      pidNs: "",
      seesAllOwners: true,
    });
    const start = mac.processStart(100);
    expect(start).toBe(
      `lstart:${Date.parse("Wed Dec  9 23:44:34 2026") / 1000}`
    );
    expect(mac.processStart(999)).toBeNull();

    const owner = (pid: number, at: string | null) =>
      formatOwnerLabel({
        host: "mac",
        boot: "A1B2-BOOT",
        pidNs: "",
        pid,
        start: at,
      });
    const named = { ...mac, hostname: "mac" };
    expect(
      decide("dispatch-servertest-999-1700000000", [""], named)
    ).toMatchObject({ action: "remove", reason: "owner exited" });
    expect(
      decide("dispatch-servertest-100-1700000000", [owner(100, start!)], named)
        .action
    ).toBe("keep");
    expect(
      decide(
        "dispatch-servertest-100-1700000000",
        [owner(100, "lstart:1")],
        named
      )
    ).toMatchObject({ action: "remove", reason: "pid reused" });

    // A failed UUID read is "unknown", never a different boot: a live,
    // UUID-labelled stack is kept.
    const noUuid = {
      ...thisHost(
        fakeIo({
          ...macOpts,
          exec: {
            "ps -o lstart= -p 100": macOpts.exec["ps -o lstart= -p 100"],
          },
        })
      ),
      hostname: "mac",
    };
    expect(noUuid.boot).toBe("");
    expect(
      decide("dispatch-servertest-100-1700000000", [owner(100, start!)], noUuid)
        .action
    ).toBe("keep");
  });

  it("round-trips owner labels, including separators in the hostname", () => {
    const owner = {
      host: "a|b",
      boot: "x",
      pidNs: "pid:[4026531836]",
      pid: 42,
      start: "ticks:7",
    };
    expect(parseOwnerLabel(formatOwnerLabel(owner))).toEqual(owner);
    expect(
      parseOwnerLabel(formatOwnerLabel({ ...owner, start: null }))
    ).toEqual({ ...owner, start: null });
    expect(parseOwnerLabel("v3|a|b|c|1|2")).toBeNull();
  });
});
