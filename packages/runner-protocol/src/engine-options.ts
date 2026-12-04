import type { EngineChoice } from "./engine-management.js";

import type { SessionSetting } from "./contract/session-events.js";

export type EngineModelChoice = {
  id: string;
  label: string;
  effort?: EngineChoice[];
};

export type EngineModelReport = {
  /** The model the engine is running now. */
  current: string;
  /** Everything it offers, groups flattened, in the engine's order. */
  choices: EngineModelChoice[];
};

/**
 * An engine's name for a model as a person would say it. codex-acp strips
 * the family off its GPT models ("gpt-5.6-sol" is published as "5.6 Sol")
 * because its own picker shows them under a "GPT" heading; the flat list
 * here has no heading, so the family goes back on.
 */
function modelLabel(value: string, name: string): string {
  // Only a bare version ("5.6 Sol") is a stripped name; anything else is
  // the engine's own wording and stays as it is.
  if (/^gpt-/i.test(value) && /^\d/.test(name)) return `GPT-${name}`;
  return name;
}

/**
 * The model option among an engine's session config options, or null when
 * it publishes none. Engines name it `model` or file it under the `model`
 * category; either counts, and the first match wins.
 */
export function modelOptionOf(
  options: readonly SessionSetting[]
): EngineModelReport | null {
  const option = options.find((o) => o.kind === "select" && o.role === "model");
  if (!option || option.kind !== "select") return null;
  const choices: EngineModelChoice[] = [];
  const add = (o: { value: string; name: string }, group?: string) => {
    // The picker has its own "Default" (no override); the engine's entry
    // for the same thing would be a second one.
    if (o.value === "default") return;
    // A grouped choice is named within its group ("GPT" › "6 Astra"); the
    // flat list needs the whole name.
    const name = modelLabel(o.value, o.name);
    const label =
      group && !name.toLowerCase().startsWith(group.toLowerCase())
        ? `${group} ${name}`
        : name;
    choices.push({ id: o.value, label });
  };
  for (const entry of option.choices) add(entry, entry.group);
  const current = option.current;
  return { current, choices };
}

export function engineEffortOption(options: readonly SessionSetting[]) {
  const effortOption = options.find(
    (o) => o.kind === "select" && o.role === "effort"
  );
  return effortOption?.kind === "select"
    ? effortOption.choices
        .filter((c) => c.value !== "default")
        .map(({ value, name, description }) => ({
          value,
          name,
          ...(description ? { description } : {}),
        }))
    : [];
}

export function compareVersions(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const pa = a.split(/\D+/).filter(Boolean).map(Number);
  const pb = b.split(/\D+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
