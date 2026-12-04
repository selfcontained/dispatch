# ACP boundary fixtures

`claude-agent-acp/0.108.0` and `codex-acp/2.7.0` contain synthetic cases derived
from the repository's fake engine and stream-recorder cases. These are not live
adapter recordings. `tested` means that an exact adapter pin has golden mapping
coverage, not that every upstream event has been observed live.

Each file contains initialize identity, ACP session notifications, prompt
responses, and expected runner events. Step 2 feeds notifications directly to
the unused normalizer; step 3 should reuse these expectations through the wired
driver, including permission snapshots and turn lifecycle events. No raw-event
translator is involved.

To update a bundled adapter, record/sanitize fixtures under its new version,
update the dependency, then run `pnpm exec tsx scripts/generate-adapters.ts` from
`packages/runner`. The pin and generated-list checks fail for missing fixtures.

Real recordings dated 2026-12-04 live in `real-session.json`: Claude adapter
0.108.0 on Haiku, Codex adapter 2.7.0 on Luna, and Antigravity 1.5.23 on Hydrogen
(low effort). Each used one session on an isolated dev stack. The host was
stopped/resumed after correcting the capture environment variable, then a tiny
file edit and readback were recorded. Model and effort settings were exercised
while idle; model switches do not imply inference on those models. Claude Haiku
4.5 removed the effort setting; Haiku was restored before setting low effort.
Codex includes an additional one-sentence turn on 5.6 Luna. OpenCode is installed
but reports no authenticated integrations, so no live session was run.

The real files include sanitized initialize data, ordered notifications, prompt
responses, and settings response snapshots with independently inspected expected
normalizations. Home/workspace paths, session identifiers, emails, UUIDs and raw
tool outputs are sanitized; UUID substitutions preserve distinct identities.
They observed text, edits/diffs, terminal output, usage, commands, settings, and
notices. Antigravity emitted its plan as `update_steps` tool calls rather than a
plan notification. No engine requested permission in these full-access sessions;
no compaction was forced. Synthetic fixtures retain those unobserved cases.

Capture is opt-in with `RUNNER_ACP_RECORD=/private/capture/directory`, which must
already exist. The host appends inbound ACP NDJSON to `<agentId>.jsonl` with mode 0600. The prefix intentionally avoids `DISPATCH_*`, which the existing child
environment scrubber removes. Never commit raw captures; sanitize and inspect
fixture data first, then unset the variable and archive recording agents.
