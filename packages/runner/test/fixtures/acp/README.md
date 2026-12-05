# ACP boundary fixtures

These are small, noncontiguous excerpts, not full conversation transcripts.
`real-session.json` contains recorded adapter messages; `synthetic.json` is
explicitly fake. Expected events were selected from the original inspected
goldens, not regenerated from the normalizer being tested.

## Capture and trimming

Recorded on 2026-12-04, one session per engine on an isolated dev stack:
Claude ACP 0.108.0 / Haiku, Codex ACP 2.7.0 / Luna, Antigravity 1.5.23 /
Hydrogen (low effort). Model/effort settings changed while idle; OpenCode had
no authenticated integrations and was skipped. Recording was opt-in with
`RUNNER_ACP_RECORD=/private/capture/directory` (existing directory, files 0600).
Raw captures were sanitized before committing; recording agents were archived.

The trim removed repeated chunks, duplicate calls and commands, inventory
catalogs, redundant settings snapshots and unused initialize capabilities.
Retained updates remain in recorded order. Long payloads retain their first
100 characters; option/command/location lists retain one recorded entry.
Only model/effort setting samples remain; unused `args`, `name`, envelope
session IDs and vendor metadata were removed. Normalizer-significant parent
metadata remains in the synthetic case. IDs and discriminants were preserved.
Some tool updates refer to earlier calls outside the excerpt; driver replay
checks normalization, not whether an excerpt is a complete tool lifecycle.

The three real files total about 835 lines / 20 KB (previously about 18,100
lines / 813 KB). The single 229-line synthetic file replaces two identical
400-line files. JSON uses normal repository formatting; the reduction is data
removal, not minification.

## Coverage retained

| Source      | Recorded examples / special shapes                                                                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude      | Distinct message IDs; partial input/location patches; diff in an update; wrapped console text; commands, title/time, usage, notice; model config response; dropped current-mode update. |
| Codex       | Distinct message IDs; diff on the initial edit call; status-only completion; model/effort options; usage and warning notice.                                                            |
| Antigravity | No message ID; `update_steps` plan represented as an ordinary tool call; explicit kinds on updates; diff and wrapped execute output; effort config, commands, title and usage.          |
| Synthetic   | Thought, all three plan forms, compaction/update chunks, parent tool ID, terminal reference, unknown-kind drop.                                                                         |

No real thought, compaction, permission request or steering receipt was observed
in these full-access recordings. Those are not fabricated as real examples.
Permission snapshots, steering receipts, turn settlement and exit are driver
lifecycle events rather than normalizer session updates; their synthetic/live
fake-engine coverage remains in `adapter-integration/acp-driver.test.ts` and
other runner driver tests. Provider compaction and app recorder projection
coverage remains separate from these adapter excerpts.

The direct golden suite compares all normalized updates against fixed expected
events; the driver golden suite replays the same excerpts through the ACP SDK.
Dropping a notice or compaction event was mutation-checked to fail the matching
golden. Missing-ID, boundary-change and truncation recorder tests remain in the
server suite.

For a new bundled adapter pin, record/sanitize a fixture under the new version,
update the dependency, then run `pnpm exec tsx scripts/generate-adapters.ts`
from `packages/runner`. The pin/generated-list checks reject missing fixtures;
`tested` means exact-version mapping coverage, not that every kind was seen live.
