const HOST_LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

function ipv6(value: string): string | null {
  try {
    return new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

/**
 * A `port.connect` destination as the runner should dial it, or null when it
 * is not a host at all: an IP literal (brackets dropped, IPv6 normalized) or
 * a host name. `localhost` reads as 127.0.0.1.
 */
export function canonicalPortHost(host: unknown): string | null {
  if (typeof host !== "string") return null;
  let value = host.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (!value || value.length > 253) return null;
  if (value.includes(":")) {
    // A zone (`fe80::1%eth0`) is the runner's to resolve; URL cannot parse it.
    const cut = value.indexOf("%");
    const normalized = ipv6(cut < 0 ? value : value.slice(0, cut));
    if (!normalized) return null;
    if (cut < 0) return normalized;
    const zone = value.slice(cut + 1);
    return /^[a-z0-9_.-]+$/.test(zone) ? `${normalized}%${zone}` : null;
  }
  value = value.replace(/\.$/, "");
  if (value === "localhost") return "127.0.0.1";
  const labels = value.split(".");
  if (labels.every((label) => /^\d+$/.test(label)))
    return labels.length === 4 && labels.every((octet) => Number(octet) <= 255)
      ? labels.map(Number).join(".")
      : null;
  return labels.every((label) => HOST_LABEL.test(label))
    ? labels.join(".")
    : null;
}
