import { expect, it, vi } from "vitest";
import { runnerDirectory } from "../src/runners/directory.js";
import { runnerIdentities } from "../src/runners/identity.js";
import type { RemoteRunnerService } from "../src/runners/enrolled/service.js";
import {
  placementOf,
  runnerIdFromWire,
} from "@dispatch/runner-protocol/contract";

it.each(["ordinary", "resumed", "job", "reviewer", "child"])(
  "selects MCP by capability for %s; the built-in runner keeps its URL",
  (kind) => {
    const identity = vi.spyOn(runnerIdentities, "builtIn").mockReturnValue({
      id: "builtin",
      name: "Built in",
      builtIn: true,
      revoked: false,
    });
    try {
      for (const localMcp of [true, false]) {
        const remote = {
          originFor: () => "https://controller.invalid",
          runnerDescriptions: () => [
            {
              runnerId: runnerIdFromWire("remote"),
              displayName: "Remote",
              build: { version: "test" },
              protocol: 1,
              engines: [],
              capabilities: { localMcp },
            },
          ],
        } as unknown as RemoteRunnerService;
        const directory = runnerDirectory({
          remote,
          controllerMcpUrl: (id) => `http://controller/api/mcp/${id}`,
        });
        const run =
          kind === "job" ? "11111111-1111-1111-1111-111111111111" : undefined;
        const path = run ? `/mcp/jobs/${run}/agt_test` : "/mcp/agt_test";
        expect(
          directory.mcpUrl(
            placementOf(runnerIdFromWire("remote")),
            "agt_test",
            run
          )
        ).toEqual(
          localMcp
            ? { local: { path } }
            : `https://controller.invalid/api${path}`
        );
        expect(
          directory.mcpUrl(placementOf(runnerIdFromWire("builtin")), "agt_test")
        ).toBe("http://controller/api/mcp/agt_test");
      }
    } finally {
      identity.mockRestore();
    }
  }
);
