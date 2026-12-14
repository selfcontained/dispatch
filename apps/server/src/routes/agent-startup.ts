import path from "node:path";

import { detectFileType } from "../files/file-type.js";
import {
  sanitizeUploadedFileName,
  timestampedFileName,
} from "../shared/files.js";

export type CreateAgentBody = {
  projectId?: unknown;
  runner?: unknown;
  repository?: unknown;
  name?: unknown;
  type?: unknown;
  /** Not accepted — see the create route; typed so it can be refused. */
  agentType?: unknown;
  model?: unknown;
  effort?: unknown;
  speed?: unknown;
  cwd?: unknown;
  agentArgs?: unknown;
  codexArgs?: unknown;
  fullAccess?: unknown;
  useWorktree?: unknown;
  createNewBranch?: unknown;
  worktreeBranch?: unknown;
  baseBranch?: unknown;
  pullRequest?: unknown;
  persona?: unknown;
  parentAgentId?: unknown;
  personaContext?: unknown;
  initialPrompt?: unknown;
  startupLinks?: unknown;
  /** Create the agent for a task: briefed on it, and assigned to it. */
  taskId?: unknown;
};

export type StartupFileUpload = {
  fileName: string;
  originalName: string;
  buffer: Buffer;
  source: "text" | "user";
  description: string | null;
  /** Read from `buffer`; see `detectFileType`. */
  mimeType: string;
};

/**
 * A startup file as uploaded, typed from its bytes. Throws with the reason
 * when the bytes are not a file type Dispatch stores.
 */
export function startupFileUpload(
  fileName: string,
  originalName: string,
  buffer: Buffer
): StartupFileUpload {
  // Reserve the longest startup suffix (up to ten files) before any writes.
  timestampedFileName(fileName, new Date(), `-${MAX_STARTUP_FILE_COUNT}`);
  const type = detectFileType(buffer, fileName);
  if (!type.ok) throw new Error(type.error);
  return {
    fileName,
    originalName,
    buffer,
    source: type.media === "text" ? "text" : "user",
    description: null,
    mimeType: type.mimeType,
  };
}

export const MAX_STARTUP_FILE_COUNT = 10;
const MAX_STARTUP_FILE_NAME_LENGTH = 128;

export function parseOptionalBooleanField(
  value: unknown,
  fieldName: string,
  allowStringCoercion: boolean
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  if (allowStringCoercion && value === "true") return true;
  if (allowStringCoercion && value === "false") return false;
  throw new Error(`${fieldName} must be a boolean when provided.`);
}

export function parseOptionalStringArrayField(
  value: unknown,
  fieldName: string,
  allowStringCoercion: boolean
): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value;
  }
  if (!allowStringCoercion || typeof value !== "string") {
    throw new Error(`${fieldName} must be an array of strings.`);
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.every((item) => typeof item === "string")
    ) {
      return parsed;
    }
  } catch {}
  throw new Error(`${fieldName} must be an array of strings.`);
}

const MAX_STARTUP_LINKS = 20;
const MAX_STARTUP_LINK_LENGTH = 2000;

/**
 * Startup links become link attachments on the launch post and lines in the
 * first turn, so each has to be an absolute http(s) URL. Returns the trimmed
 * list; throws a plain Error the route reports as a 400.
 */
export function validateStartupLinks(urls: string[]): string[] {
  const links = urls.map((url) => url.trim()).filter((url) => url.length > 0);
  if (links.length > MAX_STARTUP_LINKS) {
    throw new Error(
      `A maximum of ${MAX_STARTUP_LINKS} startup links is allowed.`
    );
  }
  for (const link of links) {
    if (link.length > MAX_STARTUP_LINK_LENGTH) {
      throw new Error(
        `Startup links must be at most ${MAX_STARTUP_LINK_LENGTH} characters.`
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(link);
    } catch {
      throw new Error(`Startup link is not a valid URL: ${link}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Startup link must be an http or https URL: ${link}`);
    }
  }
  return links;
}

function sanitizeStartupDisplayName(
  name: string | undefined,
  fallback: string
): string {
  const normalized = path
    .basename(name || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  if (!normalized) {
    return fallback;
  }
  return normalized.slice(0, MAX_STARTUP_FILE_NAME_LENGTH);
}

export async function parseCreateAgentRequest<T = CreateAgentBody>(request: {
  body?: unknown;
  isMultipart: () => boolean;
  parts: () => AsyncIterable<unknown>;
}): Promise<{
  body: T;
  startupFiles: StartupFileUpload[];
  isMultipart: boolean;
}> {
  const multipart = request.isMultipart();
  if (!multipart) {
    return {
      body: (request.body ?? {}) as T,
      startupFiles: [],
      isMultipart: false,
    };
  }

  const body = {} as T;
  const startupFiles: StartupFileUpload[] = [];

  for await (const rawPart of request.parts()) {
    const part = rawPart as {
      type: "file" | "field";
      fieldname: string;
      filename?: string;
      value?: unknown;
      toBuffer?: () => Promise<Buffer>;
    };
    if (part.type === "file") {
      if (part.fieldname !== "startupFiles") {
        throw new Error("Unexpected file field.");
      }
      if (startupFiles.length >= MAX_STARTUP_FILE_COUNT) {
        throw new Error(
          `A maximum of ${MAX_STARTUP_FILE_COUNT} startup files is allowed.`
        );
      }
      const fileName = sanitizeUploadedFileName(
        path.basename(part.filename || "")
      );
      if (!fileName) {
        throw new Error("Invalid file name.");
      }
      if (!part.toBuffer) {
        throw new Error("Invalid file upload.");
      }
      startupFiles.push(
        startupFileUpload(
          fileName,
          sanitizeStartupDisplayName(part.filename, fileName),
          await part.toBuffer()
        )
      );
      continue;
    }

    body[part.fieldname as keyof T] = part.value as T[keyof T];
  }

  return { body, startupFiles, isMultipart: true };
}
