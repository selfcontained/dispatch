import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";

export function isLoopbackHost(host: string) {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "::1" ||
    bare === "0.0.0.0" ||
    bare === "::" ||
    /^127\./.test(bare) ||
    /^::ffff:127\./.test(bare)
  );
}

/**
 * The host written into pairing commands. A browser on the Dispatch machine
 * itself reaches it via loopback, which a remote runner cannot use, so fall
 * back to this machine's LAN address (private IPv4 first), then its hostname.
 */
export function advertisedHost(
  hint: string | undefined,
  interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
  hostname = os.hostname()
) {
  if (hint && !isLoopbackHost(hint)) return hint.replace(/^\[|\]$/g, "");
  const addresses = Object.values(interfaces)
    .flat()
    .filter(
      (entry): entry is os.NetworkInterfaceInfo =>
        Boolean(entry) && !entry!.internal && entry!.family === "IPv4"
    )
    .map((entry) => entry.address)
    .filter((address) => !address.startsWith("169.254."));
  const isPrivate = (address: string) =>
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
  return (
    addresses.find(isPrivate) ??
    addresses[0] ??
    (isLoopbackHost(hostname) ? "localhost" : hostname)
  );
}

/**
 * One spelling per host, matching what a client's Host header parses to, so
 * that an address chosen by hand compares equal to the one a runner dialed.
 */
export function canonicalHost(host: string) {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return isIP(bare) === 6 && !bare.includes("%")
    ? new URL(`http://[${bare}]`).hostname.slice(1, -1)
    : bare;
}

export type ListenerAddress = {
  address: string;
  interface?: string;
  /** On a host-internal network, such as a container or VM bridge. */
  virtual?: boolean;
};

/**
 * Every name a runner could use to reach a listener bound to `bindHost`: the
 * non-internal interface addresses it listens on, then this machine's
 * hostname. These are what the listener certificate must cover.
 */
export function listenerAddresses(
  bindHost: string,
  interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
  hostname = os.hostname(),
  virtual: (name: string) => boolean = isVirtualInterface
): ListenerAddress[] {
  const bound = Object.entries(interfaces).flatMap(([name, entries]) =>
    (entries ?? [])
      .filter(
        (entry) =>
          !entry.internal &&
          !/^(169\.254\.|fe80:)/i.test(entry.address) &&
          (bindHost === "::" ||
            (bindHost === "0.0.0.0"
              ? entry.family === "IPv4"
              : entry.address === bindHost))
      )
      .map((entry) => ({
        address: entry.address,
        interface: name,
        ...(virtual(name) ? { virtual: true } : {}),
      }))
  );
  const name = hostname.toLowerCase();
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(name) && !isLoopbackHost(name)
    ? [...bound, { address: name }]
    : bound;
}

/**
 * Whether an interface only joins containers or VMs to this machine: a veth,
 * or a bridge with no hardware behind it. Tunnels, such as VPNs, are not.
 * Linux says so in sysfs; elsewhere the interface kind is in its name.
 */
export function isVirtualInterface(
  name: string,
  sys = "/sys/class/net",
  platform: NodeJS.Platform = process.platform
) {
  if (platform !== "linux") return /^(bridge|vmenet|veth)\d+$/.test(name);
  const file = (...parts: string[]) => path.join(sys, ...parts);
  const entries = (...parts: string[]) =>
    existsSync(file(...parts)) ? readdirSync(file(...parts)) : [];
  const below = (device: string) => [
    ...entries(device, "brif"),
    ...entries(device)
      .filter((entry) => entry.startsWith("lower_"))
      .map((entry) => entry.slice("lower_".length)),
  ];
  const hardware = (device: string, seen = new Set<string>()): boolean => {
    if (seen.has(device)) return false;
    seen.add(device);
    return (
      existsSync(file(device, "device")) ||
      below(device).some((lower) => hardware(lower, seen))
    );
  };
  if (hardware(name)) return false;
  if (existsSync(file(name, "bridge"))) return true;
  const index = (kind: string) =>
    existsSync(file(name, kind))
      ? Number(readFileSync(file(name, kind), "utf8"))
      : 0;
  // A veth names its peer's index as its link; a VLAN has a lower device.
  return (
    below(name).length === 0 &&
    !existsSync(file(name, "tun_flags")) &&
    index("iflink") > 0 &&
    index("iflink") !== index("ifindex")
  );
}
