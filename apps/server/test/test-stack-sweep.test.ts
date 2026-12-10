import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs script, no declaration file
import * as sweep from "../../../scripts/test-stack-sweep.mjs";

type Host = {
  hostname: string;
  boot: string;
  pidNs: string;
  processStart: (pid: number) => number | null | undefined;
};
type Project = { name: string; owners: string[] };

const {
  classifyProject,
  collectProjects,
  formatOwnerLabel,
  parseOwnerLabel,
  selectStale,
} = sweep as {
  classifyProject: (p: Project, h: Host) => { action: string; reason: string };
  collectProjects: (rows: string[]) => Project[];
  formatOwnerLabel: (o: object) => string;
  parseOwnerLabel: (v: string) => object | null;
  selectStale: (
    p: Project[],
    h: Host
  ) => Array<Project & { action: string; reason: string }>;
};

// Processes on the injected host: pid -> start time (epoch seconds).
// 400 is running but its start time cannot be read.
const running = new Map<number, number | undefined>([
  [100, 1_000],
  [200, 5_000],
  [300, 1_000],
  [400, undefined],
]);
const host: Host = {
  hostname: "ubu",
  boot: "boot-now",
  pidNs: "pid:[1]",
  processStart: (pid) => (running.has(pid) ? running.get(pid) : null),
};
const label = (over: Record<string, unknown> = {}) =>
  formatOwnerLabel({
    host: "ubu",
    boot: "boot-now",
    pidNs: "pid:[1]",
    pid: 100,
    start: 1_000,
    ...over,
  });
const decide = (name: string, owners: string[] = [""]) =>
  classifyProject({ name, owners }, host);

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

  it("removes a legacy (unlabelled) stack only when the pid in its name is gone or reused", () => {
    expect(decide("dispatch-e2e-999-1000")).toMatchObject({
      action: "remove",
      reason: "owner exited",
    });
    // pid 100 started at 1000, before the stack's epoch: still the owner.
    expect(decide("dispatch-servertest-100-1001").action).toBe("keep");
    // pid 200 started at 5000, long after this stack was made: a new process.
    expect(decide("dispatch-e2e-200-1000")).toMatchObject({
      action: "remove",
      reason: "pid reused",
    });
    // Running with an unreadable start time is never proof of death.
    expect(decide("dispatch-e2e-400-1").action).toBe("keep");
  });

  it("keeps a labelled stack while its owner runs and removes it once the owner is gone", () => {
    expect(decide("dispatch-e2e-100-1001", [label()]).action).toBe("keep");
    expect(
      decide("dispatch-e2e-999-1001", [label({ pid: 999 })])
    ).toMatchObject({ action: "remove", reason: "owner exited" });
    // Same pid, different start: the owner exited and the pid was recycled.
    expect(
      decide("dispatch-e2e-300-1", [label({ pid: 300, start: 900 })])
    ).toMatchObject({ action: "remove", reason: "pid reused" });
    expect(
      decide("dispatch-e2e-100-1001", [label({ boot: "boot-before" })])
    ).toMatchObject({
      action: "remove",
      reason: "owner was on an earlier boot",
    });
  });

  it("never judges a stack it cannot see the owner of", () => {
    const keep = (owners: string[], name = "dispatch-e2e-999-1001") =>
      expect(decide(name, owners).action).toBe("keep");
    keep([label({ pid: 999, host: "other-host" })]);
    keep([label({ pid: 999, host: "" })]);
    keep([label({ pid: 999, pidNs: "pid:[2]" })]);
    keep([label({ pid: 998 })]); // label disagrees with the name
    keep([label({ pid: 999 }), label({ pid: 999, start: 5 })]);
    keep(["garbage"]);
  });

  it("selects across a mixed listing of live and dead owners", () => {
    const rows = [
      `dispatch-servertest-999-1000\t${label({ pid: 999 })}`, // dead, labelled
      `dispatch-servertest-999-1000\t${label({ pid: 999 })}`, // its volume
      "dispatch-e2e-888-1000\t", // dead, legacy (orphan volume only)
      `dispatch-e2e-100-1001\t${label()}`, // live
      "dispatch-servertest-100-1001\t", // live legacy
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

  it("round-trips owner labels, including separators in the hostname", () => {
    const owner = {
      host: "a|b",
      boot: "x",
      pidNs: "pid:[4026531836]",
      pid: 42,
      start: 7,
    };
    expect(parseOwnerLabel(formatOwnerLabel(owner))).toEqual(owner);
    expect(
      parseOwnerLabel(formatOwnerLabel({ ...owner, start: null }))
    ).toEqual({ ...owner, start: null });
    expect(parseOwnerLabel("v2|a|b|c|1|2")).toBeNull();
  });
});
