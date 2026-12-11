import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
it("keeps the Linux entry on its privsep workspace composition", async () => {
  const main = await readFile(
    new URL("../src/program.ts", import.meta.url),
    "utf8"
  );
  const linux = main.slice(
    main.indexOf('argv[0] === "remote-runner"'),
    main.indexOf('argv[0] === "local-runner"')
  );
  expect(linux).toContain('await import("./cli.js")');
  expect(linux).toContain(
    "createWorkspacePreparation: createRemoteWorkspacePreparation"
  );
  expect(linux).not.toContain('import("./agents/workspace.js")');
});
