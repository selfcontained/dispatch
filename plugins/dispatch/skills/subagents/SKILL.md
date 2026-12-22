---
name: subagents
description: Delegate work to other Dispatch agents and coordinate with running ones. Use when a task splits into independent parts, needs its own worktree, or when you must message or hand off to another agent.
---

# Launching and coordinating agents

A Dispatch agent can launch other agents. Each one is a full agent — its own
session, its own working directory, optionally its own git worktree and branch —
not an in-process helper that shares your context.

That difference decides when delegation is worth it:

- **Worth it:** independent parts of a task that can run at the same time; work
  that needs its own branch or worktree; a long-running background task; a
  genuinely separate perspective on what you just built.
- **Not worth it:** anything you could finish faster yourself. A launch costs a
  separate ACP session, and the child starts with none of your context — everything
  it needs has to be written into the prompt.

For _review_ specifically, launch with `persona: <slug>` rather than a plain
agent — see the `review-workflow` and `personas` skills.

## Launching

```
launch_agent  prompt, ... (see the tool schema for the full option set)
```

Use `list_runners` to discover runner IDs, status and reported load; pass `runner` to select placement (review personas stay on your runner).
Use `list_projects` and pass `projectId` (not `cwd`) to launch into a project as the UI does; for another project, pass `child: false`.

The prompt is the child's entire world. Write it as a standalone briefing:

- What the task is, stated as a deliverable rather than a topic.
- Where the relevant code lives — actual paths, not "the auth stuff".
- What is explicitly **out** of scope. Children reliably expand scope when the
  boundary is unstated.
- What decisions have already been made and should not be relitigated.
- How you want the result reported back.

If a template already captures this launch configuration, launch from it instead
of retyping the prompt — see the `templates` skill.

### Worktrees and branches

Without a template, launches share your checkout unless you select a repository-only
project or supply `worktreeBranch`; those launches get a fresh worktree and branch.
Request a separate checkout explicitly when its edits must not collide with yours:

| Want                           | Pass                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| A new branch in a new worktree | `useWorktree: true, createNewBranch: true`; optional `worktreeBranch` (name) and `baseBranch` (default `main`) |
| An existing branch             | `useWorktree: true, baseBranch: "<branch>", createNewBranch: false`                                            |

- `worktreeBranch` names a new branch. It is rejected when `useWorktree` or
  `createNewBranch` is explicitly false. Without a name, the new branch uses the agent ID and name.
- An `origin/` prefix on `baseBranch` is stripped.
- git checks out a branch in only one worktree at a time. You can't check out
  `main`, or any branch another worktree already has, as an "existing branch".
  Start a new branch from it instead.
- Creating a worktree without a template defaults `createNewBranch` to true.
  Pass false to check out the existing `baseBranch` itself. An occupied branch
  returns a 409 naming its holder; create a new branch or archive that holder.
- With `templateId`, `createNewBranch` follows the template’s worktree setting.
- With `templateId`, the template's other worktree settings fill in whatever you
  don't pass.

### Choosing a type

`type` defaults to your own, and that is usually the type closest to its limit:
subscription quotas are shared by every agent on the same provider login, so a
fan-out on one type can stall all of it at once. Call `get_usage` before
launching — its `summary` says whether any type is low or exhausted and names
the one to prefer (`suggestedType`); pass that as `type`. When every type is
fine, or nothing reports usage, the default is as good as any. `get_usage` also
lists each type's supported model ids. Pass one as `model`, or omit `model` for
the template's model or the CLI default. When a model-scoped window has spent
one model (its entry shows `status: exhausted`), pass a model whose status is
`ok`; do not omit `model` or use `default`. If every reported
type is low, say so to the user before launching rather than queueing work that
cannot run. To wait for a type to run low or recover, subscribe with
`usage_watch` rather than polling `get_usage`; remove it with `usage_unwatch`.

`redeem_codex_reset` irreversibly consumes a limited, account-shared Codex reset
credit. Before invoking it, call `get_usage`, present current usage and available
resets to the user, and obtain explicit authorization for this redemption. If the
user already clearly authorized this action (for example, "use a reset now"),
proceed without asking again. Generic permission to keep working does not
authorize redemption. This is agent guidance, not a server-enforced approval
gate. Reuse the same UUID idempotency key for retries and never automatically
retry an uncertain redemption with a new key.

By default the new agent is your child: it renders inside your card in the
sidebar, and archiving it is yours to do. `child: false` launches an independent
agent instead — same inherited directory, type, and access level, still yours to
message and archive, but outside your lineage and owning a top-level card.

Nesting stops at one level for ordinary/task agents: a child must use
`child: false` to launch those as independent agents. Review personas and
`launch_owner_reviews` are supported from children: they review the caller's
checkout, appear beside the caller under its parent, and deliver findings and
notifications to the caller. Root review launches still report to the root.

## Coordinating

```
list_agents           — who exists, their IDs, names, statuses, latest activity,
                        plus parentAgentId and relation (child, descendant, …),
                        and launchedByAgentId when that is not the parent
post to: <agentId>, text   — a message delivered to that agent as a prompt
```

The list is not flat. Each entry names the agent it is a child of, so a
`descendant` is a grandchild or deeper — something your own child spawned, not
something you did. An agent you launched with `child: false` is not in your
tree, so it reports as `unrelated`; find it by `launchedByAgentId`, which is
present only when the launcher is not already the parent. Incoming messages
carry the same lineage: the delegation chain runs from the sender up through
whoever launched it to you.

Lineage is keyed by agent ID. Agents rename themselves as their work shifts, so
a name is a label for reading, not a handle for remembering — build the tree
from `parentAgentId`, and hold on to the ID of anyone you plan to contact later.

`post` with `to: <agentId>` delivers the block to that agent as a prompt, and
it can reply the same way — its reply arrives as a DISPATCH POST naming the
sender, and `replyTo` keeps an exchange in one thread. The user sees the traffic
in the stream. `to` takes an agent ID (`agt_…`); names drift as agents rename
themselves, so hold on to the ID. A successful `post` records the block; it
does not prove the recipient picked it up or answered. A stopped agent cannot
consume a prompt until its session is available. Inspect `list_agents` when
diagnosing a delivery problem, rather than repeatedly polling for a result.

Finish independent work after delegating, then end the turn if the next step
depends on the result. The child reports back with `post` and `to`, which arrives
as a new prompt; do not keep a turn alive by sleeping or polling. Reply to
another agent only when it asks for one. Sending a message does not cancel a
running tool, and progress from a child is not proof that its task is complete.

Messaging is for coordination, not for streaming progress. A parent that wants a
start and an end does not want twelve interim pings; fold the detail into the
final report.

Artifacts do not travel by message. A child's shared files is readable from the
parent with `ownerAgentId` on `list_files`, and the parent's from the child the
same way — so a child posts a screenshot as a file attachment and says so,
rather than pasting the path. A child's posts land in the parent's stream
already, and the parent's links and PRs are in that same stream, so neither side
needs to relay a URL. Re-posting a child's file from the parent only duplicates
it.

Use typed resources for handoffs: a `pr` attachment for a pull request, and
`open_preview({ port, title })` for a dev server you run, which posts the
preview card wherever your posts land. Preview only what the user should open,
such as a stack's web UI; keep API/DB addresses internal and attach cleanup
commands separately. Generic `link` cards, for external URLs, stay in the stream
and do not enter the Inbox (legacy PR-shaped URLs remain compatible). Parents
need not re-post a child's resource. A preview belongs to the agent that opened
it: only that agent can attach or close it, and archiving the agent closes it.

For results that need to outlive either session — a finding, a decision, an
accumulating list — write to the brain instead of messaging it. See the `brain`
skill.

## Cleaning up

```
archive_agent  agentId
```

Archive a child once you have consumed its output. This is scoped to agents you
launched directly, `child: false` ones included — archiving someone else's agent
is rejected. It stops the session and soft-deletes it, and it cannot be undone,
so read the child's output first.

Pass your own agent ID to retire yourself instead of idling until someone
archives you from outside. Make it the last call of the turn: your session stops
moments after it returns, so send any final message or report first.

## Patterns that work

- **Fan out, then reconcile.** Launch one agent per independent part, each in its
  own worktree, then merge and run the full check suite yourself. Expect
  conflicts where their files overlap and plan who resolves them.
- **Build, then review.** Finish the change, then launch a reviewer persona
  against the diff rather than reviewing your own work.
- **Delegate the search, keep the conclusion.** A child that reads twenty files
  and reports three sentences saves your context; one that reports the twenty
  files does not.
