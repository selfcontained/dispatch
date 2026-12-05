import { sameConversation, type PromptConversation } from "@dispatch/shared";
import type { Agent } from "@/components/app/types";
import type { Mentionable } from "@/lib/mentions";

export type DeliveryMode = "auto" | "queue" | "interrupt";

export type DeliveryAgent = Pick<
  Agent,
  "id" | "activity" | "currentTurn" | "inputState"
>;

export type RecipientTiming = {
  id: string;
  name: string;
  busy: boolean;
  interruptSupported: boolean;
  timing: "Now" | "Queued" | "Interrupt" | "Unavailable";
  reason: string;
};

export function recipientTimings(
  recipients: readonly Mentionable[],
  agents: readonly DeliveryAgent[],
  conversation: PromptConversation,
  mode: DeliveryMode,
  requiresNextTurn = false
): RecipientTiming[] {
  return recipients.map(({ id, name }) => {
    const agent = agents.find((item) => item.id === id);
    const busy =
      agent?.inputState?.active ??
      (!!agent?.currentTurn || agent?.activity === "working");
    // Persisted currentTurn can be stale and says nothing about steering support.
    const activeConversation = agent?.inputState?.conversation ?? null;
    const same = sameConversation(conversation, activeConversation);
    const unsupported = agent?.inputState?.steeringSupported !== true;
    const interruptSupported = agent?.inputState?.interruptSupported === true;
    const timing =
      busy && mode === "interrupt"
        ? interruptSupported
          ? "Interrupt"
          : "Unavailable"
        : busy && (mode === "queue" || requiresNextTurn || unsupported || !same)
          ? "Queued"
          : "Now";
    const reason = !busy
      ? "Ready for a new turn."
      : mode === "interrupt"
        ? interruptSupported
          ? "Stop current turn, then respond here."
          : "This recipient does not support interrupting active work."
        : unsupported
          ? "This session accepts messages after its current turn."
          : !activeConversation
            ? "Waiting for the active conversation to be confirmed."
            : requiresNextTurn
              ? "Images and commands need their own turn."
              : mode === "queue"
                ? "You chose to wait for the current turn to finish."
                : same
                  ? "Continues the active conversation."
                  : "Working in another conversation; this message starts its own turn next.";
    return { id, name, busy, interruptSupported, timing, reason };
  });
}
