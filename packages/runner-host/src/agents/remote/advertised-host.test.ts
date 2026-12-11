import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  canonicalHost,
  isVirtualInterface,
  listenerAddresses,
} from "./advertised-host.js";

const entry = (address: string, internal = false) => ({
  address,
  internal,
  family: address.includes(":") ? ("IPv6" as const) : ("IPv4" as const),
  netmask: "",
  mac: "",
  cidr: null,
  scopeid: 0,
});
const interfaces = {
  lo: [entry("127.0.0.1", true)],
  en0: [entry("192.168.1.10"), entry("fe80::1"), entry("2001:db8::1")],
  tun0: [entry("100.64.0.9"), entry("169.254.1.1")],
};
const on = (bind: string) =>
  listenerAddresses(bind, interfaces, "Mac.local", () => false).map(
    (item) => item.address
  );

describe("listenerAddresses", () => {
  it("lists every non-internal address the bind covers, then the hostname", () => {
    expect(on("0.0.0.0")).toEqual(["192.168.1.10", "100.64.0.9", "mac.local"]);
    expect(on("::")).toEqual([
      "192.168.1.10",
      "2001:db8::1",
      "100.64.0.9",
      "mac.local",
    ]);
    expect(on("100.64.0.9")).toEqual(["100.64.0.9", "mac.local"]);
  });

  it("marks the addresses of virtual interfaces", () => {
    const found = listenerAddresses(
      "0.0.0.0",
      interfaces,
      "localhost",
      (name) => name === "tun0"
    );
    expect(found.map((item) => item.virtual ?? false)).toEqual([false, true]);
  });

  it("spells a host the way a Host header parses", () => {
    expect(canonicalHost("[FD00:0:0:0:0:0:0:1]")).toBe("fd00::1");
    expect(canonicalHost("Mac.Local")).toBe("mac.local");
  });

  it("leaves out a hostname a certificate cannot carry", () => {
    expect(listenerAddresses("0.0.0.0", {}, "my_mac")).toEqual([]);
    expect(listenerAddresses("0.0.0.0", {}, "localhost")).toEqual([]);
  });
});

describe("isVirtualInterface", () => {
  const sys = mkdtempSync(path.join(tmpdir(), "sysfs-net-"));
  afterAll(() => rmSync(sys, { recursive: true, force: true }));
  function link(
    name: string,
    entries: string[],
    index = { ifindex: 2, iflink: 2 }
  ) {
    mkdirSync(path.join(sys, name), { recursive: true });
    for (const entry of entries)
      mkdirSync(path.join(sys, name, entry), { recursive: true });
    for (const [file, value] of Object.entries(index))
      writeFileSync(path.join(sys, name, file), `${value}\n`);
  }
  link("eth0", ["device"]);
  link("bond0", ["lower_eth0"]);
  link("lanbr", ["bridge", "brif/bond0"]);
  link("hostbr", ["bridge", "brif/vethaa"]);
  link("emptybr", ["bridge"]);
  link("vethaa", [], { ifindex: 7, iflink: 6 });
  link("vlan5", ["lower_eth0"], { ifindex: 8, iflink: 2 });
  link("tunnel", [], { ifindex: 9, iflink: 9 });

  it.each([
    ["eth0", false],
    ["bond0", false],
    ["lanbr", false],
    ["vlan5", false],
    ["tunnel", false],
    ["hostbr", true],
    ["emptybr", true],
    ["vethaa", true],
  ])("reads %s from sysfs", (name, virtual) => {
    expect(isVirtualInterface(name, sys, "linux")).toBe(virtual);
  });

  it("goes by the interface kind where there is no sysfs", () => {
    expect(isVirtualInterface("bridge100", sys, "darwin")).toBe(true);
    expect(isVirtualInterface("en0", sys, "darwin")).toBe(false);
    expect(isVirtualInterface("utun4", sys, "darwin")).toBe(false);
  });
});
