import { describe, expect, it } from "vitest";
import { listenerAddresses } from "./advertised-host.js";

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
  listenerAddresses(bind, interfaces, "Mac.local").map((item) => item.address);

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

  it("leaves out a hostname a certificate cannot carry", () => {
    expect(listenerAddresses("0.0.0.0", {}, "my_mac")).toEqual([]);
    expect(listenerAddresses("0.0.0.0", {}, "localhost")).toEqual([]);
  });
});
