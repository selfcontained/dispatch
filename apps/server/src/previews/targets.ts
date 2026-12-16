/**
 * Validation for `open_preview` inputs. Repo-agnostic and DNS-free: the target
 * is always a numeric loopback literal on the agent's runner, and the path is
 * a same-origin relative path that can never change the authority.
 */
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";

export class PreviewInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreviewInputError";
  }
}

export const PREVIEW_TITLE_MAX = 200;
export const PREVIEW_PATH_MAX = 2048;

export function newPreviewId(): string {
  return `prv_${randomBytes(12).toString("base64url")}`;
}

export function validatePreviewPort(port: unknown): number {
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new PreviewInputError("port must be an integer from 1 to 65535.");
  return port;
}

export function validatePreviewTitle(title: unknown): string {
  const value = typeof title === "string" ? title.trim() : "";
  if (!value || value.length > PREVIEW_TITLE_MAX)
    throw new PreviewInputError(
      `title must be 1–${PREVIEW_TITLE_MAX} characters.`
    );
  if (/[\x00-\x1f\x7f]/.test(value))
    throw new PreviewInputError("title must not contain control characters.");
  return value;
}

/**
 * A relative start path: begins with a single `/`, has no control characters
 * or whitespace, no backslashes, and never parses to another authority.
 */
export function validatePreviewPath(path: unknown): string {
  if (path === undefined || path === null || path === "") return "/";
  if (typeof path !== "string")
    throw new PreviewInputError("path must be a string starting with /.");
  if (path.length > PREVIEW_PATH_MAX)
    throw new PreviewInputError(
      `path must be at most ${PREVIEW_PATH_MAX} characters.`
    );
  if (!path.startsWith("/"))
    throw new PreviewInputError("path must start with /.");
  if (path.startsWith("//") || path.includes("\\"))
    throw new PreviewInputError(
      "path must be relative: it cannot start with // or contain a backslash."
    );
  if (/[\x00-\x20\x7f]/.test(path))
    throw new PreviewInputError(
      "path must not contain spaces or control characters."
    );
  // Belt and braces: resolving against a sentinel origin must stay on it.
  let resolved: URL;
  try {
    resolved = new URL(path, "http://preview.invalid");
  } catch {
    throw new PreviewInputError("path is not a valid URL path.");
  }
  if (resolved.origin !== "http://preview.invalid")
    throw new PreviewInputError("path must not change the host.");
  return path;
}

function loopbackV4(value: string): string | null {
  const octets = value.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  )
    return null;
  return octets[0] === 127 ? octets.join(".") : null;
}

/**
 * The canonical loopback literal for a target host: `localhost` reads as
 * `127.0.0.1`, IPv4-mapped IPv6 collapses to IPv4, and anything that is not
 * loopback (unspecified, link-local, scoped, LAN, DNS names) is refused.
 */
export function canonicalPreviewHost(host: unknown): string | null {
  if (host === undefined || host === null || host === "") return "127.0.0.1";
  if (typeof host !== "string" || host.length > 64) return null;
  let value = host.trim().toLowerCase();
  if (value === "localhost") return "127.0.0.1";
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.includes("%")) return null;
  const family = isIP(value);
  if (family === 4) return loopbackV4(value);
  if (family !== 6) return null;
  let normalized: string;
  try {
    normalized = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  if (normalized === "::1") return "::1";
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  if (mapped) {
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return loopbackV4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  return null;
}

export function validatePreviewHost(host: unknown): string {
  const canonical = canonicalPreviewHost(host);
  if (!canonical)
    throw new PreviewInputError(
      "host must be a loopback address on the runner (127.0.0.1, ::1 or localhost)."
    );
  return canonical;
}
