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

No live sessions were recorded in this change. OpenCode and Antigravity need
versioned initialize recordings before they can be listed as tested. Existing
Antigravity config-only fixtures lack adapter version provenance.
