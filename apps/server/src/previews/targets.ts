/**
 * Validation for `open_preview` inputs. Repo-agnostic: the target is any host
 * the agent's runner can dial, and the path is a same-origin relative path
 * that can never change the authority.
 */
import { randomBytes } from "node:crypto";
import { canonicalPortHost } from "@dispatch/runner-protocol";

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

/** The target host as the runner should dial it; 127.0.0.1 when omitted. */
export function canonicalPreviewHost(host: unknown): string | null {
  if (host === undefined || host === null || host === "") return "127.0.0.1";
  return canonicalPortHost(host);
}

export function validatePreviewHost(host: unknown): string {
  const canonical = canonicalPreviewHost(host);
  if (!canonical)
    throw new PreviewInputError(
      "host must be an IP address or host name the runner can reach."
    );
  return canonical;
}
