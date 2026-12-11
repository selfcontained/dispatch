import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Install before collecting tests so subprocesses, including product code under
// test, inherit the same baseline. Tests can still override any variable after
// setup (or pass an explicit child env) when exercising Git configuration.
const templates = mkdtempSync(join(tmpdir(), "dispatch-test-git-templates-"));
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TEMPLATE_DIR: templates,
  GIT_AUTHOR_NAME: "Dispatch Test",
  GIT_AUTHOR_EMAIL: "test@dispatch.invalid",
  GIT_COMMITTER_NAME: "Dispatch Test",
  GIT_COMMITTER_EMAIL: "test@dispatch.invalid",
});
// Command-scope config inherited from an enclosing shell can override even an
// empty global config. A test that needs it installs its own after setup.
delete process.env.GIT_CONFIG_COUNT;
delete process.env.GIT_CONFIG_PARAMETERS;
process.once("exit", () => rmSync(templates, { recursive: true, force: true }));
