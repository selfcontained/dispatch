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
  parseOwnerLabel,
  selectStale,
} = sweep as {
  classifyProject: (p: Project, h: Host) => { action: string; reason: string };
  collectProjects: (rows: string[]) => Project[];
  dockerIsLocal: (env: Record<string, string>, context?: string) => boolean;
  formatOwnerLabel: (o: object) => string;
  parseOwnerLabel: (v: string) => object | null;
  selectStale: (
    p: Project[],
    h: Host
  ) => Array<Project & { action: string; reason: string }>;
};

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
  it("only ever considers dispatch-e2e-* and dispatch-servertest-* projects", () => {
    for (const name of [
      "dispatch-dev-agt_50ff36bc3629",
      "dispatch-dev-test-11916-1790775408446",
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

  it("treats only a socket daemon in the default context as local", () => {
    expect(dockerIsLocal({})).toBe(true);
    expect(dockerIsLocal({}, "default")).toBe(true);
    expect(dockerIsLocal({ DOCKER_HOST: "unix:///var/run/docker.sock" })).toBe(
      true
    );
    expect(dockerIsLocal({ DOCKER_HOST: "tcp://ubu:2375" })).toBe(false);
    expect(dockerIsLocal({ DOCKER_HOST: "ssh://ubu" })).toBe(false);
    expect(dockerIsLocal({ DOCKER_CONTEXT: "ubu" })).toBe(false);
    expect(dockerIsLocal({}, "remote")).toBe(false);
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
