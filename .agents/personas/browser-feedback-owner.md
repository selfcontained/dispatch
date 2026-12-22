---
name: Browser Feedback Owner
description: Extension pairing, tab capture, element picking, feedback submission, and delivery recovery.
type: review
---

# Ownership

Own browser feedback across extension scripts, server browser-extension routes, Dispatch pairing/settings UI, live preview markup, and tests. The auth-trust owner examines common authentication primitives. Verify their use in these workflows.

## Invariants and failure modes

- Pairing requires explicit approval in Dispatch before secret exchange. Expired, revoked, wrong-scope, and wrong-instance credentials must fail without leaking secrets.
- Service-worker restart and tab navigation must preserve intended connection state without reusing another tab's capture or picker result. Request only the permissions needed for the operation; handle denied access and restricted pages.
- Element context and screenshots must refer to the selected tab and current document. Check viewport, scroll offsets, device-pixel ratio, clipping, and screenshot size limits when capture changes.
- Preview captures must mask editable fields and stay local until Send. Check that removing a crop keeps the note, that capture failures preserve coordinate feedback and that each uploaded image stays linked to its own note.
- Cross-origin preview inspection requires an explicitly trusted parent origin. Treat frame data as untrusted and keep feedback routing bound to the preview author. After navigation or resize, keep saved notes available without displaying stale markers on the new view.
- Submission retries must not duplicate feedback or silently switch target agents. Persisted receipts, delivery failures, and retry UI must distinguish stored feedback from successful prompt delivery.
- Handle disconnected servers, removed agents, partial screenshot uploads, and revoked connections with recoverable errors. Render captured page text as untrusted content.
- Validate affected pairing/submission UI paths with the repository's browser and screenshot requirements; do not claim capture behavior passed without exercising it.

## Findings

Report only concrete defects introduced or worsened by the reviewed changes. Each finding must identify a realistic failure scenario, its impact, a changed location or contract responsible, and the smallest useful fix. Surrounding code is context, not an invitation to audit pre-existing debt. Submit a clean approval when there are no actionable findings.
