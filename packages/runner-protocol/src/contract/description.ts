import { runnerId } from "./opaque.js";
import {
  array,
  boolean,
  integer,
  literal,
  object,
  optional,
  record,
  string,
  type Infer,
} from "./schema.js";
import { build } from "./types.js";

/**
 * Optional capabilities. Everything else is baseline. Adding one changes the
 * surface snapshot.
 */
export const selfUpdateCapability = object({
  protocol: integer,
  os: string,
  arch: string,
  version: string,
  revision: string,
  installedSha256: string,
  handoff: object({ reads: array(integer), writes: integer }),
  pendingAttemptId: optional(string),
  fenceUnreadable: optional(literal(true)),
});

/**
 * What a runner says about itself. Deliberately no field that says local or
 * remote, and no OS, transport, limits or workspaces.
 */
export const runnerDescription = object({
  runnerId,
  displayName: string,
  /** For labelling only. Behaviour is selected through capabilities. */
  builtIn: optional(boolean),
  build,
  protocol: integer,
  engines: array(string),
  capabilities: object({
    sessionEvents: optional(
      object({
        version: integer,
        adapters: record(object({ name: string, version: string })),
      })
    ),
    selfUpdate: optional(selfUpdateCapability),
    /** `port.connect` and its data carrier, by frame protocol version. */
    previewTunnel: optional(object({ version: integer })),
    localMcp: optional(boolean),
    repositoryPicker: optional(boolean),
    /** Explicit filesystem path targets for checkout views and git.context.
     * Without this capability, use a bound session or supported repository target.
     * Git discovery queries keep their own path-target schemas. */
    pathCheckoutViews: optional(boolean),
    revoke: optional(boolean),
    rename: optional(boolean),
    ideOpen: optional(boolean),
    updateMode: optional(string),
    sources: optional(
      object({
        directory: boolean,
        repository: boolean,
        defaultBaseBranch: string,
      })
    ),
  }),
});

export type RunnerDescription = Infer<typeof runnerDescription>;
