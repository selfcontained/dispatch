import { isAbsolute, sep } from "node:path";
import { resolveTilde } from "../workload/shared/lib/resolve-tilde.js";
import type { WorkspacePort } from "../platform/types.js";

/** The embedding supplies the base once; remote runners retain their own context. */
export function withPathContext(
  workspace: WorkspacePort,
  base: string | undefined
): WorkspacePort {
  const resolve = workspace.resolvePath?.bind(workspace);
  if (!base || !resolve) return workspace;
  return {
    ...workspace,
    async resolvePath(raw, options) {
      if (!options?.absolute && !options?.projectRoot)
        return resolve(raw, options);
      const expanded = resolveTilde(raw);
      // Prefix rather than normalize: realpath must retain the kernel's symlink/.. rules.
      const rooted =
        expanded && !isAbsolute(expanded)
          ? `${base}${sep}${expanded}`
          : expanded;
      const result = await resolve(rooted, options);
      const message = result.projectRootError;
      const suffix = ` '${rooted}'`;
      if (
        message &&
        rooted !== expanded &&
        /^[A-Z][A-Z0-9_]+: .*?, (?:realpath|lstat) '/.test(message) &&
        message.endsWith(suffix)
      )
        return {
          ...result,
          projectRootError: message.slice(0, -suffix.length) + ` '${expanded}'`,
        };
      return result;
    },
  };
}
