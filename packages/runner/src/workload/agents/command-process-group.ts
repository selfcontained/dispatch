export const COMMAND_TERMINATION_GRACE_MS = 5_000;

type ProcessGroup = {
  signal: (signal: NodeJS.Signals) => void;
  alive: () => boolean;
};

/** Wait for all descendants, including ones that close their inherited pipes. */
export function terminateCommandGroup(group: ProcessGroup): Promise<void> {
  return new Promise((resolve, reject) => {
    group.signal("SIGTERM");
    let elapsed = 0;
    const check = () => {
      try {
        if (!group.alive()) {
          resolve();
          return;
        }
        if (elapsed === COMMAND_TERMINATION_GRACE_MS) group.signal("SIGKILL");
        if (elapsed >= COMMAND_TERMINATION_GRACE_MS + 1_000) {
          reject(
            new Error("Checkout process group did not exit after SIGKILL.")
          );
          return;
        }
        elapsed += 10;
        setTimeout(check, 10);
      } catch (error) {
        reject(error);
      }
    };
    check();
  });
}
