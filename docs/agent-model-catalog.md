# Agent model catalog

Dispatch starts with a seed catalog in `apps/server/src/shared/agent-models.ts`.
Each runner replaces the seed with the models its engine reports. The active
catalog supplies the choices for the create-agent API and `launch_agent` MCP
tool. Omitting a model uses the CLI default.

The bundled Claude and Codex adapters advertise `session/options`. Dispatch
uses it to read the catalog and per-model reasoning levels before launching a
chat. It marks the engine's recommended level when offered. Older adapters or
models missing effort metadata can still require a session probe. A running
agent's controls follow the current session, including speed tiers when the
adapter offers them. Changing speed affects that session only.

Agents launching agents over MCP cannot see the catalog any other way, so
`describeAgentModelCatalog()` renders it into the `model` parameter description
of `launch_agent`, `create_job`, `update_job`, `create_template`, and
`update_template`. That text is derived
from the catalog — editing the catalog updates it, no separate step.

## Turning models off

**Settings → Agents** filters the catalog per agent type
(`apps/server/src/agents/model-availability.ts`). It is only a filter. The
catalog, model ids and Default are unchanged.

- A model that is off can't be **newly chosen**: pickers and tool descriptions
  omit it, and `validateAgentModelChoice` rejects it. Use that function at any
  new place a model is chosen.
- A **saved** choice keeps working. Launching a template, job, trigger or task
  override, resuming an agent, saving an unchanged value, and duplicating a
  template use `validateAgentModel`, or pass the saved value to the choice
  check.
- **Default** still lets the CLI choose, including a model that is off.
- The first list an engine reports is the baseline. An id it lists later for
  the first time is New until seen in a list, and starts on or off by
  **Auto-enable new models**.
- The filter keys on the engine's id. A moving alias such as `opus` keeps its
  setting when the version behind it changes, and that change isn't New.

## Maintenance sources

- [Codex model selection](https://learn.chatgpt.com/docs/models.md)
- [Claude Code CLI reference](https://code.claude.com/docs/en/cli-usage)

## Updating the seed catalog

Use only the provider documentation linked above. Before adding an ID, verify
that it is accepted by the relevant launcher, not merely available in a
provider API:

- **Codex:** Check the Codex model-selection documentation for IDs supported by
  the installed Codex CLI. Include current coding-capable model aliases and
  variants, but exclude API-only models such as embeddings, image, audio, and
  moderation models. Cross-check every ID against the installed CLI's model
  registry before adding it. Two registries exist, and they are not
  interchangeable evidence:
  - The **embedded fallback registry** — install-wide, shipped in the binary;
    inspect with `strings $(readlink -f $(which codex)) | grep '"slug"'`. This
    is the bar for an unlabeled entry: a slug here exists for every account.
  - The **remote catalog cache** at `~/.codex/models_cache.json` — per-account
    (each entry's `slug` is the accepted ID). A slug found only here may not
    exist for other accounts; add it with a qualifier in its label (e.g.
    "(preview)") or hold it until it reaches the embedded registry.

  Doc prose and config examples (e.g. `model = "gpt-5.6"`) are not evidence
  that a slug exists — the CLI silently reroutes unknown models to the account
  default, so a bogus ID fails only subtly.

- **Claude Code:** Check the Claude Code CLI reference. It supports the moving
  `opus`, `sonnet`, `haiku`, and `fable` aliases plus documented full model IDs;
  prefer an alias so the entry tracks the provider's current model, and add a
  full ID only when a specific pinned version is wanted and available to the
  intended account.

Keep the `Default` UI option untouched: it deliberately sends no model flag.
Update the catalog, its labels, and this document when a provider adds, retires,
or renames a model. New choices must belong to the runner's active catalog.

When removing an id, first check for active agents using it: selected models
persist in `agents.model` and are passed through unchanged on resume. Existing
agents with a retired id can therefore fail at the CLI until their model is
changed or the provider restores the id. Stored models on templates and jobs
are normalized in the UI: `useAgentModelCatalog`'s `normalizeModel` maps ids
absent from the loaded catalog to Default at save time, so removed ids don't
strand their edit forms. Run the relevant server tests plus `pnpm run check`
before opening a draft PR.

## Antigravity

Settings → Updates shows the official installer and checks Google's native release manifest. A verified user-owned `~/.local/bin/agy` can update in place. Sign in on the runner’s page or run `agy acp --login` on the runner. Set `DISPATCH_ANTIGRAVITY_BIN` to override discovery. Dispatch uses the signed-in subscription and does not report remaining quota. Version 1.5.21 advertised Gemini 4 Hydrogen and four thinking levels through ACP. The first-launch seed comes from the recorded session configuration in `apps/server/test/fixtures/antigravity/config-options.json`. To refresh it, initialize the installed CLI over ACP and inspect `session/new` without submitting a prompt. Account-reported options replace the seed. Restricted sessions use the CLI’s default permission mode. On resume, an unavailable model or effort falls back to the engine setting. Background-work reporting is unavailable.

Steering uses Dispatch's usual choices and queue. A follow-up sent while a turn runs goes to `agy acp` as a second `session/prompt`, which the CLI folds into that turn. Version 1.5.21 answered the earlier request at once with `end_turn` and no usage. The newest request then carried the rest of the turn, its stop reason and the turn's usage. This held even when the follow-up arrived on the turn's last chunk. A follow-up sent after the CLI had answered ran as a new turn. The CLI sends nothing that identifies the follow-up when the model reads it, and it does not advertise Dispatch's receipt extension. So Antigravity deliveries stop at **Delivered · pickup unconfirmed** and never show **Picked up**. The recorded wire traces are in `apps/server/test/fixtures/antigravity/steering/`, and the driver tests replay them.

## Repeatable audit

`pnpm tsx scripts/audit-agent-models.ts` re-verifies the whole catalog against
the installed CLIs mechanically — the Codex binary's embedded registry and
per-account cache, the Claude binary's accepted ids, and the retirement
dates below. It
exits 1 on drift. Run it whenever you edit the catalog; it also backs the
recurring `model-catalog-audit` Dispatch job (prompt in
`docs/jobs/model-catalog-audit.md`) so drift is caught without anyone
re-deriving the evidence by hand.

## Known upcoming retirements

Check this list on every catalog edit and prune entries whose date has passed.
Record each one as a bullet with the date in bold — `audit-agent-models.ts`
parses this section for `**YYYY-MM-DD**` and fails once a date is behind us.

- None currently tracked. `gpt-5.4` and `gpt-5.4-mini` retired 2026-08-31 and
  were removed; their successors are `gpt-5.6-terra` and `gpt-5.6-luna`.
- `gpt-6-sol` and `gpt-6-luna` added 2026-09-22, remote-cache-only (not yet in
  the embedded fallback registry) — labeled "(preview)" per the qualifier
  rule above until they show up in `strings $(which codex) | grep slug`.
  `gpt-6-terra` does not exist; Terra remains at `gpt-5.6-terra`.
