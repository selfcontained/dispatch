import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { readPrivate, writeAtomic } from "../update-recovery/files.js";

const attemptSchema = z
  .object({
    launcherId: z.string().regex(/^agt_[A-Za-z0-9_-]{1,64}$/),
    persona: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .max(80),
    expectedWorkspace: z.string().min(1),
    attempt: z.union([z.literal(0), z.literal(1)]),
    replaces: z
      .string()
      .regex(/^agt_[A-Za-z0-9_-]{1,64}$/)
      .optional(),
    recoveryReceiptUnavailable: z.literal(true).optional(),
  })
  .strict();
export type OwnerReviewAttempt = z.infer<typeof attemptSchema>;
const receiptSchema = z
  .object({ launchId: z.string().uuid(), attempt: attemptSchema })
  .strict();

function receiptPath(root: string, agentId: string): string {
  if (!/^agt_[A-Za-z0-9_-]{1,64}$/.test(agentId))
    throw new Error("Invalid owner review agent ID");
  return path.join(root, "owner-review-attempts", `${agentId}.json`);
}

/** Kept outside format-1 holds.json so older controllers can still read every hold. */
export async function saveOwnerReviewAttempt(
  root: string,
  agentId: string,
  launchId: string,
  attempt: OwnerReviewAttempt
): Promise<void> {
  const file = receiptPath(root, agentId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeAtomic(
    file,
    JSON.stringify(receiptSchema.parse({ launchId, attempt }))
  );
}

export async function readOwnerReviewAttempt(
  root: string,
  agentId: string,
  launchId?: string
): Promise<OwnerReviewAttempt | undefined> {
  try {
    const receipt = receiptSchema.parse(
      JSON.parse(
        await readPrivate(receiptPath(root, agentId), { maxBytes: 64 * 1024 })
      )
    );
    return receipt.launchId === launchId ? receipt.attempt : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function discardOwnerReviewAttempt(
  root: string,
  agentId: string
): Promise<void> {
  await rm(receiptPath(root, agentId), { force: true });
}
