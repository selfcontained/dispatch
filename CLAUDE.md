# Claude Code Instructions

<!-- Keep behavioral rules in sync with AGENTS.md (used by Codex agents). -->

## Project Structure (pnpm monorepo)

```
dispatch/
├── pnpm-workspace.yaml       # workspace config
├── apps/
│   ├── browser-extension/     # Chrome extension for browser feedback (dev preview)
│   ├── server/                # Fastify API server (@dispatch/server)
│   │   ├── src/               # backend source
│   │   │   ├── agents/        # agent manager, lifecycle; acp/ holds the host, driver and runtime
│   │   │   ├── brain/         # repo-scoped shared memory (objects + event log)
│   │   │   ├── chat/          # the stream: blocks, threads, feed, delivery envelopes
│   │   │   ├── db/            # PostgreSQL migrations and queries
│   │   │   ├── jobs/          # job scheduler, runner, reporting
│   │   │   ├── files/         # file storage
│   │   │   ├── notifications/ # Slack + job notifiers
│   │   │   ├── observability/ # service resources sampling, subsystem tracker
│   │   │   ├── personas/      # persona launch profiles: loader, authoring, review-diff builder
│   │   │   ├── routes/        # HTTP route handlers
│   │   │   ├── server/        # server runtime helpers (lifecycle, auth, prompts)
│   │   │   ├── shared/        # shared utilities — git/, github/, lib/, mcp/
│   │   │   ├── templates/     # template service and storage
│   │   └── test/              # unit tests (vitest)
│   ├── site/                  # public website (Astro, deployed to Cloudflare)
│   └── web/                   # Vite React frontend (@dispatch/web)
│       └── src/
├── e2e/                       # Playwright E2E tests
├── bin/                       # dispatch-dev, dispatch-server, install-dispatch, etc.
├── scripts/                   # e2e-isolated.sh, generate-icon-colors.ts
├── plugins/
│   └── dispatch/              # official Dispatch plugin (skills for Claude Code + Codex)
├── release-notes/             # release notes for the next release
├── .dispatch/                 # repo-level Dispatch config
│   ├── config.json            # repo-level settings (e.g. Linear integration)
│   ├── job-state/             # persistent state files for recurring jobs
│   ├── personas/              # persona definitions (*.md)
│   └── tools.json             # repo-specific MCP tools + lifecycle hooks
└── docs/
    └── jobs/                  # job prompt definitions (backup copies)
```

- Use `pnpm` (not npm) for all package management.
- Shared utilities live in `apps/server/src/shared/` — import via relative paths (e.g. `../shared/lib/run-command.js`).

## CRITICAL: Stay in Your Worktree

If you were started in a git worktree (check: does your working directory contain `.dispatch/worktrees/`?), **every file path you read, write, edit, or delete MUST use the worktree path**. Never `cd` to or reference the parent repo at `/Users/brad/dev/apps/dispatch/` directly — that is the main working tree and other agents or the user may be working there. Edits to the wrong tree silently land in the wrong place, cause merge conflicts, and get lost.

- Your working directory is your worktree root. Use relative paths or the full worktree-prefixed absolute path.
- Run `git` commands from your worktree — they automatically operate on the correct branch.
- Run `pnpm`, `vitest`, and other tools from the worktree root so they pick up your changes.
- If you need to verify which tree you are in: `git rev-parse --show-toplevel`.

## UI Validation

- For any UI/layout/style/feature change, validate behavior in Playwright before marking the task complete.
- Include at least one Playwright interaction that covers the changed UI path (for example: open/close panes, modal flow, or action button state changes).
- Capture at least one screenshot per validation flow and post it as a file attachment with the `post` MCP tool (`attachments: [{ type: "file", path }]`). Never leave screenshots local-only.
- For pages with SSE/WebSocket activity, do not use Playwright `waitUntil: "networkidle"` for readiness checks.
- Use `waitUntil: "domcontentloaded"` (or `"load"`) and wait for concrete UI-ready signals (visible control/text/state) instead.
- **Browser cleanup**: When you are done with Playwright validation, call `browser_close` to shut down the browser. Leaving browsers open wastes resources on headless VMs.

## Component Preference

- Prefer shadcn/ui components over hand-rolled UI when an equivalent shadcn option exists.
- Only hand-roll when there is no suitable shadcn primitive or composition path.

## User-Facing Copy

- Do not explain a UI with long text. If a screen, dialog, alert, card, footer, toast or empty state needs a paragraph to be understood, change the design: structure, labelled values, status badges, icons, and placement at the moment of action.
- Keep copy minimal: a few words per line, no parentheticals, no repeated warnings across surfaces. Never fix unclear UI by appending a sentence.
- Supporting detail goes behind a disclosure or in docs, not on the surface.

## UI Design Defaults

Scale to the change; judge the result against the user's task, not personal taste or fixed counts of paragraphs, buttons or widgets.

- Copy/spacing fixes stay lightweight (existing UI Validation duties still apply): a before/after screenshot of the touched element and reviewer glance; no checkpoint or self-score.
- New control/state in an existing screen: briefly say in the task conversation what the user is trying to do and the primary result/feedback.
- Substantial screen, section or multi-step flow: before coding, post in the task conversation a short checkpoint with a rough text layout — the user's job and decision/action per view, information needed first/next versus supporting detail, dominant action and success/failure feedback, existing shadcn/nearby patterns to compose, and states to exercise (empty/loading/error/success/disabled) plus mobile behavior. This is not a new user-approval gate; existing task-specific and consequential approvals still apply.
- Make the next step obvious and any dominant action visually dominant. Group and rank related content; use concise task-worded copy without repetition, recognizable status/results, consistent spacing and readable responsive density at ~390px and desktop, with accessible labels, focus and keyboard order.
- Keep essential privacy/security/cost/destructive consequences visible at the decision; only supporting detail may collapse or link away. Legitimate primary inputs such as tokens and URLs stay prominent; raw manifests/logs/JSON needed only for copying or inspection can use copy/disclosure with a one-line purpose.
- Drive the actual served flow at desktop and mobile widths and capture key states. Report which criteria and states you actually checked and any unreachable states or evidence limits; no fixed-length self-score or checklist for light changes. Build/test success and screenshot existence alone do not establish design quality.
- Reviewers must open screenshots or the served preview, assess these outcomes, and flag missing or insufficient evidence rather than infer rendering from JSX. Report when proof cannot be viewed.

## Frontend State Ownership

- Default to colocating state with the smallest component that fully owns the UI and behavior.
- Do not lift state to a route, layout, or app root unless multiple siblings must coordinate through a shared owner.
- Treat route/layout-level state as a fallback, not a default. Those layers should not become new dumping grounds.
- Treat global client state (including Jotai atoms) as rare and justified only for truly cross-cutting concerns.
- If a piece of state only drives one feature subtree, keep it in that subtree even if persistence is needed. Prefer a small local persistence helper over promoting the whole state domain to global state.
- Prefer URL state over in-memory UI state for shareable/navigation state such as selected entity, active detail pane, or tab when that state should survive reloads, deep links, or back/forward navigation.
- Prefer React Query for server state, request lifecycle state, caching, invalidation, optimistic updates, and background refetching. Do not mirror API state into local UI state unless there is a specific UI-only derivation that cannot be computed from query data.
- Before adding a new atom, first ask:
  1. Is this server state? Use React Query.
  2. Is this only used by one component or feature cluster? Keep it local.
  3. Is this shareable navigation state? Put it in the URL.
  4. Is this truly app-wide and cross-cutting? Only then consider Jotai.
- `App.tsx` is a composition root, not a feature implementation file. Do not add feature-specific dialog state, selection state, or view toggles there when they can live lower in the tree.

### Persisted UI state (localStorage)

- For UI state that needs to survive reloads, prefer jotai's `atomWithLocalStorage` helper in `apps/web/src/lib/store.ts` over a hand-rolled `useState` + `useEffect` pattern. The helper handles SSR-safety, JSON serialization, read-on-mount, and write-on-change in one place — and it sidesteps the read/write effect-ordering races that come up when persistence keys change at runtime.
- When the persisted value needs to be keyed by another value (cwd, agent ID, route segment, etc.), use jotai's `atomFamily` to produce one atom per key rather than building a custom prefix scheme on top of plain atoms. Example: `atomFamily((cwd: string) => atomWithLocalStorage(\`dispatch:foo:${cwd}\`, default))`.
- This is the one place where Jotai is preferred over local state even for feature-specific UI — the persistence machinery belongs in a shared spot, and the atom's identity stays stable across mounts so the value reads back correctly when the dialog/component remounts.

## Pre-Completion Checks (Mandatory)

Before marking any task as done, run the following checks and fix any failures:

1. **Type checking**: `pnpm run check` (runs `tsc --noEmit` for backend + web).
2. **Web finalization**: If any files under `apps/web/` changed, run `pnpm run finalize:web` (type check + production build).
3. **E2E tests**: Full automated regression E2E runs in PR GitHub Actions, not as a mandatory local check. Only when the change includes new or updated E2E tests, run that coverage locally with the existing isolated runner and `--no-deps` to exclude dependent projects, selecting the changed specs (for example, `pnpm run test:e2e --no-deps e2e/tasks-board.spec.ts`) or cases (`pnpm run test:e2e --no-deps e2e/tasks-board.spec.ts --grep "case name"`). The runner creates its own isolated DB and server. Do not run the unmodified full suite locally.
4. **Unit tests**: `pnpm run test` (Vitest) if backend logic changed.

- Keep all other applicable local checks, including lint, format, and build checks required by the task. Real served-UI Playwright interactions, screenshots, browser cleanup, and retained previews above are separate from the automated E2E suite and remain required for UI changes.
- Do not consider a task complete until all applicable checks pass. Required PR CI must pass on the current head before merge; full-scope CI includes the full E2E suite.
- If a pre-existing test is flaky (fails before your changes too), note it in your response but do not skip the rest of the suite.

## Web Finalization

- If any files under `apps/web/` changed, run `pnpm run finalize:web` before marking the task complete.
- After running `pnpm run finalize:web`, verify the served app via the repo MCP dev tools when the task affects UI/theme/rendering behavior.
- After UI/theme/rendering validation on an isolated dev stack, leave that stack running for the user to inspect unless they explicitly ask you to tear it down.
- In the final response, share only the dev stack's web UI as a live preview with `open_preview({ port: <web port>, title })`, plus the cleanup command(s) needed to stop it later. API and database addresses are internal validation details.

## Temporary Files

- Never write temporary files (screenshots, test scripts, scratch files) to the repo root.
- Use `/tmp/` or `$DISPATCH_FILES_DIR` for ephemeral files.
- Playwright screenshots should be posted as file attachments via the `post` MCP tool, not saved locally.

## Dev Server Management (CRITICAL)

- **NEVER run `pnpm run dev` directly** in your terminal — it will block your session and killing it can kill your agent process.
- **NEVER use `pkill`, `killall`, or `lsof | xargs kill`** to manage dev servers — these can kill your own agent process.
- Use the repo MCP dev tools to manage dev environments: `repo_dev_up`, `repo_dev_restart`, `repo_dev_down`, `repo_dev_status`, and `repo_dev_logs`. They spin up an isolated DB, API server, and Vite frontend on auto-selected free ports.
- **Prefer `repo_dev_restart` over `repo_dev_down` + `repo_dev_up`** when you need to pick up code changes. Restart reuses the same ports and DB — no wasted time recreating containers. Only use `repo_dev_down` when the user asks or you're done for good.
- If you start a validation stack for user review, do not tear it down automatically at the end of the turn unless the user explicitly asks.
- `repo_dev_up` auto-selects free ports and prints the URLs — just use the printed URLs.
- Share a running dev server with `open_preview({ port, title, path? })`, never a URL. Dispatch proxies that port on your runner through its runner tunnel, so the same call works on local and remote runners; it posts the preview card and returns a `previewId`. The server must accept connections on `127.0.0.1` (the `0.0.0.0` helper default does); pass `host` when it listens on a specific address. Preview only the web (Vite) port; keep API and database addresses internal to validation and share cleanup commands separately. Call `close_preview({ previewId })` when you stop the server for good. Honor `DISPATCH_HOST` from the checkout’s copied `.env` before deriving server bindings; do not let the installed app’s inherited localhost-only binding override it.

## Backend Testing Safety

- Treat `127.0.0.1:6767` as production by default; do not stop or kill the existing production server for ad-hoc testing.
- When backend changes need local validation, use `repo_dev_up` and point validation tooling to the printed URL.
- Only operate on production (`:6767`) when explicitly requested by the user.

## Development Database

- Production uses the `dispatch` database. Never connect to it from dev servers.
- `repo_dev_up` creates an isolated Postgres container with its own port — no manual `DATABASE_URL` setup needed.
- Migrations run automatically on API server start.

## Optional VM Release Validation

VMs are for high-risk installation, service-manager, or release-artifact
changes—not ordinary development or the default test suite. Follow [docs/vm-release-validation.md](docs/vm-release-validation.md)
when that validation is warranted.

**Always ask the user before provisioning, starting, resetting, modifying, or
using a VM.** This applies even when a named local VM already exists. Explain
the scenario to be exercised, expected resource/use impact, and whether the
VM will be changed or cleaned up. Do not make VM validation a prerequisite for
unrelated changes or CI.

## The Stream

- In chat, ordinary replies stream automatically. Avoid duplicating them. Check `get_conversation_context.visibility` when unsure. In background turns, ordinary output is hidden by default. Use `post({ text })` once for a requested result, blocker or changed commitment. Keep routine acknowledgements quiet. Use `open_preview({ port, title, path? })` for a runnable dev server on your runner (it posts the `preview` card; `post` rejects `{ type: "preview", url }`) and `close_preview({ previewId })` when that server stops. Use `post` for other structured content: a `link` (`{ type: "link", url, title }`) for a doc, deployed site or other external URL, a `pr` attachment for a pull request, a `code` attachment for IDs, commands and env values, a `file` attachment for screenshots and reports, a `question` or `form` block for a decision.
- Activity is derived from the runtime and open questions or forms; do not emit status events. A posting receipt or pickup indicator is not an answer or proof that work is complete.
- `post` with `to: <agentId>` reaches another agent; children post into their parent's stream. Revise a block with `update`.

## Personas

- When asked to launch a persona (e.g., "run security review", "test this as an end user"), use `launch_agent` with `persona: <slug>`; the `prompt` is the persona's briefing.
- Make the briefing thorough: what was built, key files changed, areas of concern, and any specific instructions from the user.
- Be explicit about scope in the briefing — tell the persona what the changes are and what is NOT in scope. This helps them avoid flagging pre-existing issues.
- Available personas are defined in `.agents/personas/` as markdown files, plus Dispatch's built-in `code-review` generalist. Call `list_personas` for the effective list.
- A reviewer persona posts one `review` block (summary and findings) to the agent that launched it; each finding is a thread. The launcher replies with `post`, `replyTo: <finding id>`, and `to: <reviewer agent id>`. The reviewer verifies and resolves the finding with `update` on the finding's id (`{ state: { status: "fixed" } }`, or `{ state: { status: "dismissed", note } }`).
- After launching a reviewer, finish independent work and end the turn when findings are needed. Reviews arrive as new prompts; do not sleep or poll for them.
- When acting as a persona agent, only provide feedback on code and behavior that is part of or directly affected by the changes in the diff. Do not flag pre-existing issues.
