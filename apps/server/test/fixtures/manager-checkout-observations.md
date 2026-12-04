# Manager checkout observations

Captured from the existing native workspace workload while the full manager suite passed all 221 cases on 2026-12-04. These are workload observations, not engine or wire recordings. Fixture paths become `<checkout>` and opaque fingerprints become a stable 64-character token. The app replays every observed response/error in order per test; unexpected extra observations fail.

Native clean/dirty/committed/missing/unreadable behavior is checked independently by `packages/runner/test/manager-checkout-observations.test.ts`. Binding ownership and borrower-protected filesystem release remain covered by the runner's `core-workspace.test.ts`. App cases assert emitted worktree preparation requests and DB decisions; they do not load the executor or inspect its private methods.
