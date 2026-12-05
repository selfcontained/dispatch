import { execFileSync } from "node:child_process";
import { mkdir, symlink } from "node:fs/promises";
import { delimiter, join } from "node:path";

const ambientPath = process.env.PATH;
const ambient = new Set((ambientPath ?? "").split(delimiter));

// Resolve required tools before a test restricts the controller's service PATH.
const runtimes = ["node", "bun", "git"].flatMap((name) => {
  try {
    const executable =
      name === "node" && !process.versions.bun
        ? process.execPath
        : execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim();
    return [[name, executable] as const];
  } catch (error) {
    // The prepared child may deliberately have no Git on its PATH.
    if (name === "git") return [];
    throw error;
  }
});

/** Public CLI fixtures get system tools and selected runtimes, never host engines. */
export async function preparePublicRunnerEnvironment(
  env: Record<string, string>
) {
  const home = env.HOME;
  if (!home) throw new Error("Public runner fixture requires an isolated HOME");
  const bin = join(home, ".fixture-bin");
  await mkdir(bin, { recursive: true });
  const systemTools =
    env.PATH === undefined ||
    env.PATH === ambientPath ||
    env.PATH.split(delimiter).some(
      (dir) => dir === "/usr/bin" || dir === "/bin"
    );
  for (const [name, executable] of runtimes) {
    // Tests that deliberately remove Git must keep their restricted PATH.
    if (name === "git" && !systemTools) continue;
    await symlink(executable, join(bin, name)).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const explicit = (env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir && !ambient.has(dir));
  const path =
    env.PATH === ambientPath || env.PATH === undefined
      ? [bin, "/usr/bin", "/bin"]
      : [
          ...(env.PATH ?? "")
            .split(delimiter)
            .filter(
              (dir) =>
                dir &&
                (!ambient.has(dir) || dir === "/usr/bin" || dir === "/bin")
            ),
          bin,
        ];
  const launch = {
    filesRoot: home,
    helperBin: bin,
    env: {},
    ...JSON.parse(env.RUNNER_LOCAL_LAUNCH ?? "{}"),
  };
  // Engine discovery also searches fixed system install directories beyond PATH.
  // Absolute missing defaults prevent that fallback; engine tests supply their own bins.
  const adapter = launch.bins?.adapter;
  launch.bins = Object.fromEntries(
    ["claude", "codex", "opencode", "antigravity"].map((engine) => {
      const key = `${engine}Bin`;
      const configured = launch.bins?.[key];
      const defaultName = engine === "antigravity" ? "agy" : engine;
      return [
        key,
        configured && (configured !== defaultName || explicit.length)
          ? configured
          : join(home, ".fixture-uninstalled", engine),
      ];
    })
  );
  if (adapter) launch.bins.adapter = adapter;
  return {
    ...env,
    DISPATCH_TEST_RUNNER_ENVIRONMENT: "1",
    HOME: home,
    CODEX_HOME: env.CODEX_HOME ?? join(home, ".codex"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL ?? join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    PATH: path.join(delimiter),
    RUNNER_LOCAL_LAUNCH: JSON.stringify(launch),
  };
}
