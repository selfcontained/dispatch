import type { AgentRecord } from "@dispatch/shared";

import { buildLaunchGuidance } from "../launch-guidance.js";

const SLASH_RULE =
  'A user message that begins with "/<name>" names a slash command or skill: run it, treating the rest of the message as its input. If none has that name, say so briefly.';

export const CHAT_RULE =
  "The user reads your stream. In chat, answer normally without duplicating replies through post. Check get_conversation_context for visibility. Background replies are hidden by default. Use post({ text }) once for a requested result, blocker or changed commitment. Skip routine acknowledgements. A brief home/root summary of a broader task outcome from a side thread is intentional, not a duplicate transcript. Use post for what plain text cannot do: a question with options, a form, a file (attachments: [{ type: \"file\", path }]), a link, a review of another agent's work, a checklist, a scoped threaded answer (replyTo with text), or a message to another agent (to). Use threads for self-contained side questions or follow-ups tied to a specific post; keep broader primary-task progress, decisions, and overall results visible at home. Do not thread every answer or duplicate a threaded answer in ordinary prose. User messages already in a thread receive ordinary replies there automatically. Reply to a DISPATCH POST from another agent only when it asks for one. Parents own answering child questions and forms using the user's instructions and available context. Escalate to the user only when uncertain or when explicit permission is required; never guess permissions. Children should direct questions to their parent. This responsibility does not depend on which messages the user chooses to display.";

/**
 * Pull a `--append-system-prompt <value>` pair out of stored agent args.
 * Older agents carried their extra system prompt this way; the ACP session
 * takes one string, so it is folded in here.
 */
export function extractAppendedSystemPrompt(
  args: readonly string[]
): string | null {
  for (let index = 0; index < args.length; index += 1) {
    if (
      args[index] === "--append-system-prompt" &&
      typeof args[index + 1] === "string"
    ) {
      return args[index + 1] ?? null;
    }
  }
  return null;
}

/**
 * The one system prompt an ACP session gets: the Dispatch launch guidance,
 * the chat rules, and the active personality (or an explicit appended
 * prompt, which wins over the personality as it did for CLI launches).
 */
export function buildSystemPrompt(input: {
  agent: Pick<AgentRecord, "id" | "type" | "agentArgs" | "persona">;
  personalityPrompt: string | null;
  suggestSessionRename: boolean;
  /** A job run: the guidance names the job tools (job_complete, …). */
  jobRunId?: string | null;
  /** A terminal job resumed for conversation, with ordinary session tools. */
  previousJobFinished?: boolean;
}): string {
  const { agent } = input;
  const guidance = buildLaunchGuidance(agent.id, {
    ...(input.jobRunId ? { jobRunId: input.jobRunId } : {}),
    suggestSessionRename: input.suggestSessionRename,
  });
  const appended = input.previousJobFinished
    ? null
    : extractAppendedSystemPrompt(agent.agentArgs ?? []);
  const sections = [guidance.trim(), CHAT_RULE, SLASH_RULE];
  if (input.previousJobFinished) {
    sections.push(
      "The previous Dispatch job run has ended. Treat its earlier task and lifecycle instructions as historical context. Follow new user requests; do not rerun the job or report its lifecycle again."
    );
  }
  if (appended?.trim()) sections.push(appended.trim());
  else if (input.personalityPrompt?.trim()) {
    sections.push(input.personalityPrompt.trim());
  }
  return sections.join("\n\n");
}
