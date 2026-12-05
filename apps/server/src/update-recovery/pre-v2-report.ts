import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { PreV2RecoveryPoint } from "./pre-v2.js";

/**
 * One report of the kept pre-v2 recovery point for every install kind:
 * a Linux service reads its recovery journals; the Mac app-managed server
 * reads the record the menu app writes beside the point it moved aside.
 */
export async function preV2Recovery(
  env: NodeJS.ProcessEnv,
  now = Date.now()
): Promise<PreV2RecoveryPoint[]> {
  if (env.DISPATCH_UPDATE_OWNER === "macos-app")
    return macPreV2History(env.DISPATCH_STATE_DIR, now);
  const { linuxCrossingHistory } = await import("./linux.js");
  return linuxCrossingHistory(env);
}

const macRecordSchema = z
  .object({
    formatVersion: z.literal(1),
    transactionId: z.string().uuid(),
    previousVersion: z.string().min(1),
    targetVersion: z.string().min(1),
    createdAt: z.string().datetime({ offset: true }),
    committedAt: z.string().datetime({ offset: true }),
    expiresAt: z.string().datetime({ offset: true }),
    appPath: z.string().refine(path.isAbsolute),
    stateRoot: z.string().refine(path.isAbsolute),
  })
  .passthrough();

const sizes = new Map<string, number>();
async function treeSize(root: string): Promise<number> {
  const cached = sizes.get(root);
  if (cached !== undefined) return cached;
  let total = 0;
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else total += (await lstat(file)).size;
    }
  };
  await walk(root);
  sizes.set(root, total);
  return total;
}

export function macNotIncluded(stateRoot: string): string[] {
  return [
    `${path.join(stateRoot, "files")} (agent media; carry it across from the current install)`,
    "Project repositories and worktrees outside the data folder",
  ];
}

export async function macPreV2History(
  stateDir: string | undefined,
  now = Date.now()
): Promise<PreV2RecoveryPoint[]> {
  if (!stateDir || !path.isAbsolute(stateDir)) return [];
  const archive = path.join(`${stateDir}-recovery`, "pre-v2");
  let names: string[];
  try {
    names = await readdir(archive);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const history: PreV2RecoveryPoint[] = [];
  for (const name of names.sort()) {
    if (!z.string().uuid().safeParse(name).success) continue;
    const directory = path.join(archive, name);
    const parsed = macRecordSchema.safeParse(
      await readFile(path.join(directory, "retention.json"), "utf8")
        .then((text) => JSON.parse(text) as unknown)
        .catch(() => null)
    );
    if (!parsed.success || parsed.data.transactionId !== name) continue;
    const record = parsed.data;
    const entry: PreV2RecoveryPoint = {
      transactionId: name,
      platform: "macos",
      status: "missing",
      previousVersion: record.previousVersion,
      targetVersion: record.targetVersion,
      path: null,
      restoreGuide: null,
      sizeBytes: null,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      reason: null,
      notIncluded: macNotIncluded(record.stateRoot),
    };
    history.push(entry);
    const point = path.join(directory, "point");
    const present = await lstat(point).then(
      (stat) => stat.isDirectory(),
      () => false
    );
    if (now >= Date.parse(record.expiresAt)) {
      entry.status = "expired";
      entry.reason = "The 30-day retention ended.";
      continue;
    }
    if (!present) {
      const reason = await readFile(path.join(directory, "reason"), "utf8")
        .then((text) => text.trim().slice(0, 1000))
        .catch(() => null);
      entry.reason =
        reason ?? "The menu app has not moved the backup into retention yet.";
      continue;
    }
    entry.status = "kept";
    entry.path = directory;
    const guide = path.join(directory, "RESTORE.md");
    entry.restoreGuide = await lstat(guide).then(
      (stat) => (stat.isFile() ? guide : null),
      () => null
    );
    entry.sizeBytes = await treeSize(point).catch(() => null);
  }
  return history;
}
