/**
 * Where preview proxy listeners bind, which names browsers may use to reach
 * them, and which of this controller's own ports a preview may never target.
 */
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import os from "node:os";
import { canonicalHostname } from "./header-hygiene.js";

const UNSPECIFIED = new Set(["0.0.0.0", "::"]);

/**
 * Strip brackets and canonicalize IP literals so `::0`, `0:0:0:0:0:0:0:1`
 * and IPv4-mapped IPv6 (`::ffff:127.0.0.1`) compare equal to their usual
 * spellings (`::`, `::1`, `127.0.0.1`). Names pass through unchanged.
 */
function bare(host: string): string {
  const value = host.trim().replace(/^\[|\]$/g, "");
  if (isIP(value) !== 6) return value;
  let canonical: string;
  try {
    canonical = new URL(`http://[${value}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return value;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1]!, 16);
  const low = parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/** IP literals to bind: the configured reachable hosts, else `host`. */
export function previewListenHosts(config: {
  host: string;
  listenHosts?: string[];
}): string[] {
  const hosts = (
    config.listenHosts?.length ? config.listenHosts : [config.host]
  )
    .map(bare)
    .map((host) => (host.toLowerCase() === "localhost" ? "127.0.0.1" : host))
    .filter((host) => isIP(host) !== 0);
  return [...new Set(hosts.length ? hosts : ["127.0.0.1"])];
}

function interfaceAddresses(): string[] {
  const out: string[] = [];
  for (const entries of Object.values(os.networkInterfaces()))
    for (const entry of entries ?? [])
      if (!entry.address.includes("%")) out.push(entry.address);
  return out;
}

function certificateNames(cert: Buffer | string | undefined): string[] {
  if (!cert) return [];
  try {
    const san = new X509Certificate(cert).subjectAltName ?? "";
    return san
      .split(",")
      .map((part) => part.trim())
      .flatMap((part) => {
        const match = /^(DNS|IP Address):(.+)$/.exec(part);
        // Wildcards never name a single preview host.
        return match && !match[2]!.includes("*") ? [match[2]!] : [];
      });
  } catch {
    return [];
  }
}

/**
 * Hostnames and IPs a browser may legitimately use for Dispatch: the bound
 * addresses (every interface address when bound to all), loopback names,
 * the machine's own names, TLS certificate names, configured origins.
 */
export function previewAllowedHostnames(config: {
  host: string;
  listenHosts?: string[];
  tls: { cert: Buffer | string } | null;
}): string[] {
  const names: string[] = [];
  const hosts = previewListenHosts(config);
  for (const host of hosts) {
    if (UNSPECIFIED.has(host)) names.push(...interfaceAddresses());
    else names.push(host);
  }
  if (
    hosts.some(
      (host) =>
        UNSPECIFIED.has(host) || host === "::1" || host.startsWith("127.")
    )
  )
    names.push("localhost", "127.0.0.1", "::1");
  const hostname = os.hostname();
  if (hostname) names.push(hostname, `${hostname}.local`);
  names.push(...certificateNames(config.tls?.cert));
  for (const value of [
    process.env.DISPATCH_HOST,
    ...(process.env.DISPATCH_ALLOWED_ORIGINS ?? "").split(","),
  ]) {
    if (!value?.trim()) continue;
    try {
      names.push(
        value.includes("://") ? new URL(value.trim()).hostname : value.trim()
      );
    } catch {
      // Ignore malformed entries; browser-origin protection reports them.
    }
  }
  return [
    ...new Set(
      names
        .map((name) => canonicalHostname(name))
        .filter((name): name is string => Boolean(name))
    ),
  ];
}

/** The database port when Postgres runs on this machine's loopback. */
export function localDatabasePort(databaseUrl: string): number | null {
  try {
    const url = new URL(databaseUrl);
    const host = bare(url.hostname).toLowerCase();
    const local =
      host === "" ||
      host === "localhost" ||
      host === "::1" ||
      host.startsWith("127.");
    if (!local) return null;
    return url.port ? Number(url.port) : 5432;
  } catch {
    return null;
  }
}
