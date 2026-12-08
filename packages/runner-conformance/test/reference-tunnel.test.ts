import { expect, it } from "vitest";
import { runnerIdFromWire } from "@dispatch/runner-protocol/contract";
import { serveOperationSocket } from "../../runner/src/local/socket-server.js";
import { acceptRemoteRunner } from "../src/reference-client.js";
import { memoryEnrollment } from "./helpers/memory-enrollment.js";
import { dialTunnel } from "./helpers/tunnel.js";

it("the remote lane reference acceptor speaks the new carrier without runner processes", async () => {
  const enrolled = memoryEnrollment();
  const controller = acceptRemoteRunner(
    {
      key: enrolled.server.key,
      cert: enrolled.server.cert + enrolled.ca.cert,
      ca: enrolled.ca.cert,
    },
    { host: "127.0.0.1", runnerId: enrolled.id }
  );
  try {
    const io = await dialTunnel({
      endpoint: `https://127.0.0.1:${await controller.port}`,
      cert: enrolled.cert,
      key: enrolled.key,
      ca: enrolled.ca.cert,
    });
    io.on("error", () => {});
    serveOperationSocket(
      io,
      { kind: "enrolled" },
      {
        calls: {
          "runner.describe": async () => ({
            runnerId: runnerIdFromWire(enrolled.id),
            displayName: "reference",
            build: { version: "test" },
            protocol: 1,
            engines: [],
            capabilities: {},
          }),
          "engine.list": async () => ({ entries: [] }),
        },
      }
    );
    const { runner } = await controller.accepted;
    expect(runner.describe().displayName).toBe("reference");
    expect(await runner.call("engine.list", { refresh: false })).toEqual({
      entries: [],
    });
  } finally {
    await controller.close();
  }
});
