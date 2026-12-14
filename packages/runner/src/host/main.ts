import {
  journalEntry,
  SESSION_EVENTS_VERSION,
} from "@dispatch/runner-protocol/contract";
import { HOST_SESSION_PROTOCOL_VERSION } from "@dispatch/runner-protocol/host";
import { profileFilesLabel } from "../embedding.js";
import { sessionCommandId } from "@dispatch/runner-protocol";
import { applyLaunchEffort } from "./launch-effort.js";
import { applyLaunchSpeed } from "./launch-speed.js";
import { firstPromptContext } from "./first-prompt.js";
import type { HostSearchPath } from "./types.js";
/**
 * `<binary> agent-host --state <dir>`: the process that owns one agent's
 * ACP session. It spawns the engine adapter, holds its stdio for its whole
 * life, journals every event, and serves its client over a Unix socket.
 * It is deliberately dumb: one session, one prompt at a time, no queue and
 * no policy. Everything product-specific arrives as input: the launch file
 * in its directory and the build its caller names. See
 * docs/design/acp-runtime.md.
 */
import {
  existsSync,
  renameSync,
  appendFileSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import {
  AcpDriver,
  type DriverEvent,
  type DriverProcessOwnership,
  type CallerSource,
  resolveExecutable,
  TEARDOWN_STEP_MS,
} from "./driver.js";
import { openCodeInstructionsEnv } from "./opencode-instructions.js";
import { buildHostEnv } from "./host-env.js";
import { engineCompatibilityError } from "./engine-compatibility.js";
import { engineSpecFor, launchedBin } from "./engine-spec.js";
import {
  type ClientMessage,
  encodeMessage,
  type HostLaunch,
  type HostMessage,
  hostFile,
  type JournalEntry,
  ndjsonDecoder,
  parseClientMessage,
} from "@dispatch/runner-client/host-framing";

/** What the caller supplies besides the state directory. */
export type AgentHostOptions = {
  ownership: DriverProcessOwnership;
  engineVersion: (bin: string) => Promise<string | null>;
  /** The build this host runs, reported to clients that set an instance ID. */
  build: { version: string; revision: string | null };
  /** How the engine CLI is found and the engine's PATH is extended. */
  searchPath: HostSearchPath;
};

/** A launch's host instance ID is a version 4 UUID. */
function isHostInstanceId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      value
    )
  );
}

/** How long a crashed engine's host stays up so the server can read the exit. */
const EXIT_LINGER_MS = 2_000;

function log(
  level: "info" | "warn" | "error" | "debug",
  obj: unknown,
  msg: string
) {
  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    msg,
    ...(typeof obj === "object" && obj !== null ? obj : { detail: obj }),
  });
  process.stderr.write(`${line}\n`);
}

const logger = {
  info: (obj: Record<string, unknown>, msg: string) => log("info", obj, msg),
  warn: (obj: Record<string, unknown>, msg: string) => log("warn", obj, msg),
  error: (obj: Record<string, unknown>, msg: string) => log("error", obj, msg),
  debug: (obj: Record<string, unknown>, msg: string) => log("debug", obj, msg),
};

function parseArgs(argv: string[]): { stateDir: string } {
  const index = argv.indexOf("--state");
  const stateDir = index >= 0 ? argv[index + 1] : undefined;
  if (!stateDir) {
    throw new Error("usage: agent-host --state <dir>");
  }
  return { stateDir: path.resolve(stateDir) };
}

/** Append-only event log. Validate the whole retained history before adopting it. */
export class Journal {
  private seq = 0;
  readonly id: string;
  readonly retiredFile?: string;

  constructor(
    private readonly file: string,
    idFile: string,
    agentId: string
  ) {
    let entries: JournalEntry[] = [];
    let retainedId: string | undefined;
    if (existsSync(file)) {
      const lines = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim());
      const firstLine = lines[0] ?? "";
      let valid = true;
      for (const line of lines) {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          valid = false;
          break;
        }
        if (!journalEntry.check(value)) {
          valid = false;
          break;
        }
        const entry = value as JournalEntry;
        // ID-less histories adopt the hash of their original first row. New
        // appends carry that identity; omitted IDs retain the same meaning.
        retainedId ??=
          entry.journalId ??
          `legacy-${createHash("sha256").update(firstLine).digest("hex")}`;
        if (
          !Number.isSafeInteger(entry.seq) ||
          entry.seq !== entries.length + 1 ||
          entry.event.agentId !== agentId ||
          (entry.journalId !== undefined && entry.journalId !== retainedId) ||
          (entry.journalId !== undefined && !entry.journalId)
        ) {
          valid = false;
          break;
        }
        entries.push(entry);
      }
      if (!valid) {
        // Rollback can append v1 events after a valid v2 prefix. Keep the
        // original as evidence; never skip an invalid row inside a history.
        this.retiredFile = `${file}.retired-${randomUUID()}`;
        renameSync(file, this.retiredFile);
        entries = [];
      }
    }
    this.seq = entries.at(-1)?.seq ?? 0;
    this.id = entries.length && retainedId ? retainedId : randomUUID();
    // Rebuild a lost sidecar from a valid journal. Empty/retired histories
    // get a fresh identity even if a sidecar or prompt receipts survived.
    writeFileSync(idFile, `${this.id}\n`, { mode: 0o600 });
  }

  get lastSeq(): number {
    return this.seq;
  }

  append(event: DriverEvent): JournalEntry {
    const entry: JournalEntry = {
      v: SESSION_EVENTS_VERSION,
      seq: ++this.seq,
      at: new Date().toISOString(),
      event,
      journalId: this.id,
    };
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return entry;
  }

  /** Construction validated this history; the host is its sole writer. */
  after(fromSeq: number): JournalEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as JournalEntry)
      .filter((entry) => entry.seq > fromSeq);
  }
}

async function main(argv: string[], options: AgentHostOptions): Promise<void> {
  const { stateDir } = parseArgs(argv);
  await mkdir(stateDir, { recursive: true });
  const launch = JSON.parse(
    await readFile(hostFile(stateDir, "launch"), "utf8")
  ) as HostLaunch;
  const { agentId } = launch;
  const hostIdentity = {
    hostInstanceId: isHostInstanceId(launch.hostInstanceId)
      ? launch.hostInstanceId
      : randomUUID(),
    hostBuild: options.build,
  };
  await writeFile(hostFile(stateDir, "pid"), `${process.pid}\n`);
  const journal = new Journal(
    hostFile(stateDir, "journal"),
    hostFile(stateDir, "journalId"),
    agentId
  );

  // These receipts belong to this journal. A claimed operation may have
  // reached the provider even if the adapter never acknowledged pickup.
  const receipts = new Map<string, "claimed" | "accepted" | "interrupted">();
  const receiptFile = hostFile(stateDir, "receipts");
  function recordReceipt(
    id: string,
    state: "claimed" | "accepted" | "interrupted"
  ) {
    appendFileSync(
      receiptFile,
      JSON.stringify({ journalId: journal.id, id, state }) + "\n",
      { mode: 0o600, flush: true }
    );
    receipts.set(id, state);
  }
  try {
    for (const line of readFileSync(receiptFile, "utf8").trim().split("\n")) {
      if (!line) continue;
      const receipt = JSON.parse(line);
      if (receipt.journalId === journal.id)
        receipts.set(receipt.id, receipt.state);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // Recover before listening or starting the adapter: neither may open a new
  // turn until the previous process's durable history has been reconciled.
  const marker = hostFile(stateDir, "turnActive");
  if (existsSync(marker)) {
    const history = journal.after(0).reverse();
    const lastTurn = history.find((entry) => entry.event.type === "turn");
    const lastStart = history.find(
      (entry) => entry.event.type === "turn" && entry.event.state === "started"
    );
    let promptId: string | undefined;
    try {
      const saved = JSON.parse(readFileSync(marker, "utf8"));
      if (saved.journalId === journal.id) promptId = saved.promptId;
    } catch {
      // Older hosts wrote an empty marker. Their most recent receipt belongs
      // to the open prompt (engine-originated turns have no prompt receipt).
      if (
        lastStart?.event.type === "turn" &&
        lastStart.event.state === "started" &&
        lastStart.event.origin === "prompt"
      )
        promptId = [...receipts.keys()].at(-1);
    }
    if (lastTurn?.event.type === "turn" && lastTurn.event.state === "started") {
      journal.append({
        type: "turn",
        agentId,
        state: "settled",
        stopReason: "cancelled",
        error: "Host interrupted while the turn was open.",
      });
      if (promptId) recordReceipt(promptId, "interrupted");
    } else if (
      lastTurn?.event.type === "turn" &&
      lastTurn.event.state === "settled" &&
      lastTurn.event.error === "Host interrupted while the turn was open." &&
      promptId
    ) {
      // A second crash between the journal append and receipt/marker cleanup.
      recordReceipt(promptId, "interrupted");
    }
    rmSync(marker, { force: true });
  }

  // The engine child's environment: the host's own (a login shell's), the
  // launch's additions, and the embedding's bin directories ahead on PATH.
  const { searchPath } = options;
  const childEnv = buildHostEnv(launch, stateDir, searchPath);
  // Record only executable lookup context, never the full environment (tokens).
  logger.info(
    { agentId, engine: launch.engine, path: childEnv.PATH },
    `Agent executable search PATH; configure additional runtimes in ${profileFilesLabel()}`
  );

  let lease: { socket: net.Socket; id: string } | null = null;
  let activePromptId: string | undefined;
  let submittedPrompts = 0;
  let mutatingRequests = 0;
  const driver = new AcpDriver({
    ownership: options.ownership,
    logger,
    resolveBinary: (bin, env) =>
      resolveExecutable(bin, env, searchPath.isPackageBinDir),
    onPermissions: (_id, requests) => {
      if (requests.length) lease = null;
      send(client, { type: "permissions", requests });
    },
  });
  // The adapters find the host CLI through an env var that wants an absolute
  // path; a bare name from config is looked up on the child's PATH here.
  // Only the launched engine's CLI matters; one that cannot be found fails
  // the launch in engineSpecFor rather than letting the adapter pick its own.
  const bins = { ...launch.bins };
  const absolute = async (bin: string | null) =>
    bin && !bin.includes("/")
      ? resolveExecutable(bin, childEnv, searchPath.isPackageBinDir).catch(
          () => null
        )
      : bin;
  if (launch.engine === "claude") {
    bins.claudeBin = (await absolute(bins.claudeBin)) ?? "";
  } else if (launch.engine === "antigravity") {
    bins.antigravityBin = await absolute(bins.antigravityBin ?? "agy");
  } else if (launch.engine === "opencode") {
    bins.opencodeBin = await absolute(bins.opencodeBin ?? "opencode");
  } else {
    bins.codexBin = await absolute(bins.codexBin);
  }

  // One client at a time; the newest connection wins.
  let client: net.Socket | null = null;
  // Connections that have said hello. A client is welcomed in reply to its
  // hello; the start-up welcome is only for one that did so before the
  // engine was up, or it would get two running welcomes.
  const greeted = new WeakSet<net.Socket>();
  let openTurn: {
    seq: number;
    startedAt: string;
    source?: CallerSource;
  } | null = null;
  let running = false;
  let sessionId = "";
  let resumed = false;
  let shuttingDown = false;
  /** Hold pre-override startup settings until model, effort, and speed settle. */
  let startupSettled = false;
  let pendingStartupSettings: DriverEvent | null = null;
  /** Set when the engine failed to start; told to every client that asks. */
  let startupError: string | null = null;

  const send = (socket: net.Socket | null, message: HostMessage) => {
    if (!socket || socket.destroyed) return;
    socket.write(encodeMessage(message));
  };

  const recordEvent = (event: DriverEvent) => {
    // Shutdown owns the final boundary. Late adapter callbacks cannot open a
    // fresh turn or settle one that shutdown has already closed.
    if (
      shuttingDown &&
      event.type === "turn" &&
      (event.state === "started" || !openTurn)
    )
      return;
    if (!startupSettled && event.type === "settings") {
      pendingStartupSettings = event;
      return;
    }
    const entry = journal.append(
      event.type === "settings"
        ? { ...event, source: bins.adapter ? "override" : "engine" }
        : event
    );
    if (event.type === "turn") {
      if (event.state === "started") lease = null;
      openTurn =
        event.state === "started"
          ? { seq: entry.seq, startedAt: entry.at, source: event.source }
          : null;
    }
    if (event.type === "exit") {
      running = false;
      openTurn = null;
    }
    if (event.type === "turn" || event.type === "exit") {
      const marker = hostFile(stateDir, "turnActive");
      try {
        if (openTurn)
          writeFileSync(
            marker,
            JSON.stringify({
              journalId: journal.id,
              seq: openTurn.seq,
              promptId:
                event.type === "turn" &&
                event.state === "started" &&
                event.origin === "prompt"
                  ? activePromptId
                  : undefined,
            }),
            { mode: 0o600 }
          );
        else rmSync(marker, { force: true });
      } catch {
        // Telemetry must never interrupt event delivery.
      }
    }
    if (client && greeted.has(client))
      send(client, { type: "event", ...entry });
    if (event.type === "exit" && !shuttingDown) {
      // The engine died on its own. Give the server a moment to read the
      // exit event, then go: a host with no engine has nothing to serve,
      // and the server marks the agent from the closed socket.
      setTimeout(() => process.exit(event.code === 0 ? 0 : 1), EXIT_LINGER_MS);
    }
  };
  driver.onEvent(recordEvent);

  // A session id the host itself recorded outlives the launch file's: a
  // restarted host resumes the session it opened, not the one the server
  // knew about when it first launched.
  let resume = launch.resumeSessionId;
  try {
    const saved = JSON.parse(
      await readFile(hostFile(stateDir, "session"), "utf8")
    ) as { sessionId?: string };
    if (saved.sessionId) resume = saved.sessionId;
  } catch {
    // No saved session.
  }

  const socketPath = hostFile(stateDir, "socket");
  await unlink(socketPath).catch(() => {});
  const server = net.createServer((socket) => {
    const claim = () => {
      if (client !== socket) {
        lease = null;
        client?.destroy();
      }
      client = socket;
    };
    // Runner inventory connects only to read kernel peer credentials.
    // Keep the existing client until the new connection sends a command.
    let claimed = false;
    const rejectCommand = (id?: string) =>
      send(socket, { type: "error", id, message: "Invalid host command." });
    const decode = ndjsonDecoder<unknown>(() => rejectCommand());
    socket.on("data", (chunk) => {
      for (const value of decode(chunk)) {
        const message = parseClientMessage(value);
        if (!message) {
          rejectCommand(sessionCommandId(value));
          continue;
        }
        if (!claimed) {
          claim();
          claimed = true;
        }
        void handle(socket, message).catch((err) => {
          logger.warn({ err: String(err) }, "host: message handler failed");
        });
      }
    });
    socket.on("error", (err) => {
      logger.debug({ err: String(err) }, "host: client socket error");
    });
    socket.on("close", () => {
      if (lease?.socket === socket) lease = null;
      if (client === socket) client = null;
    });
  });

  const idle = () =>
    running &&
    !shuttingDown &&
    !openTurn &&
    submittedPrompts === 0 &&
    mutatingRequests === 0 &&
    driver.getPermissions(agentId).length === 0 &&
    driver.isBackgroundIdle(agentId);

  async function handle(socket: net.Socket, message: ClientMessage) {
    if (socket !== client || shuttingDown) return;
    switch (message.type) {
      case "hello": {
        if (message.events.version !== SESSION_EVENTS_VERSION) {
          send(socket, {
            type: "error",
            message: "Unsupported session events version",
          });
          socket.end();
          return;
        }
        greeted.add(socket);
        send(socket, {
          type: "welcome",
          session: driver.getSessionIdentity(agentId),
          sessionProtocolVersion: HOST_SESSION_PROTOCOL_VERSION,
          ...hostIdentity,
          agentId,
          engine: launch.engine,
          sessionId,
          resumed,
          running,
          mcpInventorySupported: driver.supportsMcpInventory(agentId),
          backgroundWorkSupported: true,
          steeringSupported: driver.supportsSteering(agentId),
          interruptSupported: true,
          promptReceiptSupported: true,
          quiesceSupported: true,
          replayCompleteSupported: true,
          turn: openTurn,
          journalSeq: journal.lastSeq,
          journalId: journal.id,
          commands: driver.getCommands(agentId) ?? [],
          settings: driver.getConfigOptions(agentId) ?? [],
          permissions: driver.getPermissions(agentId),
        });
        const fromSeq =
          (message.journalId && message.journalId !== journal.id) ||
          message.fromSeq > journal.lastSeq
            ? 0
            : message.fromSeq;
        for (const entry of journal.after(fromSeq)) {
          send(socket, { type: "event", ...entry });
        }
        if (message.replayComplete) send(socket, { type: "replay_complete" });
        if (startupError)
          send(socket, { type: "error", message: startupError });
        return;
      }
      case "quiesce": {
        const canLease = !lease && idle();
        if (canLease) lease = { socket, id: message.id };
        send(socket, {
          type: "quiesce_result",
          id: message.id,
          state: canLease ? "idle" : "busy",
        });
        return;
      }
      case "release_quiesce":
        if (lease?.socket === socket && lease.id === message.id) lease = null;
        return;
      case "background_work": {
        const result =
          running && message.sessionId === sessionId
            ? driver.getBackgroundWork(agentId)
            : { status: "offline" as const, items: [] };
        send(socket, {
          type: "background_work_result",
          id: message.id,
          result,
        });
        return;
      }
      case "mcp_inventory": {
        const result =
          running && message.sessionId === sessionId
            ? await driver.getMcpInventory(agentId)
            : { agentId, status: "offline" as const, inventory: null };
        send(socket, { type: "mcp_inventory_result", id: message.id, result });
        return;
      }
      case "ping":
        send(socket, { type: "pong" });
        return;
      case "prompt_receipt": {
        const state = receipts.get(message.id);
        send(socket, {
          type: "prompt_receipt_result",
          id: message.id,
          journalId: journal.id,
          state:
            message.journalId === journal.id
              ? state === "interrupted"
                ? "claimed"
                : (state ?? "unclaimed")
              : "rotated",
          // Keep old decoders safe: an interrupted submission must not replay.
          ...(message.journalId === journal.id && state === "interrupted"
            ? { outcome: "interrupted" as const }
            : {}),
        });
        return;
      }
      case "prompt": {
        if (message.journalId) {
          const previous = receipts.get(message.id);
          if (
            message.journalId !== journal.id ||
            previous === "claimed" ||
            previous === "interrupted"
          ) {
            send(socket, {
              type: "error",
              id: message.id,
              message: "Prompt execution is unknown; do not resubmit.",
            });
            return;
          }
          if (previous === "accepted") {
            send(socket, { type: "prompt_accepted", id: message.id });
            return;
          }
        }
        if (!running) {
          send(socket, {
            type: "error",
            id: message.id,
            message: "the engine is not running",
          });
          return;
        }
        if (lease) {
          send(socket, { type: "prompt_deferred", id: message.id });
          return;
        }
        // A turn the engine started itself raced this prompt: hand it back
        // to the server's queue rather than hold it here unacknowledged.
        if (openTurn && driver.hasEngineInitiatedTurn(agentId)) {
          send(socket, { type: "prompt_deferred", id: message.id });
          return;
        }
        if (openTurn || submittedPrompts) {
          send(socket, { type: "error", id: message.id, message: "busy" });
          return;
        }
        // The driver emits the turn's start, settle and error events; the
        // ack only says the adapter has the request.
        if (message.journalId) recordReceipt(message.id, "claimed");
        submittedPrompts++;
        // Reserve the slot before handing off to the driver, which may
        // itself wait for an engine-originated turn before opening ours.
        const submit = async () => {
          if (shuttingDown) return;
          activePromptId = message.journalId ? message.id : undefined;
          await driver.prompt(
            agentId,
            message.text,
            () => {
              if (message.journalId) recordReceipt(message.id, "accepted");
              send(socket, { type: "prompt_accepted", id: message.id });
            },
            message.source,
            message.images
          );
        };
        const pending = Promise.resolve().then(submit);
        void pending
          .catch((err) => {
            logger.warn({ err: String(err) }, "host: turn failed");
          })
          .finally(() => {
            activePromptId = undefined;
            submittedPrompts--;
          });
        return;
      }
      case "steer": {
        if (lease) {
          send(socket, {
            type: "error",
            id: message.id,
            message: "Host is quiesced.",
          });
          return;
        }
        mutatingRequests++;
        try {
          const outcome = await driver.steer(
            agentId,
            message.text,
            message.source
          );
          send(socket, { type: "steer_result", id: message.id, outcome });
        } catch (err) {
          send(socket, { type: "error", id: message.id, message: String(err) });
        } finally {
          mutatingRequests--;
        }
        return;
      }
      case "interrupt": {
        try {
          // No await between checking the turn identity and invoking cancel.
          // A stale request must never cancel a later unrelated turn.
          if (running && openTurn?.seq === message.turnSeq)
            await driver.cancel(agentId);
          send(socket, { type: "interrupt_result", id: message.id });
        } catch (err) {
          send(socket, { type: "error", id: message.id, message: String(err) });
        }
        return;
      }
      case "cancel":
        if (running) await driver.cancel(agentId).catch(() => {});
        return;
      case "answer_permission": {
        try {
          driver.answerPermission(agentId, message.requestId, message.optionId);
          send(socket, { type: "permission_answered", id: message.id });
        } catch (err) {
          send(socket, {
            type: "error",
            id: message.id,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
      case "set_config": {
        if (!running) {
          send(socket, {
            type: "error",
            id: message.id,
            message: "the engine is not running",
          });
          return;
        }
        // The driver emits the `config` event that tells the server what the
        // engine runs now; the reply only says the engine took it.
        if (lease) {
          send(socket, {
            type: "error",
            id: message.id,
            message: "Host is quiesced.",
          });
          return;
        }
        mutatingRequests++;
        try {
          const options = await driver.setConfigOption(
            agentId,
            message.configId,
            message.value
          );
          send(socket, {
            type: "config_set",
            id: message.id,
            settings: options,
          });
        } catch (err) {
          send(socket, {
            type: "error",
            id: message.id,
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          mutatingRequests--;
        }
        return;
      }
      case "shutdown": {
        if ("quiesceId" in message) {
          const ownLease =
            lease?.socket === socket && lease.id === message.quiesceId;
          const accepted = ownLease && idle();
          if (ownLease) lease = null;
          send(socket, {
            type: "quiesce_shutdown_result",
            id: message.quiesceId,
            accepted,
          });
          if (accepted) await shutdown("graceful");
        } else {
          if (message.idleOnly && openTurn) return;
          await shutdown(message.force ? "SIGKILL" : "graceful");
        }
        return;
      }
    }
  }

  async function shutdown(mode: "graceful" | "SIGKILL"): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ agentId, mode }, "host: shutting down");
    if (mode === "graceful") {
      await Promise.race([
        driver.stop(agentId),
        new Promise((resolve) => setTimeout(resolve, TEARDOWN_STEP_MS * 4)),
      ]);
    }
    // A deliberate stop is a cancellation, even when the engine never gets
    // time to emit its own end signal. Persist it before killing the child.
    if (openTurn) {
      recordEvent({
        type: "turn",
        agentId,
        state: "settled",
        stopReason: "cancelled",
      });
    }
    driver.killAll();
    server.close();
    await unlink(socketPath).catch(() => {});
    await unlink(hostFile(stateDir, "pid")).catch(() => {});
    process.exit(0);
  }

  process.on("SIGTERM", () => void shutdown("graceful"));
  process.on("SIGINT", () => void shutdown("graceful"));

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  logger.info({ agentId, socketPath }, "host: listening");

  try {
    const spec = engineSpecFor(launch.engine, bins, launch.fullAccess ?? true);
    const engineCli = launchedBin(launch.engine, bins);
    // Which CLI, and which release of it, decides the models on offer: say
    // so in the host log, where a missing model gets investigated.
    if (engineCli && !bins.adapter) {
      const version = await options.engineVersion(engineCli);
      const incompatibility = engineCompatibilityError(launch.engine, version);
      if (incompatibility) throw new Error(incompatibility);
      logger.info(
        {
          agentId,
          engine: launch.engine,
          cli: engineCli,
          version: await options.engineVersion(engineCli),
        },
        "host: engine CLI"
      );
    }
    const session = await driver.start({
      agentId,
      cwd: launch.cwd,
      engine: spec,
      effort: resume ? null : (launch.effort ?? null),
      model: launch.model,
      systemPromptAppend:
        spec.guidanceDelivery === "system_prompt" ? launch.systemPrompt : null,
      firstPromptAppend: firstPromptContext(
        spec.guidanceDelivery,
        launch.systemPrompt,
        launch.firstText
      ),
      mcp: launch.mcp,
      sessionId: resume,
      env:
        spec.guidanceDelivery === "instructions_file"
          ? await openCodeInstructionsEnv(
              hostFile(stateDir, "instructions"),
              launch.systemPrompt,
              childEnv
            )
          : childEnv,
    });
    sessionId = session.sessionId;
    resumed = session.resumed;
    const speedResumeHandler = resume
      ? {
          onError: (err: unknown) =>
            logger.warn(
              { agentId, speed: launch.speed, err: String(err) },
              "host: saved speed is unavailable; keeping engine settings on resume"
            ),
        }
      : undefined;
    // Clear an inherited engine-default speed before switching models: if the
    // target model hides the speed option (e.g. Codex switching off a Fast-capable
    // default model), clearing it here prevents speedTier from resurfacing later.
    if (launch.speed == null || launch.speed === "standard") {
      await applyLaunchSpeed(
        driver,
        agentId,
        launch.engine,
        launch.speed,
        speedResumeHandler
      );
    }
    // OpenCode applies and verifies the chosen model during its handshake.
    // Other engines keep their own setting if they refuse the saved model.
    if (launch.model && launch.engine !== "opencode") {
      const options = driver.getConfigOptions(agentId) ?? [];
      const option = options.find((o) => o.role === "model");
      if (!option) {
        logger.warn(
          { agentId, model: launch.model },
          "host: engine publishes no model option"
        );
      } else {
        await driver
          .setConfigOption(agentId, option.id, launch.model)
          .catch((err) => {
            logger.warn(
              { agentId, model: launch.model, err: String(err) },
              "host: engine refused the model; keeping its default"
            );
          });
      }
    }
    await applyLaunchEffort(
      driver,
      agentId,
      launch.engine,
      launch.effort,
      resume
        ? {
            onError: (err) =>
              logger.warn(
                { agentId, effort: launch.effort, err: String(err) },
                "host: saved effort is unavailable; keeping engine settings on resume"
              ),
          }
        : undefined
    );
    await applyLaunchSpeed(
      driver,
      agentId,
      launch.engine,
      launch.speed,
      speedResumeHandler
    );
    startupSettled = true;
    if (pendingStartupSettings) {
      const settled = pendingStartupSettings;
      pendingStartupSettings = null;
      recordEvent(settled);
    }
    await writeFile(
      hostFile(stateDir, "session"),
      JSON.stringify({ sessionId, resumed: session.resumed }),
      { mode: 0o600 }
    );
    running = driver.isRunning(agentId);
    // A client that said hello before the engine was up gets the session;
    // one that has not yet will get it in reply to its hello.
    send(client && greeted.has(client) ? client : null, {
      type: "welcome",
      session: driver.getSessionIdentity(agentId),
      sessionProtocolVersion: HOST_SESSION_PROTOCOL_VERSION,
      ...hostIdentity,
      agentId,
      engine: launch.engine,
      sessionId,
      resumed,
      running,
      mcpInventorySupported: driver.supportsMcpInventory(agentId),
      backgroundWorkSupported: true,
      steeringSupported: driver.supportsSteering(agentId),
      interruptSupported: true,
      promptReceiptSupported: true,
      quiesceSupported: true,
      replayCompleteSupported: true,
      turn: openTurn,
      journalSeq: journal.lastSeq,
      journalId: journal.id,
      commands: driver.getCommands(agentId) ?? [],
      settings: driver.getConfigOptions(agentId) ?? [],
      permissions: driver.getPermissions(agentId),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ agentId, err: message }, "host: engine failed to start");
    startupError = message;
    running = false;
    driver.killAll();
    send(client, { type: "error", message });
    setTimeout(() => process.exit(1), EXIT_LINGER_MS);
  }
}

/** Run the host for `--state <dir>` in `argv`; exits the process when done. */
export async function runAgentHost(
  argv: string[],
  options: AgentHostOptions
): Promise<void> {
  await main(argv, options).catch((err) => {
    log(
      "error",
      { err: err instanceof Error ? err.message : String(err) },
      "host: fatal"
    );
    process.exit(1);
  });
}
