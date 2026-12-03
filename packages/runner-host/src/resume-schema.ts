import { z } from "zod";
export const resumeAgentSchema = z
  .object({
    id: z.string().regex(/^agt_[A-Za-z0-9_-]{1,64}$/),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

export const runnerResumeAgentSchema = resumeAgentSchema
  .extend({
    /** Absent in receipts written before session claims were introduced. */
    sessionId: z.string().min(1).optional(),
    /** Turns a forced update cut or tried to: stream row, host sequence. */
    turns: z
      .array(
        z
          .object({
            id: z.number().int().nonnegative(),
            seq: z.number().int().nonnegative().optional(),
          })
          .strict()
      )
      .max(16)
      .optional(),
    /** Saved before the launch, which itself moves the row's timestamp. */
    launching: z.literal(true).optional(),
    resumed: z.literal(true).optional(),
    /** Saved before the continuation is first handed to the host. */
    continuationSent: z.literal(true).optional(),
    /** When resuming first failed. */
    failedAt: z.number().optional(),
    /** A stop, archive or delete ended it for good, whatever the row says later. */
    ended: z.literal(true).optional(),
  })
  .strict();
export type RunnerResumeAgent = z.infer<typeof runnerResumeAgentSchema>;
