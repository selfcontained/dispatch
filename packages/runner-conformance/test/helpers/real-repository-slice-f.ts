import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runCommand } from "../../../runner/src/workload/shared/lib/run-command.js";
export const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout;
export async function createRepositorySource(
  root: string,
  defaultBranch = "main"
) {
  const source = path.join(root, "source");
  const remote = path.join(root, "remote.git");
  const hosts = path.join(root, "hosts");
  const hookLog = path.join(root, "hooks");
  await mkdir(path.join(source, ".dispatch"), { recursive: true });
  await git(source, "init", "-q", "-b", defaultBranch);
  await git(source, "config", "user.name", "Test");
  await git(source, "config", "user.email", "test@example.test");
  await writeFile(path.join(source, "base.txt"), "base\n");
  await writeFile(
    path.join(source, ".dispatch/tools.json"),
    JSON.stringify({
      hooks: Object.fromEntries(
        ["stop", "archive"].map((hook) => [
          hook,
          {
            command: [
              "sh",
              "-c",
              'printf "%s\\n" "$1" >> "$2"',
              "sh",
              hook,
              hookLog,
            ],
          },
        ])
      ),
    })
  );
  return { source, remote, hosts, hookLog };
}
export async function publishRepository(
  root: string,
  source: string,
  remote: string
) {
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  await git(root, "clone", "-q", "--bare", source, remote);
  const repository = "https://github.com/fixture/archive";
  const config = path.join(root, "gitconfig");
  await runCommand("git", [
    "config",
    "--file",
    config,
    `url.file://${remote}.insteadOf`,
    repository,
  ]);
  return { repository, config };
}
