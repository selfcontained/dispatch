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
  let settings;
  try {
    settings = await open(
      path.join(home, ".gemini", "antigravity-cli", "settings.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch (error) {
    // With no preferences file, agy uses request-review with no allow rules.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(diagnostic);
  }
  try {
    if (!(await settings.stat()).isFile()) throw new Error(diagnostic);
    const value = JSON.parse(await settings.readFile("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(diagnostic);
    if (value.toolPermission === "strict") return;
    if (
      value.toolPermission !== undefined &&
      value.toolPermission !== "request-review"
    )
      throw new Error(diagnostic);
    if (
      value.permissions !== undefined &&
      (!value.permissions ||
        typeof value.permissions !== "object" ||
        Array.isArray(value.permissions))
    )
      throw new Error(diagnostic);
    const allow = value.permissions?.allow;
    if (allow !== undefined && (!Array.isArray(allow) || allow.length > 0))
      throw new Error(diagnostic);
  } catch {
    // A parse error can quote the setting that failed. Keep its contents private.
    throw new Error(diagnostic);
  } finally {
    await settings.close();
  }
}
