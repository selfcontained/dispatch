/** App fixtures speak the public session.attach contract, using their own socket paths. */
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Duplex } from "node:stream";
import {
  operationOutcome,
  RunnerCallError,
  sessionToWire,
  sessionHandle,
  type OpName,
} from "@dispatch/runner-protocol/contract";
import type { AcpRuntimeDeps } from "./acp-runtime.js";
type Peer = NonNullable<ReturnType<NonNullable<AcpRuntimeDeps["localRunner"]>>>;
export const fixtureSessionSocket = (directory: string) =>
  path.join(directory, "q");
export const encodeFixtureMessage = (value: unknown) =>
  JSON.stringify(value) + "\n";
export function fixtureJsonLines<T>() {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  return (chunk: Buffer | string): T[] => {
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    const frames: T[] = [];
    let end: number;
    while ((end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (line.trim()) frames.push(JSON.parse(line) as T);
    }
    return frames;
  };
}
export function attachedContractHost(channel: Duplex) {
  return { info: {}, channel };
}
/** Lifecycle observations are fixture inputs; this peer does not inspect host records. */
export function scriptedSessionRunner(
  root: string,
  session: string,
  legacyControllerMcp: boolean | (() => boolean) = false
) {
  const expected = (request: unknown) => {
    if (
      !request ||
      typeof request !== "object" ||
      !("session" in request) ||
      !sessionHandle.check(request.session) ||
      sessionToWire(request.session) !== session
    )
      throw new RunnerCallError({
        code: "not_found",
        message: "Unknown fixture session",
      });
  };
  const peer: Peer = {
    async call(op, request) {
      expected(request);
      return operationOutcome(op as OpName, async () => {
        if (op === "session.alive") {
          const legacy =
            typeof legacyControllerMcp === "function"
              ? legacyControllerMcp()
              : legacyControllerMcp;
          return {
            state: "live",
            ...(legacy && { legacyControllerMcp: true }),
          };
        }
        if (
          [
            "session.launch",
            "session.stop",
            "session.discard",
            "session.retire",
          ].includes(op)
        )
          return {};
        throw new RunnerCallError({
          code: "unsupported",
          message: `Unexpected fixture operation ${op}`,
        });
      }) as never;
    },
    async openStream(op, request) {
      if (op !== "session.attach")
        throw new Error(`Unexpected fixture stream ${op}`);
      expected(request);
      const channel = net.createConnection(
        fixtureSessionSocket(path.join(root, session))
      );
      await once(channel, "connect");
      return attachedContractHost(channel) as never;
    },
  };
  return () => peer;
}
