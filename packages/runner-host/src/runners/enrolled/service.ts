import {
  RunnerCallError,
  type UpcallHandler,
  runnerContractMode,
  type RunnerContractMode,
} from "@dispatch/runner-protocol/contract";
import {
  type CallResult,
  applied,
  mapOperationOutcome,
  runnerIdFromWire,
  type RunnerDescription,
  sessionFromWire,
  pathFromWire,
  displayPath,
  type CallName,
  type OpName,
  type OpenName,
  type CallOptions,
  type Req,
} from "@dispatch/runner-protocol/contract";
import {
  attachAuthenticatedRunner,
  type OperationPeer,
} from "./operation-peer.js";
import { withSessionPeer, type RunnerAdmission } from "./connection.js";
import {
  openOperationChannel,
  type OperationConnection,
} from "./connection.js";
import type { SessionFileSource } from "../session-files.js";

import {
  type EngineInventoryEntry,
  type EngineHostCallName,
} from "@dispatch/runner-protocol/engine-management";
import { projectRepositoryUrl } from "../../agents/remote/repository.js";
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import {
  Carrier,
  type Clock,
} from "@dispatch/runner-client/transport/websocket";
import { authenticateTunnelServer } from "@dispatch/runner-client/transport/tunnel";
import { authenticatePortTunnelServer } from "@dispatch/runner-client/transport/port-tunnel";
import {
  grantedPortStream,
  mintPortToken,
  portConnectInput,
  type PortConnection,
} from "@dispatch/runner-client/transport/port-connect";
import {
  PORT_FRAME_VERSION,
  type PortLease,
} from "@dispatch/runner-client/transport/port-stream";
import { PortTokenStore } from "./port-tokens.js";
import {
  advertisedHost,
  canonicalHost,
  isLoopbackHost,
  listenerAddresses,
} from "../../agents/remote/advertised-host.js";
export { advertisedHost } from "../../agents/remote/advertised-host.js";
import { RunnerUnavailable } from "../../agents/remote/errors.js";
import type { Pool } from "pg";
import type { FastifyBaseLogger } from "fastify";
import {
  type RunnerHealth,
  RUNNER_WIRE_VERSION,
  type ConnectCreated,
  type ConnectPoll,
  type GitHubStatus,
  parseGitHubStatus,
  githubPullRequestHead,
  githubRepositoryResults,
  validBranch,
  endsUpdateAttempt,
  parseUpdateServiceFrame,
  type RunnerUpdateCancelReason,
  type RunnerUpdateTarget,
  type SelfUpdateAdvert,
  type UpdateServiceFrame,
  type UpdateStatusFrame,
} from "@dispatch/runner-protocol";
import {
  connectCliCommand,
  formatHost,
  pairingCommand,
  validRunnerName,
} from "../../agents/remote/enrollment-commands.js";
import {
  ConnectRequestInvalid,
  PairingRejected,
  RunnerNameTaken,
  RunnerRegistry,
  type Registration,
} from "../registrations.js";
import { publicKeyPin } from "../../agents/remote/certificate-authority.js";
export {
  RunnerUnavailable,
  RunnerHostGone,
  RunnerUpdateFenced,
  RunnerAcknowledgementLost,
} from "../../agents/remote/errors.js";

export type EnrollmentOptions = {
  registry: RunnerRegistry;
  listenerFactory?: RunnerListenerFactory;
  clock?: Clock;
  /** Bind address for the runner listener. */
  host: string;
  /** Fixed listener port; otherwise the persisted (or first free) port. */
  port?: number;
  /** Host written into pairing commands and the listener certificate. */
  endpointHost?: string;
  /** Public web origin when the operator UI has a separate listener or proxy. */
  approvalOrigin?: string;
  log?: Pick<Console, "info" | "warn">;
};

export type RunnerStatus = "pending" | "online" | "offline" | "revoked";
export type RunnerSummary = {
  id: string;
  name: string;
  status: RunnerStatus;
  automaticUpdates?: boolean;
  updateRequired?: boolean;
  health?: RunnerHealth;
  healthReceivedAt?: string;
  connectionRefusal?: { reason: string; contract: number };
  /** Whether this (online) peer advertised support for engine management. */
  engineManagement: boolean;
  engineCapabilities?: true;
  githubManagement: boolean;
  repositoryPicker?: boolean;
  /**
   * The last pushed snapshot: live while online, the last one this server
   * saw while offline; absent before the first push.
   */
  engines?: EngineInventoryEntry[];
  /** Management actions this runner takes. */
  actions?: Array<"rename" | "revoke">;
};

export {
  RunnerCapabilityUnavailable,
  RunnerResumeRefused,
  RunnerRevoked,
  RunnerRequestError,
} from "../errors.js";
import {
  RunnerCapabilityUnavailable,
  RunnerResumeRefused,
  RunnerRevoked,
  RunnerRequestError,
} from "../errors.js";

type Gate = {
  /** Runner component of placements: the registration id (or legacy id). */
  key: string;
  registrationId?: string;
  /** SHA-256 fingerprint of the certificate this connection presented. */
  fingerprint?: string;
  mode: RunnerContractMode;
  approved(): boolean;
  ready?(): void;
};

/** One runner status frame and the connection that carried it. */
export type RunnerUpdateEvent = {
  runnerId: string;
  /** Changes on every accepted connection for the runner. */
  epoch: number;
  status: UpdateStatusFrame;
};

type Peer = OperationPeer & {
  socket: Duplex;
  gate: Gate;
  health?: { sample: RunnerHealth; receivedAt: Date };
  healthStoredAt?: number;
  engines?: EngineInventoryEntry[];
};
const MAX_UNAUTHENTICATED = 64;
/** Port carriers waiting for their signed hello, counted apart from control. */
const MAX_UNAUTHENTICATED_PORTS = 64;

/** What a caller names to open a port stream on a session's runner. */
export type RunnerPortRequest = {
  sessionId: string;
  host: string;
  port: number;
  expectedLease?: PortLease | null;
};
export const RUNNER_PREPARATION_RETRY_MESSAGE =
  "Dispatch is still preparing the runner download. Try again in a minute.";
export const RUNNER_INSTALL_PATH = "/api/v1/runner-artifacts/install";
export const RUNNER_LISTENER_INSTALL_PATH = "/install";

export type RunnerListenerContext = { ca: string; cert: string; key: string };
export type RunnerListener = {
  start(port: number, host: string): Promise<void>;
  stop(): Promise<void>;
  address(): number;
  updateContext(context: RunnerListenerContext): void | Promise<void>;
};
export type RunnerTunnelSocket = {
  send(bytes: string | Buffer): void;
  close(code?: number): void;
  terminate(): void;
  readonly bufferedAmount: number;
  onMessage(receive: (bytes: string | Buffer | ArrayBuffer) => void): void;
  onClose(receive: () => void): void;
  onError(receive: () => void): void;
};
export type RunnerListenerFactory = (
  context: RunnerListenerContext,
  service: Pick<
    RemoteRunnerService,
    | "publicCa"
    | "pair"
    | "listenerInstall"
    | "listenerOrigin"
    | "artifactEndpoint"
    | "createConnectRequest"
    | "pollConnectRequest"
    | "reached"
  >,
  tunnel: (socket: RunnerTunnelSocket, origin: string) => void,
  /** The port data carrier route (`/runner/v1/preview-tunnel`). */
  portTunnel?: (socket: RunnerTunnelSocket, origin: string) => void
) => Promise<RunnerListener>;

function validHost(host: string) {
  return (
    isIP(host) > 0 ||
    /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/.test(host)
  );
}

/**
 * The approval link may legitimately be plain HTTP
 * (a Vite dev server) as well as HTTPS (production), so only its shape —
 * a bare http(s) origin, no path — is checked here.
 */
function anyOrigin(value: string | undefined, label: string) {
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`${label} must be an http(s) origin`);
  if (url.pathname !== "/" || url.search || url.hash)
    throw new Error(`${label} must be a bare origin, without a path`);
  return value.replace(/\/$/, "");
}

export function configuredRunner(input?: {
  pool: Pool;
  /** Where the runner authority's private keys live (0600 files, never the DB). */
  authorityKeyDirectory: string;
  sessionReferences: import("../registrations.js").RunnerSessionReferences;
  listenerFactory: RunnerListenerFactory;
  approvalOrigin?: string;
  logger?: Pick<FastifyBaseLogger, "debug">;
}) {
  const enrollment: EnrollmentOptions | undefined =
    input && process.env.DISPATCH_RUNNERS !== "0"
      ? {
          registry: new RunnerRegistry(
            input.pool,
            input.authorityKeyDirectory,
            input.sessionReferences
          ),
          listenerFactory: input.listenerFactory,
          // Runners are remote by definition: a loopback-only API (the
          // desktop default) must not make the runner listener loopback-only.
          // The listener only opens once a registration exists.
          host: process.env.DISPATCH_RUNNER_HOST ?? "0.0.0.0",
          port: process.env.DISPATCH_RUNNER_PORT
            ? Number(process.env.DISPATCH_RUNNER_PORT)
            : undefined,
          endpointHost: process.env.DISPATCH_RUNNER_ENDPOINT_HOST,
          approvalOrigin:
            process.env.DISPATCH_RUNNER_APPROVAL_ORIGIN ?? input.approvalOrigin,
          log: console,
        }
      : undefined;
  return enrollment
    ? new RemoteRunnerService(enrollment, input?.logger)
    : undefined;
}

export class RemoteRunnerService {
  /** Connected runners by placement name; each is an independent peer. */
  private readonly connectionListeners = new Set<(runnerId: string) => void>();
  onConnectionChange(listener: (runnerId: string) => void) {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }
  private readonly inventoryListeners = new Set<
    (runnerId: string, entries: EngineInventoryEntry[]) => void
  >();
  /** Each engine inventory a runner pushes. */
  onInventory(
    listener: (runnerId: string, entries: EngineInventoryEntry[]) => void
  ) {
    this.inventoryListeners.add(listener);
    return () => this.inventoryListeners.delete(listener);
  }
  private readonly revoking = new Set<string>();
  private readonly peers = new Map<string, Peer>();
  /** What each runner's latest approved connection advertised; kept after
   * it disconnects, for admitting launches a runner update will hold. */
  private readonly lastSeen = new Map<
    string,
    Pick<Peer, "gate" | "engines" | "epoch" | "description"> & {
      build?: RunnerDescription["build"];
    }
  >();
  private peerEpoch = 0;
  private readonly updateListeners = new Set<
    (event: RunnerUpdateEvent) => void
  >();
  /** Enrolled, unrevoked registrations by client certificate fingerprint. */
  private readonly enrolled = new Map<string, Registration>();
  private readonly sockets = new Set<Duplex>();
  private readonly handshakes = new Set<Carrier>();
  private readonly portHandshakes = new Set<Carrier>();
  private readonly portTokens = new PortTokenStore();
  private readonly authenticated = new Map<string, Set<Duplex>>();
  private listener?: RunnerListener;
  private listening?: Promise<void>;
  private authority?: {
    caFingerprint: string;
    caPem: string;
    serverCert: string;
    hosts: string[];
  };
  private port?: number;
  private readonly refusals = new Map<
    string,
    { reason: string; contract: number; build: unknown }
  >();
  constructor(
    private readonly enrollment?: EnrollmentOptions,
    private readonly logger?: Pick<FastifyBaseLogger, "debug">
  ) {
    if (enrollment) {
      anyOrigin(enrollment.approvalOrigin, "DISPATCH_RUNNER_APPROVAL_ORIGIN");
      if (enrollment.endpointHost && !validHost(enrollment.endpointHost))
        throw new Error("DISPATCH_RUNNER_ENDPOINT_HOST is not a valid host");
    }
  }

  /**
   * Whether an agent placed here may still use its MCP credential: an
   * active (enrolled, unrevoked) registration, online or offline. A legacy
   * placement needs a currently non-empty approval file and a configured
   * workspace. Revoked and unknown runners are refused.
   */
  permitsAgentMcp(runnerId: string) {
    return Boolean(this.registrationById(runnerId));
  }

  private registrationById(id: string) {
    for (const registration of this.enrolled.values())
      if (registration.id === id) return registration;
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Listeners
  // ---------------------------------------------------------------------------

  /** Start the enrolled listener when any registration exists. */
  async startEnrolled() {
    // Keys a pre-0075 database still holds move to files first, and a
    // database whose CA key file is missing fails here, loudly.
    await this.enrollment?.registry.verifyAuthorityKeys();
    if (this.enrollment && (await this.enrollment.registry.hasActive()))
      await this.ensureListening();
  }

  private ensureListening(host?: string): Promise<void> {
    const run = async () => {
      const options = this.enrollment!;
      const authority = await options.registry.authority([
        host ?? options.endpointHost ?? "localhost",
        // Container and VM bridges come and go; re-issuing for each would
        // drop every runner. One is covered when chosen or connected to.
        ...listenerAddresses(options.host)
          .filter((entry) => !entry.virtual)
          .map((entry) => entry.address),
      ]);
      const context = {
        ca: authority.ca.cert,
        cert: authority.server.cert + authority.ca.cert,
        key: authority.server.key,
      };
      this.authority = {
        caFingerprint: new X509Certificate(authority.ca.cert).fingerprint256,
        caPem: authority.ca.cert,
        serverCert: authority.server.cert,
        hosts: authority.hosts,
      };
      for (const registration of await options.registry.active())
        this.enrolled.set(registration.fingerprint!, registration);
      if (this.listener) {
        await this.listener.updateContext(context);
        return;
      }
      if (!options.listenerFactory)
        throw new Error("Runner listener factory is required");
      const listener = await options.listenerFactory(
        context,
        this,
        (carrier, origin) => this.acceptTunnel(carrier, origin),
        (carrier, origin) => this.acceptPortTunnel(carrier, origin)
      );
      const listen = (port: number) => listener.start(port, options.host);
      const preferred = options.port ?? authority.port ?? 0;
      try {
        await listen(preferred);
      } catch (error) {
        if (
          options.port !== undefined ||
          preferred === 0 ||
          (error as NodeJS.ErrnoException).code !== "EADDRINUSE"
        )
          throw error;
        options.log?.warn(
          `Runner port ${preferred} is in use; enrolled runners must be re-paired.`
        );
        await listen(0);
      }
      this.listener = listener;
      this.port = listener.address();
      if (this.port !== authority.port)
        await options.registry.savePort(this.port);
      options.log?.info(
        `Dispatch runner listener on ${formatHost(options.host)}:${this.port}`
      );
    };
    const next = (this.listening ?? Promise.resolve())
      .catch(() => {})
      .then(run);
    this.listening = next;
    return next;
  }

  /**
   * A connection arrived on this local address. Interfaces can appear after
   * the certificate was issued, and nothing announces that, so an uncovered
   * address re-issues it; the client's retry then verifies.
   */
  reached(localAddress: string | undefined) {
    const address = localAddress?.replace(/^::ffff:/i, "");
    if (
      !address ||
      !this.authority ||
      isLoopbackHost(address) ||
      /^(169\.254\.|fe80:)/i.test(address) ||
      this.authority.hosts.includes(address)
    )
      return;
    void this.ensureListening(address).catch((error) =>
      this.enrollment?.log?.warn(
        `Runner certificate refresh for ${address} failed: ${error}`
      )
    );
  }

  // ---------------------------------------------------------------------------
  // Connections
  // ---------------------------------------------------------------------------

  private acceptTunnel(socket: RunnerTunnelSocket, origin: string) {
    const carrier = new Carrier(
      (bytes) => socket.send(bytes),
      (code) => socket.close(code),
      () => socket.terminate(),
      () => socket.bufferedAmount
    );
    socket.onMessage((bytes) => carrier.deliver(bytes));
    socket.onClose(() => carrier.emit("close"));
    socket.onError(() => carrier.emit("error"));
    if (this.handshakes.size >= MAX_UNAUTHENTICATED) return carrier.close(4429);
    this.handshakes.add(carrier);
    carrier.once("close", () => this.handshakes.delete(carrier));
    authenticateTunnelServer(
      carrier,
      {
        origin,
        epoch: this.peerEpoch + 1,
        identify: (cert, id) =>
          this.enrolled.get(cert.fingerprint256)?.id === id,
        refused: (reason, hello) => {
          if (
            hello &&
            reason === "unsupported_contract" &&
            this.registrationById(hello.registration)
          )
            this.refusals.set(hello.registration, {
              reason,
              contract: hello.contract,
              build: hello.build,
            });
          (this.enrollment?.log ?? console).warn(
            `Runner tunnel refused: ${reason}${hello ? ` (${hello.registration}, contract ${hello.contract})` : ""}`
          );
        },
        accepted: (io, hello) => {
          this.handshakes.delete(carrier);
          const fingerprint = new X509Certificate(hello.cert).fingerprint256;
          const id = hello.registration;
          const gate: Gate = {
            key: id,
            mode: runnerContractMode(hello.contract)!,
            registrationId: id,
            fingerprint,
            approved: () => this.enrolled.get(fingerprint)?.id === id,
            ready: () => {
              this.refusals.delete(id);
              void this.enrollment!.registry.seen(id).catch(() => {});
            },
          };
          io.on("error", () => io.destroy());
          this.sockets.add(io);
          const sockets = this.authenticated.get(id) ?? new Set<Duplex>();
          sockets.add(io);
          this.authenticated.set(id, sockets);
          io.once("close", () => {
            this.sockets.delete(io);
            sockets.delete(io);
            if (!sockets.size) this.authenticated.delete(id);
          });
          this.attachPeer(io, gate);
        },
      },
      this.enrollment?.clock
    );
  }

  /**
   * A runner's outbound port carrier. It is admitted only for a pending
   * grant of the same registration, certificate and live connection; the
   * token is never logged.
   */
  private acceptPortTunnel(socket: RunnerTunnelSocket, origin: string) {
    const carrier = new Carrier(
      (bytes) => socket.send(bytes),
      (code) => socket.close(code),
      () => socket.terminate(),
      () => socket.bufferedAmount
    );
    socket.onMessage((bytes) => carrier.deliver(bytes));
    socket.onClose(() => carrier.emit("close"));
    socket.onError(() => carrier.emit("error"));
    if (this.portHandshakes.size >= MAX_UNAUTHENTICATED_PORTS)
      return carrier.close(4429);
    this.portHandshakes.add(carrier);
    carrier.once("close", () => this.portHandshakes.delete(carrier));
    authenticatePortTunnelServer(
      carrier,
      {
        origin,
        identify: (cert, id) =>
          this.enrolled.get(cert.fingerprint256)?.id === id,
        claim: (hello) => {
          const deliver = this.portTokens.claim(hello, (binding) => {
            const peer = this.peers.get(binding.runnerId);
            return (
              peer === binding.peer &&
              peer.epoch === binding.epoch &&
              peer.gate.approved() &&
              peer.connection.connected &&
              this.enrolled.get(hello.fingerprint)?.id ===
                binding.registrationId
            );
          });
          if (!deliver) return undefined;
          return (io) => {
            this.portHandshakes.delete(carrier);
            io.on("error", () => io.destroy());
            deliver(io);
          };
        },
        refused: (reason) =>
          (this.enrollment?.log ?? console).warn(
            `Runner port tunnel refused: ${reason}`
          ),
      },
      this.enrollment?.clock
    );
  }

  /**
   * A byte stream to a loopback listener of one session on this runner:
   * the grant over the control connection, the data over the runner's own
   * outbound carrier, paired by a token bound to this exact connection.
   */
  async connectPort(
    runnerId: string,
    request: RunnerPortRequest,
    signal?: AbortSignal
  ): Promise<PortConnection> {
    const peer = this.peers.get(runnerId);
    if (
      !peer ||
      !peer.gate.approved() ||
      !peer.connection.connected ||
      !peer.gate.registrationId ||
      !peer.gate.fingerprint
    )
      throw new RunnerCallError({
        code: "unavailable",
        message: "The session runner is unavailable.",
      });
    const tunnel = peer.description.capabilities.previewTunnel;
    if (!tunnel)
      throw new RunnerCallError({
        code: "unsupported",
        message: "This runner cannot forward ports. Update it to use previews.",
      });
    // Either side may be newer: a different frame version would dial a
    // subprotocol or speak frames the other cannot parse.
    if (tunnel.version !== PORT_FRAME_VERSION)
      throw new RunnerCallError({
        code: "unsupported",
        message:
          "This runner's preview protocol doesn't match this server. Update both to the same version.",
      });
    const token = mintPortToken();
    const input = portConnectInput(
      {
        session: sessionFromWire(request.sessionId),
        host: request.host,
        port: request.port,
        expectedLease: request.expectedLease,
      },
      token
    );
    const epoch = peer.epoch;
    const pending = this.portTokens.expect(token, {
      runnerId,
      registrationId: peer.gate.registrationId,
      fingerprint: peer.gate.fingerprint,
      epoch,
      peer,
      target: `${input.host}:${input.port}`,
      session: request.sessionId,
    });
    try {
      return await grantedPortStream({
        signal,
        grant: () =>
          this.call(runnerId, "port.connect", input, { signal }, epoch),
        cancel: () =>
          this.call(runnerId, "port.cancel", { token }, undefined, epoch),
        carrier: (pairing) => pending.wait(pairing),
      });
    } finally {
      pending.drop();
    }
  }

  /** End every pending and established port stream of a runner. */
  private invalidatePorts(runnerId?: string) {
    this.portTokens.invalidate(runnerId);
  }

  publicCa() {
    return this.authority?.caPem ?? "";
  }
  lastRefusal(id: string) {
    return this.refusals.get(id);
  }
  async pair(code: unknown, publicKey: unknown) {
    if (
      typeof code !== "string" ||
      code.length > 128 ||
      typeof publicKey !== "string" ||
      publicKey.length > 8192
    )
      throw new RunnerRequestError(400, "Invalid pairing request.");
    const { registration, cert, ca, previousFingerprint } =
      await this.enrollment!.registry.redeem(code, publicKey);
    if (previousFingerprint) {
      this.enrolled.delete(previousFingerprint);
      this.invalidatePorts(registration.id);
      for (const io of this.authenticated.get(registration.id) ?? [])
        io.destroy();
    }
    this.enrolled.set(registration.fingerprint!, registration);
    return {
      type: "enrolled" as const,
      id: registration.id,
      name: registration.name,
      cert,
      ca,
    };
  }

  private upcallHandler?: (runnerId: string) => UpcallHandler;
  onUpcall(handler: (runnerId: string) => UpcallHandler): void {
    this.upcallHandler = handler;
  }

  private attachPeer(socket: Duplex, gate: Gate) {
    const epoch = ++this.peerEpoch;
    const connection = attachAuthenticatedRunner(
      socket,
      {
        id: gate.key,
        name: this.registrationById(gate.key)?.name ?? gate.key,
        approved: gate.approved,
        mode: gate.mode,
      },
      epoch,
      {
        connected: (authenticated) => {
          const peer = Object.assign(authenticated, { socket, gate });
          const previous = this.peers.get(gate.key);
          if ((this.lastSeen.get(gate.key)?.epoch ?? 0) > epoch) {
            socket.destroy();
            return;
          }
          if (previous) this.invalidatePorts(gate.key);
          this.peers.set(gate.key, peer);
          this.lastSeen.set(gate.key, {
            gate,
            epoch,
            description: peer.description,
            build: peer.description.build,
            engines: this.lastSeen.get(gate.key)?.engines,
          });
          previous?.socket.destroy();
          gate.ready?.();
          for (const notify of this.connectionListeners) notify(gate.key);
        },
        current: (peer) => this.peers.get(gate.key) === peer,
        disconnected: (peer) => {
          if (this.peers.get(gate.key) === peer) {
            this.invalidatePorts(gate.key);
            this.peers.delete(gate.key);
            for (const notify of this.connectionListeners) notify(gate.key);
          }
          if (gate.registrationId)
            void this.enrollment?.registry
              .seen(gate.registrationId)
              .catch(() => {});
        },
        status: (peer, status) => {
          if (!peer.selfUpdate) return;
          peer.admission.observe(status);
          if (status.fenceCleared) delete peer.selfUpdate.fenceUnreadable;
          if (
            peer.selfUpdate.pendingAttemptId === status.attemptId &&
            endsUpdateAttempt(status)
          )
            delete peer.selfUpdate.pendingAttemptId;
          for (const listener of this.updateListeners) {
            try {
              listener({ runnerId: gate.key, epoch, status });
            } catch (error) {
              (this.enrollment?.log ?? console).warn(
                "Runner update listener failed",
                error
              );
            }
          }
        },
        health: (_peer, sample) => {
          const receivedAt = new Date();
          const peer = this.peers.get(gate.key)!;
          peer.health = { sample, receivedAt };
          this.lastSeen.get(gate.key)!.build = {
            version: sample.version,
            revision: sample.revision,
          };
          if (
            peer.healthStoredAt !== undefined &&
            receivedAt.getTime() - peer.healthStoredAt < 1000
          )
            return;
          peer.healthStoredAt = receivedAt.getTime();
          if (gate.registrationId)
            void this.enrollment?.registry
              .recordHealth(gate.registrationId, sample, receivedAt)
              .catch((error) =>
                (this.enrollment?.log ?? console).warn(
                  "Could not store runner health",
                  error
                )
              );
        },
        inventory: (_peer, entries) => {
          this.peers.get(gate.key)!.engines = entries;
          this.lastSeen.get(gate.key)!.engines = entries;
          for (const notify of this.inventoryListeners)
            notify(gate.key, entries);
        },
      }
    );
    connection.onUpcall(async (input, context) => {
      const current = this.peers.get(gate.key);
      if (!gate.approved() || current?.connection !== connection)
        throw new RunnerCallError({
          code: "forbidden",
          message: "Runner registration is not active",
        });
      current.admission.require("upcall:agent.mcp");
      if (!this.upcallHandler)
        throw new RunnerCallError({
          code: "unavailable",
          message: "MCP handler unavailable",
        });
      return this.upcallHandler(gate.key)(input, context);
    });
  }

  // ---------------------------------------------------------------------------
  // Registration management (control API)
  // ---------------------------------------------------------------------------

  async list(includeCleared = false): Promise<RunnerSummary[]> {
    const runners: RunnerSummary[] = [];
    if (!this.enrollment) return runners;
    for (const registration of await this.enrollment.registry.list(
      includeCleared
    )) {
      const peer = this.peers.get(registration.id);
      const online =
        !registration.revoked &&
        peer?.gate.registrationId === registration.id &&
        peer.gate.approved();
      runners.push({
        id: registration.id,
        name: registration.name,
        ...(!registration.revoked && {
          automaticUpdates: registration.automaticUpdates,
        }),
        status: registration.revoked
          ? "revoked"
          : !registration.enrolled
            ? "pending"
            : online
              ? "online"
              : "offline",
        ...(this.refusals.get(registration.id) && {
          connectionRefusal: this.refusals.get(registration.id),
        }),
        ...(online && peer.mode === "update-only" && { updateRequired: true }),
        engineManagement: online && peer.mode === "full",
        ...(online && { engineCapabilities: true as const }),
        ...(online && { repositoryPicker: true }),
        githubManagement: online,
        ...(!registration.revoked && { actions: ["rename", "revoke"] }),
        ...(() => {
          if (registration.revoked) return {};
          // Offline, the last snapshot this process saw stands in.
          const engines = online
            ? peer.engines
            : this.lastEngineInventory(registration.id);
          return engines ? { engines } : {};
        })(),
        ...(online && peer.health
          ? {
              health: peer.health.sample,
              healthReceivedAt: peer.health.receivedAt.toISOString(),
            }
          : registration.health && registration.healthReceivedAt
            ? {
                health: registration.health,
                healthReceivedAt: registration.healthReceivedAt.toISOString(),
              }
            : {}),
      });
    }
    return runners;
  }

  automaticUpdates(id: string): boolean {
    return this.registrationById(id)?.automaticUpdates === true;
  }

  async setAutomaticUpdates(id: string, automatic: boolean): Promise<void> {
    if (!(await this.enrollment?.registry.setAutomaticUpdates(id, automatic)))
      throw new RunnerRequestError(404, "Runner not found.");
    const enrolled = this.registrationById(id);
    if (enrolled) enrolled.automaticUpdates = automatic;
  }

  async rename(id: string, name: unknown): Promise<void> {
    if (!validRunnerName(name))
      throw new RunnerRequestError(
        400,
        "Runner names are 1-64 characters without control characters or surrounding spaces."
      );
    try {
      if (!(await this.enrollment?.registry.rename(id, name)))
        throw new RunnerRequestError(404, "Runner not found.");
    } catch (error) {
      if (error instanceof RunnerNameTaken)
        throw new RunnerRequestError(409, error.message);
      throw error;
    }
    const enrolled = this.registrationById(id);
    if (enrolled) enrolled.name = name;
  }

  async createRegistration(name: unknown, hostHint?: string) {
    if (!this.enrollment)
      throw new RunnerRequestError(409, "Runner enrollment is disabled.");
    if (!validRunnerName(name))
      throw new RunnerRequestError(
        400,
        "Runner names are 1-64 characters without control characters or surrounding spaces."
      );
    const host = await this.prepareEndpoint(hostHint);
    try {
      const { id, code, expiresAt } = await this.enrollment.registry.create(
        name,
        host
      );
      return {
        id,
        command: pairingCommand({
          host,
          port: this.port!,
          caFingerprint: this.authority!.caFingerprint,
          code,
        }),
        expiresAt: expiresAt.toISOString(),
      };
    } catch (error) {
      if (error instanceof RunnerNameTaken)
        throw new RunnerRequestError(409, error.message);
      throw error;
    }
  }

  /** Make the listener serve a certificate that covers the returned host. */
  private async prepareEndpoint(hostHint?: string, chosen?: string) {
    const host =
      chosen === undefined
        ? (this.enrollment!.endpointHost ?? advertisedHost(hostHint))
        : chosen.trim();
    const canonical = canonicalHost(host);
    if (!validHost(canonical))
      throw new RunnerRequestError(400, "The runner endpoint host is invalid.");
    await this.ensureListening(canonical);
    return canonical;
  }

  /**
   * Renewal and re-keying: a fresh one-time code for an existing
   * registration. Pairing with it replaces the certificate, keeps the id
   * (so agent placements are unchanged), and drops the old connection.
   */
  async reissueRegistration(id: string, hostHint?: string) {
    if (!this.enrollment)
      throw new RunnerRequestError(404, "Runner not found.");
    const host = await this.prepareEndpoint(hostHint);
    const issued = await this.enrollment.registry.reissue(id, host);
    if (!issued) throw new RunnerRequestError(404, "Runner not found.");
    return {
      id,
      command: pairingCommand({
        host,
        port: this.port!,
        caFingerprint: this.authority!.caFingerprint,
        code: issued.code,
      }),
      expiresAt: issued.expiresAt.toISOString(),
    };
  }

  async clearRevoked(ids: string[]): Promise<number> {
    return (await this.enrollment?.registry.clearRevoked(ids)) ?? 0;
  }

  /** Revoke a registration and drop its live connection immediately. */
  async revoke(id: string) {
    if (!this.enrollment)
      throw new RunnerRequestError(404, "Runner not found.");
    this.revoking.add(id);
    try {
      const registration = await this.enrollment.registry.revoke(id);
      if (!registration) throw new RunnerRequestError(404, "Runner not found.");
      for (const [fingerprint, entry] of this.enrolled)
        if (entry.id === id) this.enrolled.delete(fingerprint);
      this.invalidatePorts(id);
      for (const io of this.authenticated.get(id) ?? []) io.destroy();
    } finally {
      this.revoking.delete(id);
    }
  }

  // ---------------------------------------------------------------------------
  // Runner-initiated ("connect") enrollment
  // ---------------------------------------------------------------------------

  private approveUrl() {
    let origin = this.enrollment?.approvalOrigin;
    return origin ? new URL("/settings/runners", origin).href : undefined;
  }

  /**
   * Where a runner fetches this controller's install script, and the pin of
   * the listener key that authenticates it. The key is kept when the
   * certificate is reissued, so a copied command stays valid.
   */
  async artifactEndpoint(hostHint?: string, address?: string) {
    if (!this.enrollment)
      throw new RunnerRequestError(409, "Runner enrollment is disabled.");
    const host = await this.prepareEndpoint(hostHint, address);
    return {
      origin: `https://${formatHost(host)}:${this.port!}`,
      pin: publicKeyPin(this.authority!.serverCert),
    };
  }

  /** The running listener's CA and key pin, for its install script. */
  listenerInstall() {
    if (!this.listener || !this.authority) return undefined;
    return {
      caPem: this.authority.caPem,
      pin: publicKeyPin(this.authority.serverCert),
    };
  }

  /** The runner HTTPS listener's bound port, once it is listening. */
  listenerPort(): number | undefined {
    return this.listener ? this.port : undefined;
  }

  /**
   * The listener origin as its client addressed it, which the install
   * script then downloads from; the CA it embeds verifies that host name.
   */
  listenerOrigin(hostHeader: string | undefined) {
    const match = /^(?:\[([0-9A-Fa-f:.]+)\]|([^:[\]]+))(?::\d{1,5})?$/.exec(
      hostHeader ?? ""
    );
    const requested = match?.[1] ?? match?.[2];
    const host =
      requested && validHost(requested)
        ? requested
        : (this.enrollment?.endpointHost ?? advertisedHost(undefined));
    return `https://${formatHost(host)}:${this.port!}`;
  }

  /** The addresses a runner command can name, and the one used by default. */
  async addresses(hostHint?: string) {
    if (!this.enrollment)
      throw new RunnerRequestError(409, "Runner enrollment is disabled.");
    const preferred = await this.prepareEndpoint(hostHint);
    const reported = listenerAddresses(this.enrollment.host);
    return {
      preferred,
      addresses: reported.some((entry) => entry.address === preferred)
        ? reported
        : [{ address: preferred }, ...reported],
    };
  }

  async connectCommand(hostHint?: string, address?: string) {
    if (!this.enrollment)
      throw new RunnerRequestError(409, "Runner enrollment is disabled.");
    const host = await this.prepareEndpoint(hostHint, address);
    return {
      command: connectCliCommand({
        host,
        port: this.port!,
        caFingerprint: this.authority!.caFingerprint,
      }),
      approveUrl: this.approveUrl(),
    };
  }

  /**
   * `POST /api/runners/connect`: an unauthenticated runner requests pairing.
   * Reached either directly or, for a runner that only has the listener's
   * own pinned CA (see `connectCommand`), proxied through it like `/ping`.
   */
  async createConnectRequest(publicKey: unknown): Promise<ConnectCreated> {
    if (!this.enrollment)
      throw new RunnerRequestError(409, "Runner enrollment is disabled.");
    if (typeof publicKey !== "string" || publicKey.length === 0)
      throw new RunnerRequestError(400, "A public key is required.");
    try {
      const { id, code, expiresAt } =
        await this.enrollment.registry.createConnectRequest(publicKey);
      return {
        id,
        code,
        expiresAt: expiresAt.toISOString(),
        approveUrl: this.approveUrl(),
      };
    } catch (error) {
      if (error instanceof PairingRejected)
        throw new RunnerRequestError(400, error.message);
      throw error;
    }
  }

  /** `GET /api/runners/connect/:id`: the runner's own unauthenticated poll. */
  async pollConnectRequest(
    id: string,
    /** The runner-listener host the runner dialed, which it should keep. */
    dialed?: string
  ): Promise<ConnectPoll> {
    if (!this.enrollment)
      throw new RunnerRequestError(409, "Runner enrollment is disabled.");
    const request = await this.enrollment.registry.pollConnectRequest(id);
    if (!request) return { status: "expired" as const };
    if (request.denied) return { status: "denied" as const };
    if (!request.approved || !request.registrationId || !request.cert)
      return { status: "pending" as const };
    const authority = await this.enrollment.registry.authority();
    if (!authority.port) return { status: "pending" as const };
    const registration = (await this.enrollment.registry.list()).find(
      (entry) => entry.id === request.registrationId
    );
    if (!registration) return { status: "pending" as const };
    return {
      status: "approved" as const,
      id: request.registrationId,
      name: request.name ?? registration.name,
      endpoint: `https://${formatHost(
        dialed && authority.hosts.map(canonicalHost).includes(dialed)
          ? dialed
          : registration.endpointHost
      )}:${authority.port}`,
      cert: request.cert,
      ca: authority.ca.cert,
    };
  }

  /** The authenticated list for the approval UI. */
  async listConnectRequests() {
    if (!this.enrollment) return [];
    return (await this.enrollment.registry.listConnectRequests()).map(
      (request) => ({
        id: request.id,
        createdAt: request.createdAt.toISOString(),
        expiresAt: request.codeExpiresAt.toISOString(),
      })
    );
  }

  /** `POST /api/runners/connect/:id/approve`: the authenticated operator. */
  async approveConnectRequest(
    id: string,
    code: unknown,
    name: unknown,
    hostHint?: string
  ) {
    if (!this.enrollment)
      throw new RunnerRequestError(409, "Runner enrollment is disabled.");
    if (typeof code !== "string" || code.length === 0)
      throw new RunnerRequestError(400, "A code is required.");
    if (!validRunnerName(name))
      throw new RunnerRequestError(
        400,
        "Runner names are 1-64 characters without control characters or surrounding spaces."
      );
    const host = await this.prepareEndpoint(hostHint);
    try {
      const approved = await this.enrollment.registry.approveConnectRequest(
        id,
        code,
        name,
        host
      );
      // Mirror the legacy pairing frame handler: a runner dialing the
      // listener immediately after approval must already resolve to a gate.
      this.enrolled.set(
        approved.registration.fingerprint!,
        approved.registration
      );
      return { id: approved.registration.id, name: approved.registration.name };
    } catch (error) {
      if (error instanceof RunnerNameTaken)
        throw new RunnerRequestError(409, error.message);
      if (error instanceof ConnectRequestInvalid)
        throw new RunnerRequestError(404, error.message);
      if (error instanceof PairingRejected)
        throw new RunnerRequestError(400, error.message);
      throw error;
    }
  }

  /** `DELETE /api/runners/connect/:id`: deny or cancel a pending request. */
  async denyConnectRequest(id: string) {
    if (!this.enrollment)
      throw new RunnerRequestError(409, "Runner enrollment is disabled.");
    const denied = await this.enrollment.registry.denyConnectRequest(id);
    if (!denied)
      throw new RunnerRequestError(404, "Connect request not found.");
  }

  // ---------------------------------------------------------------------------
  // Agent operations
  // ---------------------------------------------------------------------------

  /** The runner's last pushed, validated engine inventory, if any. */
  engineInventorySnapshot(
    runnerId: string
  ): EngineInventoryEntry[] | undefined {
    const peer = this.peers.get(runnerId);
    return peer?.gate.approved() ? peer.engines : undefined;
  }

  /**
   * What the runner last pushed, on this connection or an earlier one. A new
   * connection has pushed nothing while an update fence refuses engine work.
   */
  lastEngineInventory(runnerId: string): EngineInventoryEntry[] | undefined {
    const seen = this.lastSeen.get(runnerId);
    return seen?.gate.approved() ? seen.engines : undefined;
  }

  private async onPeer<K extends OpName, T>(
    id: string,
    op: K,
    input: Req<K>,
    send: (connection: OperationConnection, admission: RunnerAdmission) => T,
    epoch?: number
  ): Promise<Awaited<T>> {
    if (
      !this.registrationById(id) &&
      (await this.enrollment?.registry.isRevoked(id))
    )
      throw new RunnerRevoked();
    return withSessionPeer(
      id,
      op,
      input,
      () => this.peers.get(id),
      (runner, sessions) =>
        this.enrollment!.registry.ownsSessions(runner, sessions),
      send,
      epoch
    );
  }
  call<K extends CallName>(
    id: string,
    op: K,
    input: Req<K>,
    options?: CallOptions<K>,
    epoch?: number
  ): Promise<CallResult<K>> {
    if (op === "update.fence") this.invalidatePorts(id);
    return this.onPeer(
      id,
      op,
      input,
      (connection) =>
        connection.call(op, input, {
          signal: options?.signal,
          onEvent: options?.onEvent as ((event: unknown) => void) | undefined,
        }),
      epoch
    );
  }
  openStream<K extends OpenName>(
    id: string,
    op: K,
    input: Req<K>,
    signal?: AbortSignal
  ) {
    return this.onPeer(id, op, input, async (connection, admission) =>
      mapOperationOutcome(
        op,
        await connection.openChannel(op, input, { signal }),
        ({ info, channel }) => ({
          info,
          channel: admission.channel(op, input, channel),
        })
      )
    );
  }
  async open<K extends OpenName>(
    id: string,
    op: K,
    input: Req<K>,
    signal?: AbortSignal
  ) {
    const opened = await this.openStream(id, op, input, signal);
    return mapOperationOutcome(op, opened, ({ info, channel }) => ({
      info,
      channel: openOperationChannel(op, channel),
    }));
  }
  async getFile(
    runnerId: string,
    id: string,
    path: string,
    signal?: AbortSignal
  ) {
    const input = { session: sessionFromWire(id), path };
    return this.onPeer(runnerId, "files.get", input, (connection) =>
      connection.collectFile(input, { signal })
    );
  }
  async putFile(
    runnerId: string,
    id: string,
    name: string,
    source: SessionFileSource
  ) {
    const input = {
      session: sessionFromWire(id),
      name,
      blob: crypto.randomUUID(),
      size: source.size,
      digest: "",
    };
    return this.onPeer(runnerId, "files.put", input, async (connection) => {
      const result = await connection.putFile(input, () => source.open());
      return displayPath(applied(result).path);
    });
  }

  /** Status frames from runners that advertised self-update support. */
  onUpdateStatus(listener: (event: RunnerUpdateEvent) => void) {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  /** Changes on every accepted connection; undefined while disconnected. */
  connectionEpoch(runnerId: string): number | undefined {
    const peer = this.peers.get(runnerId);
    return peer?.gate.approved() ? peer.epoch : undefined;
  }

  lastConnectionEpoch(runnerId: string): number | undefined {
    return this.lastSeen.get(runnerId)?.epoch;
  }

  runnerDescriptions(): RunnerDescription[] {
    const registrations = [...this.enrolled.values()].map(({ id, name }) => ({
      id,
      name,
    }));
    return registrations.map(({ id, name }) => {
      const seen = this.lastSeen.get(id);
      const advert = seen?.description.capabilities.selfUpdate;
      const build = this.peers.get(id)?.health?.sample ?? seen?.build;
      return {
        runnerId: runnerIdFromWire(id),
        displayName: name,
        // Certificate peers come from registrations selected with NOT built_in.
        builtIn: false,
        build: {
          version: build?.version ?? "",
          ...(build?.revision && { revision: build.revision }),
        },
        protocol: seen?.description.protocol ?? RUNNER_WIRE_VERSION,
        engines: (seen?.engines ?? [])
          .filter(({ installed }) => installed)
          .map(({ id }) => id),
        capabilities: {
          ...seen?.description.capabilities,
          // This transport has no IDE forwarding operation.
          ideOpen: false,
          ...(advert && { selfUpdate: advert }),
          sources: seen?.description.capabilities.sources ?? {
            directory: false,
            repository: true,
            defaultBaseBranch: "",
          },
        },
      };
    });
  }

  connectedRunnerIds(): string[] {
    return [...this.peers.keys()];
  }

  /** An enrolled, unrevoked runner, online or not. */
  isRegistered(runnerId: string): boolean {
    return Boolean(this.registrationById(runnerId));
  }

  /** The current connection's self-update advertisement, if any. */
  selfUpdate(
    runnerId: string
  ):
    | { advert: SelfUpdateAdvert; epoch: number; updateRequired?: boolean }
    | undefined {
    const peer = this.peers.get(runnerId);
    return !this.revoking.has(runnerId) &&
      peer?.gate.approved() &&
      peer.selfUpdate
      ? {
          advert: peer.selfUpdate,
          epoch: peer.epoch,
          ...(peer.mode === "update-only" && { updateRequired: true }),
        }
      : undefined;
  }

  /** Fresh turn state on the fenced connection; retained idle hosts are safe. */
  async updateIdle(runnerId: string, epoch: number): Promise<boolean> {
    if (this.connectionEpoch(runnerId) !== epoch) return false;
    try {
      const health = await this.call(runnerId, "runner.health", {});
      return this.connectionEpoch(runnerId) === epoch && health.working === 0;
    } catch {
      return false;
    }
  }

  /**
   * Send one validated update frame on the runner's current connection.
   * With `epoch`, refuse if the connection changed since it was read.
   * Replies arrive through `onUpdateStatus`.
   */
  sendUpdate(
    runnerId: string,
    ...[frame, epoch]:
      | [Extract<UpdateServiceFrame, { type: "update_offer" }>, epoch?: number]
      | [UpdateServiceFrame, epoch: number]
  ) {
    if (frame.type !== "update_offer" && epoch === undefined)
      throw new TypeError("A runner connection epoch is required.");
    const peer = this.peers.get(runnerId);
    if (!peer?.gate.approved())
      throw new RunnerUnavailable("The runner is disconnected or unavailable.");
    if (!peer.selfUpdate)
      throw new RunnerCapabilityUnavailable(
        "This runner does not support supervisor updates."
      );
    if (epoch !== undefined && epoch !== peer.epoch)
      throw new RunnerUnavailable("The runner connection changed.");
    const parsed = parseUpdateServiceFrame(frame);
    if (!parsed) throw new TypeError("Invalid runner update frame.");
    const { attemptId: attempt } = parsed;
    const sent = (() => {
      switch (parsed.type) {
        case "update_offer":
          return this.call(
            runnerId,
            "update.offer",
            {
              attempt,
              target: parsed.target,
              retry: parsed.retry ?? false,
            },
            undefined,
            peer.epoch
          );
        case "update_fence":
          return this.call(
            runnerId,
            "update.fence",
            {
              attempt,
              retained: parsed.retainSessions,
            },
            undefined,
            peer.epoch
          );
        case "update_activate":
          return this.call(
            runnerId,
            "update.activate",
            { attempt },
            undefined,
            peer.epoch
          );
        case "update_confirm":
          return this.call(
            runnerId,
            "update.confirm",
            {
              attempt,
              revision: parsed.revision,
              sha256: parsed.sha256,
            },
            undefined,
            peer.epoch
          );
        case "update_cancel":
          return this.call(
            runnerId,
            "update.cancel",
            {
              attempt,
              reason: parsed.reason,
            },
            undefined,
            peer.epoch
          );
      }
    })();
    // The coordinator consumes observed transitions, including durable
    // receipts after reconnect. This send never schedules recovery itself.
    void sent.catch((error) =>
      (this.enrollment?.log ?? console).warn(
        "Runner update acknowledgement unavailable",
        error
      )
    );
    return { epoch: peer.epoch };
  }

  offerUpdate(
    runnerId: string,
    attemptId: string,
    target: RunnerUpdateTarget,
    retry = false,
    epoch?: number
  ) {
    return this.sendUpdate(
      runnerId,
      { type: "update_offer", attemptId, target, retry },
      epoch
    );
  }

  fenceUpdate(
    runnerId: string,
    attemptId: string,
    retainSessions: boolean,
    epoch: number
  ) {
    // Port streams never outlive a protected update's fence.
    this.invalidatePorts(runnerId);
    return this.sendUpdate(
      runnerId,
      { type: "update_fence", attemptId, retainSessions },
      epoch
    );
  }

  activateUpdate(runnerId: string, attemptId: string, epoch: number) {
    return this.sendUpdate(
      runnerId,
      { type: "update_activate", attemptId },
      epoch
    );
  }

  confirmUpdate(
    runnerId: string,
    attemptId: string,
    observed: { revision: string; sha256: string },
    epoch: number
  ) {
    return this.sendUpdate(
      runnerId,
      { type: "update_confirm", attemptId, ...observed },
      epoch
    );
  }

  cancelUpdate(
    runnerId: string,
    attemptId: string,
    reason: RunnerUpdateCancelReason,
    epoch: number
  ) {
    return this.sendUpdate(
      runnerId,
      { type: "update_cancel", attemptId, reason },
      epoch
    );
  }

  /** Same request/reply path as Git/file operations; no extra connection or fallback. */
  async callEngine<K extends EngineHostCallName>(
    runnerId: string,
    op: K,
    request: Req<K>,
    options?: CallOptions<K>
  ): Promise<CallResult<K>> {
    return this.call(runnerId, op, request, options);
  }

  async githubAccount(
    runnerId: string,
    type: "status" | "login" | "cancel" | "logout"
  ): Promise<GitHubStatus> {
    try {
      const status = parseGitHubStatus(
        await (
          type === "status"
            ? this.call(runnerId, "github.account", {})
            : type === "logout"
              ? this.call(runnerId, "github.logout", {})
              : this.call(
                  runnerId,
                  type === "login"
                    ? "github.login.start"
                    : "github.login.cancel",
                  { requestId: crypto.randomUUID() }
                )
        ).then((result) => ("outcome" in result ? applied(result) : result))
      );
      if (status.status === "failed")
        return {
          ...status,
          message:
            status.message ??
            "The runner reported a GitHub failure without a more specific reason.",
        };
      if (status.status === "unavailable")
        return {
          ...status,
          message:
            status.message ??
            "Could not verify the GitHub account. Check the runner’s connection to github.com and retry.",
        };
      return status;
    } catch (error) {
      if (
        error instanceof RunnerCapabilityUnavailable ||
        error instanceof RunnerUnavailable
      )
        return { status: "unavailable", message: error.message };
      return {
        status: "unavailable",
        message: "The runner could not report its GitHub account.",
      };
    }
  }

  async listRepositoryBranches(id: string, target: { repository: string }) {
    const repository = projectRepositoryUrl(target.repository);
    return this.call(id, "git.branches", { target: { repository } });
  }

  async listGitHubBranches(runnerId: string, owner: string, repo: string) {
    const response = await this.call(runnerId, "github.branches", {
      owner,
      repo,
    });
    if (
      !response ||
      typeof response !== "object" ||
      !("branches" in response) ||
      !Array.isArray(response.branches) ||
      !response.branches.every(validBranch)
    ) {
      throw new Error("Invalid GitHub branches reply.");
    }
    // Peers older than the default-branch lookup reply with names only.
    const named =
      "defaultBranch" in response && validBranch(response.defaultBranch)
        ? response.defaultBranch
        : undefined;
    return {
      branches: response.branches as string[],
      ...(named && { defaultBranch: named }),
    };
  }

  async searchGitHubRepositories(runnerId: string, query: string) {
    const response = await this.call(runnerId, "github.repositories", {
      query,
    });
    if (
      !response ||
      typeof response !== "object" ||
      !("repositories" in response)
    )
      throw new Error("Invalid GitHub repository reply.");
    return githubRepositoryResults(response.repositories);
  }

  async lookupGitHubPullRequestHead(
    runnerId: string,
    owner: string,
    repo: string,
    number: number,
    cwd?: string
  ) {
    return githubPullRequestHead(
      await this.call(runnerId, "github.pr.head", {
        owner,
        repo,
        number,
        ...(cwd === undefined ? {} : { cwd: pathFromWire(cwd) }),
      })
    );
  }

  available(id: string) {
    return Boolean(this.peers.get(id)?.approved());
  }

  close() {
    this.invalidatePorts();
    for (const socket of this.sockets) socket.destroy();
    for (const carrier of this.handshakes) carrier.terminate();
    for (const carrier of this.portHandshakes) carrier.terminate();
    return this.listener?.stop();
  }
}
