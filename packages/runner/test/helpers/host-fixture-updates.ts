/** Input for fake-engine lifecycle integration tests. */
export const hostFixtureUpdates = {
  watchStarted: {
    sessionUpdate: "async_task_state_update",
    asyncTaskId: "watch",
    state: "running",
  },
  watchCompleted: {
    sessionUpdate: "async_task_state_update",
    asyncTaskId: "watch",
    state: "completed",
  },
  lateWorkStarted: {
    sessionUpdate: "async_task_state_update",
    asyncTaskId: "new",
    state: "running",
  },
  lateWorkCompleted: {
    sessionUpdate: "async_task_state_update",
    asyncTaskId: "new",
    state: "completed",
  },
  engineTurnStarted: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "woke itself" },
  },
  engineTurnSettled: {
    sessionUpdate: "usage_update",
    used: 1,
    size: 10,
    cost: { amount: 0, currency: "USD" },
  },
  obsoleteJournalMessage: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "obsolete-journal-output" },
  },
} as const;
