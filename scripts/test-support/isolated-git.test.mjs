import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const setup = new URL("./isolated-git.mjs", import.meta.url).href;

test("Git baseline replaces hostile host config and allows explicit test overrides", () => {
  const root = mkdtempSync(join(tmpdir(), "dispatch-git-baseline-"));
  try {
    const hooks = join(root, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(hooks, "pre-commit"), 0o755);
    const config = join(root, "host.gitconfig");
    writeFileSync(
      config,
      `[commit]\n gpgsign = true\n[core]\n hooksPath = ${hooks}\n[init]\n defaultBranch = hostile\n`
    );
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import ${JSON.stringify(setup)};
      import { execFileSync } from 'node:child_process';
      import assert from 'node:assert/strict';
      const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'baseline');
      assert.equal(git('show', '-s', '--format=%an <%ae>'), 'Dispatch Test <test@dispatch.invalid>');
      // Overrides installed by an individual test still take effect.
      process.env.GIT_CONFIG_GLOBAL = ${JSON.stringify(config)};
      assert.equal(git('config', '--get', 'commit.gpgsign'), 'true');
    `,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: config,
          GIT_CONFIG_SYSTEM: config,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: hooks,
          GIT_TEMPLATE_DIR: hooks,
          GIT_AUTHOR_NAME: "Host identity",
        },
        stdio: "pipe",
      }
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
