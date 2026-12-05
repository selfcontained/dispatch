/**
 * What a product embedding the runner supplies to every runner process,
 * built in or enrolled alike. The runner applies these values and never
 * names them; the distributing product's values are in `distribution.ts`.
 */
import type { RunnerEngine } from "./execution.js";

/** An engine plugin the runner installs, updates and checks for its product. */
export type PluginDescriptor = {
  /** The id each CLI lists the installed plugin under. */
  id: string;
  /** The plugin's own name (Antigravity lists plugins by name). */
  name: string;
  /** Its name in messages, as in "the <label> plugin". */
  label: string;
  /** The marketplace the plugin is published in. */
  marketplace: { name: string; source: string };
  /** The plugin's source repository, for CLIs without a marketplace. */
  source: { repo: string; branch: string; directory: string };
  /** Where the runner keeps its checkout of the source, under `$HOME`. */
  checkout: string;
};

/**
 * What the product supplies to every runner process it embeds, built in
 * or enrolled alike. The runner applies these and never names their values.
 */
export type RunnerEmbedding = {
  /** Shell files sourced after the login profile, in order; `$HOME` expands. */
  profileFiles: string[];
  /** Variables the runner never passes to a process it starts. */
  scrubEnv: { prefixes: string[]; keys: string[] };
  /** Variables removed from an engine's environment even when the profile sets them. */
  engineEnvExcludes: string[];
  /** Directory names left out of file indexes and change watches. */
  excludedDirectories: string[];
  /** The setting that names an engine's CLI, for error hints. */
  engineBinSetting: (engine: RunnerEngine) => string;
  /** Engine plugins the runner manages. */
  plugins: PluginDescriptor[];
};

/**
 * No product: no profile files, nothing scrubbed beyond the runner's own
 * variables, no excluded directories, no plugins. What library and test use
 * gets until an entry passes a product's embedding.
 */
export const NEUTRAL_EMBEDDING: RunnerEmbedding = {
  profileFiles: [],
  scrubEnv: { prefixes: [], keys: [] },
  engineEnvExcludes: [],
  excludedDirectories: [],
  engineBinSetting: (engine) => `the ${engine} CLI setting`,
  plugins: [],
};
