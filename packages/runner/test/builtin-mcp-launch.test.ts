import { expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pathFromWire,
  sessionFromWire,
  type Req,
} from "@dispatch/runner-protocol/contract";
import { writeLocalHostLaunch } from "../src/host/local-host-entry.js";

it.each(["new", "resumed", "job", "reviewer", "child"])(
  "writes a loopback MCP entry for a built-in %s session",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "builtin-mcp-"));
    try {
      const path =
        kind === "job"
          ? "/mcp/jobs/11111111-1111-1111-1111-111111111111/agt_test"
          : "/mcp/agt_test";
      const request: Req<"session.launch"> = {
        session: sessionFromWire("agt_test"),
        launchId: "test",
        directory: pathFromWire(dir),
        engine: "claude",
        model: null,
        effort: null,
        access: "full",
        resume: kind === "resumed" ? "saved-session" : null,
        systemText: null,
        firstText: null,
        overflowNotice: null,
        owner: null,
        env: {},
        mcp: [{ name: "dispatch", local: { path }, token: "scoped" }],
      };
      await expect(
        writeLocalHostLaunch(dir, request, undefined)
      ).rejects.toMatchObject({ code: "unavailable" });
      await writeLocalHostLaunch(
        dir,
        request,
        undefined,
        "http://127.0.0.1:12345"
      );
      const launch = JSON.parse(
        await readFile(join(dir, "launch.json"), "utf8")
      );
      expect(launch.mcp).toEqual({
        name: "dispatch",
        url: `http://127.0.0.1:12345${path}`,
        token: "scoped",
      });
      expect(launch.resumeSessionId).toBe(request.resume);
      // A restarted runner writes the newly supplied endpoint, never a saved web URL.
      await writeLocalHostLaunch(
        dir,
        { ...request, resume: "saved-session" },
        undefined,
        "http://127.0.0.1:12346"
      );
      const resumed = JSON.parse(
        await readFile(join(dir, "launch.json"), "utf8")
      );
      expect(resumed.mcp.url).toBe(`http://127.0.0.1:12346${path}`);
      expect(resumed.resumeSessionId).toBe("saved-session");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);
