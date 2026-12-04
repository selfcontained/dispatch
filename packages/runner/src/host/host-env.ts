import { launchedBin } from "./engine-spec.js";
import type { Req } from "@dispatch/runner-protocol/contract";
import { MAX_INLINE_FIRST_TEXT_BYTES } from "@dispatch/runner-protocol";
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { rootCertificates } from "node:tls";
import type { AcpEngineId, EngineBins } from "@dispatch/runner-protocol/host";
import type { RemoteLaunch } from "@dispatch/runner-protocol";
import {
  hostFile,
  type HostLaunch,
} from "@dispatch/runner-client/host-framing";
import type { HostSearchPath } from "./types.js";
import { runnerEmbedding } from "../embedding.js";

/** Runner-owned launch bindings, before the host loads the login shell. */
export function buildLaunchEnv(input: {
  agentId: string;
  engine: AcpEngineId;
  filesDir: string;
  helperBin: string;
  env?: Req<"session.launch">["env"];
  mcpOrigin?: string;
  mcpCaFile?: string;
  home?: string;
}): Pick<HostLaunch, "env" | "pathPrefix"> {
  const bindings = {
    "session.id": input.agentId,
    "session.filesDir": input.filesDir,
    "mcp.origin": input.mcpOrigin,
    "mcp.caFile": input.mcpCaFile,
  };
  const env: Record<string, string> = {
    ...(input.engine === "claude" && {
      CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1",
    }),
  };
  for (const [name, value] of Object.entries(input.env ?? {})) {
    const resolved = typeof value === "string" ? value : bindings[value.from];
    if (resolved !== undefined) env[name] = resolved;
  }
  const pathPrefix = input.helperBin ? [input.helperBin] : [];
  if (input.home) pathPrefix.push(path.join(input.home, ".local/bin"));
  return { env, pathPrefix };
}

/** Materialize oversized first text in the runner's private host directory. */
export async function prepareHostLaunch(
  dir: string,
  launch: Omit<HostLaunch, "env" | "pathPrefix"> &
    Pick<RemoteLaunch, "overflowNotice">,
  environment: Omit<Parameters<typeof buildLaunchEnv>[0], "agentId" | "engine">
): Promise<HostLaunch> {
  const { overflowNotice, ...host } = launch;
  return {
    ...host,
    ...buildLaunchEnv({
      ...environment,
      agentId: launch.agentId,
      engine: launch.engine,
    }),
    firstText: await prepareFirstText(dir, launch.firstText, overflowNotice),
  };
}

export async function writeHostLaunch(
  dir: string,
  launch: HostLaunch,
  flag: "w" | "wx"
): Promise<void> {
  await writeFile(hostFile(dir, "launch"), JSON.stringify(launch, null, 2), {
    mode: 0o600,
    flag,
  });
}

/** What the engine reads when the caller sends no overflow notice. */
const DEFAULT_OVERFLOW_NOTICE =
  "Your instructions exceed the inline message budget. Nothing has been trimmed. Before you begin, read the entire UTF-8 file at {path}. If your file tool limits output, read it in chunks until you reach the end.";

/**
 * Keep a first text over the inline budget in the private host directory,
 * so restarts can recover it, and give the engine the caller's notice
 * naming that file instead.
 */
export async function prepareFirstText(
  stateDir: string,
  text: string | null | undefined,
  overflowNotice?: string | null
): Promise<string | null> {
  if (!text) return null;
  if (Buffer.byteLength(text, "utf8") <= MAX_INLINE_FIRST_TEXT_BYTES)
    return text;
  const file = hostFile(stateDir, "firstText");
  await writeFile(file, text, { mode: 0o600 });
  return (overflowNotice ?? DEFAULT_OVERFLOW_NOTICE).replaceAll(
    "{path}",
    JSON.stringify(file)
  );
}

/** Called in the host, after the login shell and the profile files are loaded. */
export function buildHostEnv(
  launch: Pick<HostLaunch, "env" | "engine" | "pathPrefix"> &
    Partial<Pick<HostLaunch, "bins" | "effort" | "trustCaFile">>,
  stateDir: string,
  searchPath: HostSearchPath,
  shellEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env = { ...shellEnv, ...launch.env };
  for (const key of runnerEmbedding().engineEnvExcludes) delete env[key];
  if (launch.effort != null) {
    delete env.CLAUDE_EFFORT;
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
  }
  const ca = launch.trustCaFile;
  if (ca) {
    // Each host and consumer owns its bundle: corporate roots for one agent
    // or tool must never replace another agent's or tool's trust configuration.
    env.NODE_EXTRA_CA_CERTS = localAgentCaBundle(
      ca,
      env.NODE_EXTRA_CA_CERTS || env.SSL_CERT_FILE,
      hostFile(stateDir, "nodeCa")
    );
    if (launch.engine === "codex") {
      env.CODEX_CA_CERTIFICATE = localAgentCaBundle(
        ca,
        env.CODEX_CA_CERTIFICATE || env.SSL_CERT_FILE,
        hostFile(stateDir, "codexCa")
      );
    }
    env.CURL_CA_BUNDLE = localAgentCaBundle(
      ca,
      env.CURL_CA_BUNDLE || env.SSL_CERT_FILE,
      hostFile(stateDir, "curlCa")
    );
  }
  env.PATH = searchPath.withEngineBinDir(
    [...launch.pathPrefix, shellEnv.PATH ?? ""].join(path.delimiter),
    launch.bins && launchedBin(launch.engine, launch.bins)
  );
  return searchPath.withToolSearchPath(env);
}

function atomicWrite(file: string, data: string) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, data, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * A trust bundle for one consumer: the public roots, an existing custom
 * bundle, then the caller's CA. The caller names the CA by its file.
 */
export function localAgentCaBundle(
  caPath: string,
  existingBundle: string | undefined,
  output: string
): string {
  const certificates = [...rootCertificates];
  if (existingBundle) certificates.push(readFileSync(existingBundle, "utf8"));
  certificates.push(readFileSync(caPath, "utf8"));
  atomicWrite(output, certificates.join("\n"));
  return output;
}
