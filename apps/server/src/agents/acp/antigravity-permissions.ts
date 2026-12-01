import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

/**
 * ACP's default mode still honors the runner's native approval rules. Only
 * inspect the documented CLI preferences, never its account or token store.
 */
export async function verifyAntigravityApprovals(
  home: string | undefined
): Promise<void> {
  const diagnostic =
    "Restricted Antigravity agents require tool approvals. In the runner’s agy /config, choose Strict tool permissions, then retry.";
  if (!home || !path.isAbsolute(home)) throw new Error(diagnostic);
  try {
    const settings = await open(
      path.join(home, ".gemini", "antigravity-cli", "settings.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      if ((await settings.stat()).isFile()) {
        const preferences = JSON.parse(await settings.readFile("utf8"));
        // Request Review can inherit automatic approvals from shared and project grants.
        if (preferences?.toolPermission === "strict") return;
      }
    } finally {
      await settings.close();
    }
  } catch {
    // A parse error can quote the setting that failed. Keep its contents private.
  }
  throw new Error(diagnostic);
}
