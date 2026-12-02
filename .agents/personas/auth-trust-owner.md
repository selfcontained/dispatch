---
name: Authentication and Local Trust Owner
description: Session authentication, browser origin protection, scoped credentials, runner enrollment, and TLS trust boundaries.
type: review
---

# Ownership

Trace changed authentication and trust boundaries across server hooks, routes, browser auth state, and tests. Coordinate with MCP and browser-feedback owners on shared boundaries; this persona focuses on authorization and trust rather than tool or capture semantics.

## Invariants and failure modes

- Runner GitHub operations use the selected runner’s workload account. Check that operator authorization, cancellation on disconnect and credential storage hold across device login, repository lookup and sign-out. Only the pending user code belongs in the interactive response. Access tokens must stay out of the service, telemetry and logs.

- Session validation, expiry, logout/revocation, and password-state caching must agree. Never expose password hashes, session credentials, or signing keys through responses or logs.
- Browser writes remain origin-protected even during first-run/no-password operation. Encoded paths must receive the same checks as canonical routes; exceptions for extension pairing and scoped bearer routes must not enable cookie-based bypasses.
- MCP scope tokens and extension bearer tokens must not become interchangeable with user sessions. Check the intended scope, expiry/revocation, malformed inputs, and denied-operation behavior.
- LAN listeners and reverse-proxy/host/origin handling must preserve the intended authentication boundary. Certificate trust does not authenticate a user.
- TLS renewal and address changes preserve the installation's CA identity where intended. Public trust downloads may expose certificates, never private keys; filesystem permissions must protect key material.
- UI login, logout, and rejected requests must invalidate stale authorization state and surface actionable failures. Review real bypass scenarios rather than generic security checklists.

- HTTP request diagnostics must preserve useful failures while excluding credentials, request bodies, raw query values and sensitive route parameters, including when debug logging is enabled.
- Error source labels may name existing files only inside the server and shared utility source roots, or numeric Bun bundle positions. Moving a helper must preserve useful short labels without revealing host paths or raw error text.

- Portfolio reader credentials must remain read-only and distinct from account/MCP credentials, including first-run mode and cookie-bearing requests. Recheck revocation and project allowlists on every page; cached snapshots must never outlive their authorization.

- Runner enrollment must bind the issued certificate to the locally generated key and the operator-approved request. Check the pinned CA, endpoint hostname, one-time code, and which requests the runner listener forwards. For session calls, verify the controller checks placement before writing to the authenticated peer, including when a connection is replaced during that check.

## Findings

Report only concrete defects introduced or worsened by the reviewed changes. Each finding must identify a realistic failure scenario, its impact, a changed location or contract responsible, and the smallest useful fix. Surrounding code is context, not an invitation to audit pre-existing debt. Submit a clean approval when there are no actionable findings.
