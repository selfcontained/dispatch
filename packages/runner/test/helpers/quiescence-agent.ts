import { createFakeAcpAgent } from "./fake-acp-agent.js";
import { hostFixtureUpdates } from "./host-fixture-updates.js";

/** Engine-side fixture; consumers observe normalized host messages. */
export function createQuiescenceAgent() {
  const held = Promise.withResolvers<void>();
  const agent = createFakeAcpAgent({
    backgroundTasks: true,
    async turn(prompt, emit) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: prompt },
      });
      if (prompt.includes("hold-turn")) await held.promise;
      return "end_turn";
    },
  });
  function sessionId() {
    const session =
      agent.seen.newSession.at(-1) ?? agent.seen.resumeSession.at(-1);
    if (!session) throw new Error("Fixture has no active session");
    return "sessionId" in session ? session.sessionId : "sess_1";
  }
  return {
    child: agent.child,
    releaseTurn: () => held.resolve(),
    askPermission: () => agent.ask(sessionId()),
    update: (kind: keyof typeof hostFixtureUpdates) =>
      agent.wireUpdate(sessionId(), hostFixtureUpdates[kind]),
  };
}
