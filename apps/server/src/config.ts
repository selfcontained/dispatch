import { startupAcpAdapter } from "./startup/acp-adapter.js";
import "dotenv/config";
import type { EngineBins } from "@dispatch/runner-protocol/host";
import { parseListenHosts } from "./multi-listener.js";
import { Client } from "pg";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveConfiguredPath,
  resolveTilde,
} from "./shared/lib/resolve-tilde.js";
import { statePath } from "./state-dir.js";
import { ensureLocalTls } from "./local-tls.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Secrets sit beside the files root under a name tied to it
 * (`~/.dispatch/files-secrets`), so two instances never share one and a
 * generic directory such as `~/secrets` is never used or swept.
 */
export function defaultSecretsRoot(filesRoot: string): string {
  return `${filesRoot.replace(/[\\/]+$/, "")}-secrets`;
}

export type TlsConfig = {
  cert: Buffer;
  key: Buffer;
};

export type AppConfig = {
  host: string;
  listenHosts?: string[];
  port: number;
  databaseUrl: string;
  authToken: string;
  filesRoot: string;
  dispatchBinDir: string;
  codexBin: string;
  claudeBin: string;
  antigravityBin?: string;
  opencodeBin?: string;
  /** Per-agent host state (launch file, socket, journal, log). */
  agentStateRoot: string;
  /** Short-lived secret files the user hands agents; see `defaultSecretsRoot`. */
  secretsRoot?: string;
  agentRuntime: "acp" | "inert";
  acpAdapter?: EngineBins["adapter"];
  tls: TlsConfig | null;
};

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set or is empty. Production: set it in .env. Development: use dispatch-dev to start an isolated environment.`
    );
  }
  return value;
}

function loadTls(): TlsConfig | null {
  if (process.env.DISPATCH_LOCAL_TLS === "1") {
    if (process.env.DISPATCH_UPDATE_OWNER !== "macos-app") {
      throw new Error("Managed local TLS is reserved for the Mac app.");
    }
    return ensureLocalTls(
      statePath("tls"),
      parseListenHosts(process.env.DISPATCH_LISTEN_HOSTS) ?? [
        process.env.DISPATCH_HOST ?? "127.0.0.1",
      ]
    );
  }
  const certPath = process.env.TLS_CERT;
  const keyPath = process.env.TLS_KEY;
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) {
    throw new Error("Both TLS_CERT and TLS_KEY must be set to enable TLS");
  }
  return {
    cert: readFileSync(resolveConfiguredPath(certPath)),
    key: readFileSync(resolveConfiguredPath(keyPath)),
  };
}

function resolveAgentRuntime(): "acp" | "inert" {
  const env = process.env.DISPATCH_AGENT_RUNTIME;
  if (env === "inert") return "inert";
  if (env && env !== "acp") {
    console.warn(`Unknown DISPATCH_AGENT_RUNTIME="${env}", using acp`);
  }
  return "acp";
}

/**
 * An executable read from configuration. A bare command name is left as
 * written (the host looks it up on PATH); anything naming a path gets its
 * leading `~` expanded, the way every other configured path does.
 */
function resolveConfiguredBin(value: string): string {
  return value.includes("/") ? resolveTilde(value) : value;
}

export function loadConfig(): AppConfig {
  const listenHosts = parseListenHosts(process.env.DISPATCH_LISTEN_HOSTS);
  const config: AppConfig = {
    host:
      listenHosts?.[0] ??
      process.env.DISPATCH_HOST ??
      process.env.HOST ??
      "127.0.0.1",
    listenHosts,
    port: Number(process.env.DISPATCH_PORT ?? process.env.PORT ?? 6767),
    databaseUrl: requireEnv("DATABASE_URL"),
    authToken: "", // resolved from DB in start() via getOrCreateAuthToken()
    filesRoot: resolveConfiguredPath(
      process.env.DISPATCH_FILES_ROOT ?? statePath("files")
    ),
    dispatchBinDir: path.resolve(__dirname, "..", "..", "..", "bin"),
    codexBin:
      process.env.DISPATCH_CODEX_BIN ?? process.env.CODEX_BIN ?? "codex",
    claudeBin:
      process.env.DISPATCH_CLAUDE_BIN ?? process.env.CLAUDE_BIN ?? "claude",
    antigravityBin: resolveConfiguredBin(
      process.env.DISPATCH_ANTIGRAVITY_BIN ?? "agy"
    ),
    opencodeBin: resolveConfiguredBin(
      process.env.DISPATCH_OPENCODE_BIN ??
        process.env.OPENCODE_BIN ??
        "opencode"
    ),
    agentStateRoot: resolveConfiguredPath(
      process.env.DISPATCH_AGENT_STATE_ROOT ??
        path.join(
          path.dirname(
            resolveConfiguredPath(
              process.env.DISPATCH_FILES_ROOT ?? statePath("files")
            )
          ),
          "agents"
        )
    ),
    secretsRoot: resolveConfiguredPath(
      process.env.DISPATCH_SECRETS_ROOT ??
        defaultSecretsRoot(
          resolveConfiguredPath(
            process.env.DISPATCH_FILES_ROOT ?? statePath("files")
          )
        )
    ),
    agentRuntime: resolveAgentRuntime(),
    acpAdapter: startupAcpAdapter,
    tls: loadTls(),
  };

  validateConfig(config);
  assertSafeDatabaseConfig(config);
  assertSafePortConfig(config);
  return config;
}

const WARN_PREFIX = "\x1b[33m⚠ SECURITY:\x1b[0m";

function validateConfig(config: AppConfig): void {
  if (config.host === "0.0.0.0") {
    console.warn(
      `${WARN_PREFIX} Server is binding to 0.0.0.0 (all interfaces). ` +
        `Ensure a password is set or use DISPATCH_HOST=127.0.0.1 to restrict to localhost.`
    );
  }

  try {
    const dbUrl = new URL(config.databaseUrl);
    const isDefaultUser = dbUrl.username === "dispatch";
    const isDefaultPass = dbUrl.password === "dispatch";
    const isLocalhost = ["127.0.0.1", "localhost", "::1"].includes(
      dbUrl.hostname
    );
    if (isDefaultUser && isDefaultPass && !isLocalhost) {
      console.warn(
        `${WARN_PREFIX} Default database credentials (dispatch:dispatch) used with non-localhost host. ` +
          `Set a strong password via DATABASE_URL.`
      );
    } else if (isDefaultUser && isDefaultPass) {
      console.warn(
        `${WARN_PREFIX} Default database credentials (dispatch:dispatch) detected. ` +
          `Consider setting a unique password in DATABASE_URL for production use.`
      );
    }
  } catch {
    // URL parsing failed — not our problem to warn about here
  }
}

export function assertSafeDatabaseConfig(
  config: Pick<AppConfig, "databaseUrl">,
  env: NodeJS.ProcessEnv = process.env
): void {
  // The app preview must stay isolated even outside an agent context. Validate
  // the effective driver database too: WHATWG dot-segment normalization can
  // turn an apparently nonempty URL path into pg's username/database fallback.
  if (env.DISPATCH_UPDATE_OWNER === "macos-app") {
    const url = new URL(config.databaseUrl);
    const database = new Client({ connectionString: config.databaseUrl })
      .database;
    if (
      !url.pathname.replace(/^\/+/, "") ||
      !database ||
      ["dispatch", "postgres"].includes(database)
    ) {
      throw new Error(
        "Dispatch Preview requires an explicit, dedicated database, not the production or maintenance database."
      );
    }
  }
  if (env.DISPATCH_ALLOW_AGENT_PROD_DB === "1") return;

  const isAgentContext = Boolean(env.DISPATCH_AGENT_ID);
  if (!isAgentContext) return;

  try {
    const dbUrl = new URL(config.databaseUrl);
    const databaseName = dbUrl.pathname.replace(/^\/+/, "");
    if (databaseName !== "dispatch") return;

    throw new Error(
      "Refusing to use the production 'dispatch' database from a Dispatch agent context. " +
        "Start local servers with dispatch-dev so DATABASE_URL points at an isolated database, " +
        "or set DISPATCH_ALLOW_AGENT_PROD_DB=1 for an intentional production operation."
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Refusing to use")) {
      throw error;
    }
    // URL parsing failed — let the database client report the connection error.
  }
}

export function assertSafePortConfig(
  config: Pick<AppConfig, "port">,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (env.DISPATCH_UPDATE_OWNER === "macos-app" && config.port === 6767) {
    throw new Error("Dispatch Preview cannot bind to production port 6767.");
  }
  const isAgentContext = Boolean(env.DISPATCH_AGENT_ID);
  if (!isAgentContext) return;

  if (config.port === 6767) {
    throw new Error(
      "Refusing to bind to production port 6767 from an agent context. " +
        "Start local servers with dispatch-dev so DISPATCH_PORT points at an isolated port."
    );
  }
}
