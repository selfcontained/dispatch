import { existsSync } from "node:fs";
import path from "node:path";
import { runnerEmbedding } from "../embedding.js";

/**
 * The command that runs the host: the same executable as the server. Under
 * `bun src/main.ts` that is bun plus the script; a compiled binary is
 * itself. `DISPATCH_AGENT_HOST_COMMAND` (JSON array or whitespace-separated)
 * overrides both, for tests and e2e.
 */
export function hostCommand(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env.DISPATCH_AGENT_HOST_COMMAND;
  if (override) {
    try {
      const parsed = JSON.parse(override);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // Not JSON: a plain command line.
    }
    return override.split(/\s+/).filter(Boolean);
  }
  return selfCommand("agent-host");
}

/**
 * This executable plus one of its modes. Under `bun src/main.ts` that is bun
 * plus the script; a compiled binary is itself. Both the agent host and the
 * bundled ACP adapters are modes of this binary, so both are spawned this way.
 */
export function selfCommand(mode: string): string[] {
  const script = process.argv[1];
  if (script && /\.[cm]?[jt]s$/.test(script) && existsSync(script)) {
    return [process.execPath, script, mode];
  }
  return [process.execPath, mode];
}

/**
 * Wrap a command so it runs through the user's login shell: the host, and
 * so the engine, gets the PATH, ssh agent and tool config the user's own
 * shell has.
 */
export function loginShellCommand(
  command: string[],
  shell = process.env.SHELL || "/bin/bash",
  fallbackPath?: string
): { bin: string; args: string[] } {
  const base = path.basename(shell);
  // The embedding's profile files hold agent-session overrides; they are
  // read after the login profile so they win.
  const { profileFiles } = runnerEmbedding();
  const posixProfile = profileFiles
    .map((file) => `[ -f "${file}" ] && . "${file}"; `)
    .join("");
  const fishProfile = profileFiles
    .map((file) => `test -f "${file}"; and source "${file}"; `)
    .join("");
  const extraArgs = fallbackPath ? [fallbackPath] : [];
  if (base === "fish") {
    const appendPath = fallbackPath
      ? 'set -gx PATH $PATH (string split : -- "$argv[1]"); set -e argv[1]; '
      : "";
    return {
      bin: shell,
      args: [
        "-lc",
        fishProfile + appendPath + "exec $argv",
        ...extraArgs,
        ...command,
      ],
    };
  }
  const appendPath = fallbackPath
    ? 'export PATH="${PATH:+$PATH:}$1"; shift; '
    : "";
  return {
    bin: ["bash", "zsh", "sh"].includes(base) ? shell : "/bin/bash",
    args: [
      "-lc",
      posixProfile + appendPath + 'exec "$@"',
      "dispatch-agent-host",
      ...extraArgs,
      ...command,
    ],
  };
}
