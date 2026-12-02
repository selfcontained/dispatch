import { Code, H3, P, Section } from "./primitives";

export function AutomationsContent() {
  return (
    <>
      <P>
        The Automations system has two layers: <strong>templates</strong> are
        reusable agent launch configurations, and <strong>jobs</strong> add
        scheduling, timeouts, monitoring, and structured reporting on top of a
        template. Both live under the <strong>Automations</strong> page,
        accessible from the sidebar.
      </P>

      <Section>
        <H3>Templates</H3>
        <P>
          A template captures a prompt, agent type, directory, worktree
          settings, and an optional set of runtime arguments. Launching a
          template creates a normal agent session with no supervision — ideal
          for quick-launch workflows like code review, feature scaffolding, or
          ad-hoc tasks.
        </P>
      </Section>

      <Section>
        <H3>Creating a template</H3>
        <P>
          Open the <strong>Automations</strong> page and select the{" "}
          <strong>Templates</strong> tab. Click <strong>Create</strong> and fill
          in:
        </P>
        <ul className="grid gap-1.5 pl-4 text-body-md text-muted-foreground list-disc">
          <li>
            <strong>Name</strong> — display name, unique within its directory.
          </li>
          <li>
            <strong>Description</strong> — optional short summary shown in the
            launch dialog and template list.
          </li>
          <li>
            <strong>Working directory</strong> — the repo the template runs
            against.
          </li>
          <li>
            <strong>Prompt</strong> — instructions sent as the agent's first
            message. Supports <Code>{"{{D:Arg Name}}"}</Code> placeholders for
            optional runtime arguments, plus filter-style modifiers like{" "}
            <Code>{"{{D:Arg Name|required|multiline}}"}</Code> (see below).
          </li>
          <li>
            <strong>Agent type</strong> — <Code>claude</Code> or{" "}
            <Code>codex</Code>.
          </li>
          <li>
            <strong>Model</strong> — shown for CLI types with a curated model
            catalog (<Code>claude</Code>, <Code>codex</Code>,{" "}
            <Code>opencode</Code>). Launches pin the agent to that model; leave{" "}
            <strong>Default</strong> to use the CLI's own setting.
          </li>
          <li>
            <strong>Use worktree</strong> — give each launch its own git
            worktree. Optionally set a base branch and custom branch name.
          </li>
          <li>
            <strong>Full access</strong> — launch the CLI in its most permissive
            mode.
          </li>
          <li>
            <strong>Show in command palette</strong> — when on, the template
            appears in the <Code>Mod+K</Code> palette for quick access.
          </li>
          <li>
            <strong>Allow file attachments on launch</strong> — when on (the
            default), the launch dialog shows a Context section where you can
            attach files (images, PDFs, text) or paste links. These are pinned
            to the agent and available from the start of the session.
          </li>
          <li>
            <strong>Self improve after each run</strong> — appends run-only
            guidance asking the launched agent to reflect before finishing and,
            only when it finds a clear, durable improvement, update the saved
            prompt itself via <Code>update_template</Code>. The guidance is
            never persisted into the prompt, so it can't compound across runs.
          </li>
        </ul>
      </Section>

      <Section>
        <H3>Runtime arguments</H3>
        <P>
          Templates support <Code>{"{{D:Arg Name}}"}</Code> placeholders in
          their prompt. Arguments are optional by default. Add{" "}
          <Code>|required</Code> to enforce input at launch, and{" "}
          <Code>|multiline</Code> for a textarea-style field. Argument values
          are also pinned to the spawned agent's sidebar for reference.
        </P>
        <P>
          If you leave an optional argument blank, Dispatch removes that
          placeholder and leaves the surrounding text as-is. Write prompts so
          they still read naturally when optional values are omitted.
        </P>
        <P>
          For example, a prompt like{" "}
          <Code>
            {
              "Review the PR at {{D:PR URL|required}} focusing on {{D:Review Focus|multiline}}"
            }
          </Code>{" "}
          creates one required single-line field ("PR URL") and one optional
          multiline field ("Review Focus").
        </P>
        <P>
          Use <Code>{"{{D:Branch|default=main}}"}</Code> to prefill an editable
          value, or{" "}
          <Code>
            {"{{D:Environment|options=dev,staging,production|default=staging}}"}
          </Code>{" "}
          for a dropdown. Options take precedence over multiline. Without a
          default, dropdowns start blank; optional selections can be cleared.
          Required values must be nonblank. Nonempty values and defaults must
          match an offered choice.
        </P>
        <P>
          Modifiers work in any order and their names ignore case. Values keep
          case and internal spaces; surrounding whitespace is trimmed. Escape
          delimiters with <Code>{String.raw`\|`}</Code>,{" "}
          <Code>{String.raw`\,`}</Code>,<Code>{String.raw`\}`}</Code>, and{" "}
          <Code>{String.raw`\\`}</Code>. Ordinary backslashes are preserved.
        </P>
        <P>
          Inline defaults apply to omitted arguments on web, API, MCP, and
          scheduled launches. Explicit values, including optional empty values,
          override defaults. Scheduled defaultArgs take precedence over inline
          defaults. MCP free text fills only one remaining variable without an
          explicit argument or default; otherwise it appends to the prompt.
        </P>
        <P>
          If the same argument appears more than once, modifiers are merged.
          That means the argument is treated as required or multiline if any
          occurrence uses that modifier. The first explicit default and options
          are retained; repeated explicit declarations must agree. Quick phrases
          support the same syntax.
        </P>
      </Section>

      <Section>
        <H3>Launching templates</H3>
        <P>
          There are three ways to launch a template, and all three open the same
          launch dialog — there is no launch-on-click path, even for a template
          with no arguments:
        </P>
        <ul className="grid gap-1.5 pl-4 text-body-md text-muted-foreground list-disc">
          <li>
            <strong>Template detail pane</strong> — select a template in the
            sidebar. It lists the arguments the prompt expects, and{" "}
            <strong>Launch</strong> opens the dialog to fill them in.
          </li>
          <li>
            <strong>Inline play button</strong> — each template in the list has
            a play icon that opens a launch dialog where you can override the
            agent type and model and fill in any arguments before launching.
          </li>
          <li>
            <strong>Command palette</strong> (<Code>Mod+K</Code>) — callable
            templates appear under a "Templates" group. Selecting one opens a
            launch dialog where you can override the agent type and model and
            fill in arguments.
          </li>
        </ul>
        <P>
          Every launch dialog includes an <strong>Agent type</strong> selector
          that defaults to the template's configured type, and — for types with
          a curated model catalog — a <strong>Model</strong> selector that
          defaults to the template's saved model. This lets you run the same
          template with a different CLI or model without editing the template
          itself.
        </P>
        <P>
          When a template has <strong>Allow file attachments</strong> enabled,
          the launch dialog includes a <strong>Context</strong> section for
          attaching files or links. You can drag-and-drop files, use the{" "}
          <em>Add</em> menu to pick files or enter URLs, paste from the
          clipboard, or use the <em>Read clipboard</em> button to detect images
          and links. Attached items are pinned to the launched agent so they are
          available from the first turn.
        </P>
        <P>
          After launch, the new agent appears in the sidebar immediately and the
          view navigates to it.
        </P>
      </Section>

      <Section>
        <H3>Jobs</H3>
        <P>
          A job references a backing template and adds automation on top: cron
          scheduling, run timeouts, singleton enforcement, structured reporting
          via MCP tools, auto-archive, and webhook triggers. Jobs are the right
          choice for recurring or monitored work — nightly triage, release
          babysitting, janitorial cleanup — where you want a machine-readable
          outcome.
        </P>
        <P>
          Creating a job also creates a hidden backing template that holds the
          agent config (prompt, agent type, model, worktree, full access). It
          stays out of the Templates list and the palette, and the job's own
          forms are how you edit it. Job runs notify through the ordinary
          per-agent channels, with one exception — a job agent's{" "}
          <Code>done</Code>, <Code>waiting_user</Code>, or <Code>blocked</Code>{" "}
          event raises a browser notification like any other agent's, but is
          excluded from Slack.
        </P>
      </Section>

      <Section>
        <H3>Creating a job</H3>
        <P>
          Switch to the <strong>Jobs</strong> tab and click{" "}
          <strong>Create</strong>. The basic fields are:
        </P>
        <ul className="grid gap-1.5 pl-4 text-body-md text-muted-foreground list-disc">
          <li>
            <strong>Name</strong> — identifier used for the spawned agent and in
            run history.
          </li>
          <li>
            <strong>Working directory</strong> — repo the job runs against.
          </li>
          <li>
            <strong>Cron schedule</strong> — a 5-field cron expression (e.g.{" "}
            <Code>{"*/30 * * * *"}</Code>). Leave blank for an on-demand job
            that only runs when you click <strong>Run now</strong>. When a
            schedule is set, an <strong>Enabled</strong> switch appears so you
            can save the schedule without firing it yet.
          </li>
          <li>
            <strong>Agent type</strong> — <Code>claude</Code> or{" "}
            <Code>codex</Code>.
          </li>
          <li>
            <strong>Model</strong> — shown for agent types with a curated model
            catalog (<Code>claude</Code>, <Code>codex</Code>,{" "}
            <Code>opencode</Code>). Runs pin the spawned agent to that model;
            leave <strong>Default</strong> to use the CLI's own setting.
          </li>
          <li>
            <strong>Prompt</strong> — the instructions sent as the agent's first
            message. Dispatch prepends a short preamble that identifies the job
            and run and reminds the agent to drive the run to a terminal state.
            Required before a run can start. Unlike templates, jobs never
            collect arguments at run time — <Code>{"{{D:Arg Name}}"}</Code>{" "}
            placeholders resolve inline defaults, with saved API defaultArgs
            taking precedence.
          </li>
          <li>
            <strong>Self improve after each run</strong> — appends run-only
            guidance asking the job agent to reflect before finishing and, only
            when it finds a clear, durable improvement, update the job's saved
            prompt itself via <Code>update_job</Code>. For an existing job the
            toggle lives on its <strong>Prompt</strong> tab.
          </li>
          <li>
            <strong>Show in command palette</strong> — marks the job as
            callable, shown as a badge in the jobs list. Quick launch from the{" "}
            <Code>Mod+K</Code> palette is currently only available for
            templates.
          </li>
          <li>
            <strong>Single instance</strong> — when on (the default), only one
            run can be active at a time. Turn off to allow overlapping runs of
            the same job.
          </li>
          <li>
            <strong>Run as a loop</strong> — keeps starting new runs until the
            work is done. The task prompt defines how every run works and where
            it keeps shared context; <strong>Loop setup</strong> controls the
            run limit and completion conditions. New loops default to 10 runs;
            choose another limit or leave it blank for no limit.
          </li>
        </ul>
        <P>
          Open <strong>Advanced settings</strong> for the rest:
        </P>
        <ul className="grid gap-1.5 pl-4 text-body-md text-muted-foreground list-disc">
          <li>
            <strong>Run timeout, minutes</strong> — wall-clock ceiling measured
            from the moment the run starts, after which the scheduler
            force-stops it as <Code>timed_out</Code>. Defaults to 30 minutes. It
            keeps counting while the run is parked on a question, so raise it
            for jobs that expect to wait on a human.
          </li>
          <li>
            <strong>Wait for input, minutes</strong> — how long a run can sit in{" "}
            <Code>needs_input</Code> before being marked <Code>timed_out</Code>.
            Defaults to 24 hours, but the run timeout above applies at the same
            time and usually expires first.
          </li>
          <li>
            <strong>Use worktree</strong> — create a fresh git worktree for each
            run. Pick a <strong>base branch</strong> the worktree branches from
            and optionally a custom branch name.
          </li>
          <li>
            <strong>Full access</strong> — launches the CLI in its most
            permissive mode so the agent can run commands without prompts.
          </li>
          <li>
            <strong>Keep agent after run completes</strong> — by default the
            agent is auto-archived once a run reaches a terminal state. Check
            this to leave the agent (and its worktree) around for inspection.
            The job's detail pane then offers an <strong>Open session</strong>{" "}
            button to pick up where the run left off.
          </li>
          <li>
            <strong>Loop jobs close each completed run</strong> before starting
            the next. A loop can also have a cron schedule; scheduled starts
            wait while the loop is already running.
          </li>
        </ul>
        <P>
          After creating a job, use its <strong>Prompt</strong> tab to edit the
          task prompt and Loop setup together. Use <strong>Configure</strong>{" "}
          for runtime settings and options like <strong>Webhook trigger</strong>{" "}
          — enable it, hit <strong>Save</strong>, and Dispatch generates a
          secret URL that fires a run via HTTP POST. No auth header is needed;
          the secret in the URL is the credential.
        </P>
        <P>
          The <strong>Enabled</strong> switch at the top of{" "}
          <strong>Configure</strong> is the exception to the Save button: it
          writes immediately, and it stays greyed out until the job has a
          schedule or loop setting saved. Enabling arms future triggers; it
          never starts a run immediately. The same tab ends with{" "}
          <strong>Remove job</strong>, which deletes the job, its schedule, and
          its run history.
        </P>
      </Section>

      <Section>
        <H3 id="on-demand-runs">On-demand runs</H3>
        <P>
          Every job has a <strong>Run now</strong> button on its detail pane.
          This spawns a run immediately with{" "}
          <Code>triggerSource: "manual"</Code> — useful for both on-demand-only
          jobs and for kicking a scheduled job off-cycle. Jobs with{" "}
          <strong>Webhook trigger</strong> enabled can also be fired by POSTing
          to their webhook URL (<Code>triggerSource: "webhook"</Code>). When{" "}
          <strong>Single instance</strong> is on (the default), only one run can
          be active per job at a time; with it off, overlapping runs are
          allowed.
        </P>
        <P>
          For loop jobs, <strong>Run now</strong> starts a new loop. It is
          unavailable while that loop is running or preparing its next run.
          Reaching the run limit ends the loop without disabling the job, so a
          later cron trigger or Run now can start another one.
        </P>
      </Section>

      <Section>
        <H3>Run lifecycle</H3>
        <P>
          A job agent is expected to drive its run to a terminal state by
          calling one of the lifecycle tools before it stops:
        </P>
        <ul className="grid gap-1.5 pl-4 text-body-md text-muted-foreground list-disc">
          <li>
            <Code>job_log</Code> — append structured progress during the run
            (task name + message, optional severity).
          </li>
          <li>
            <Code>job_complete</Code> — mark the run successful with a report (
            <Code>status</Code>, <Code>summary</Code>, <Code>tasks</Code>).
          </li>
          <li>
            <Code>job_failed</Code> — mark the run failed with the same report
            shape.
          </li>
          <li>
            <Code>job_needs_input</Code> — pause the run and show the question
            on its History entry. Answer the agent in its Chat; the run stays in{" "}
            <Code>needs_input</Code> until the agent reports again or a timeout
            fires. There is no answer box in the Jobs UI.
          </li>
        </ul>
        <P>
          Run statuses are <Code>started</Code>, <Code>running</Code>,{" "}
          <Code>needs_input</Code>, <Code>completed</Code>, <Code>failed</Code>,{" "}
          <Code>timed_out</Code>, and <Code>crashed</Code>. A run that exceeds
          its run timeout without reaching a terminal tool is force-stopped as{" "}
          <Code>timed_out</Code>; one whose agent session ends first — stopped,
          errored, or its process gone — is recorded as <Code>crashed</Code>.
        </P>
      </Section>

      <Section>
        <H3>Tools available to job agents</H3>
        <P>
          On top of the lifecycle tools, job agents see a tailored slice of
          Dispatch's built-in MCP toolkit. These are stable across runs, so a
          recurring job's prompt can lean on them.
        </P>
        <ul className="grid gap-1.5 pl-4 text-body-md text-muted-foreground list-disc">
          <li>
            <strong>The stream</strong> — <Code>post</Code>,{" "}
            <Code>post_visualization</Code>, <Code>update</Code>, and{" "}
            <Code>react</Code> behave the same as for standard agents: a link
            for the PR a run opened, a file for a report, the separate{" "}
            <Code>notify</Code> tool to page you. <Code>list_files</Code>,{" "}
            <Code>delete_file</Code>, and <Code>rename_session</Code> are there
            too — renaming the session is handy when the job's prompt is generic
            but each run has a more specific topic.
          </li>
          <li>
            <strong>Discovery &amp; coordination</strong> —{" "}
            <Code>list_agents</Code>, <Code>launch_agent</Code> (with{" "}
            <Code>persona</Code>), <Code>archive_agent</Code>,{" "}
            <Code>list_personas</Code>, <Code>persona_templates</Code>,{" "}
            <Code>persona_upsert</Code>, <Code>persona_validate</Code>,{" "}
            <Code>get_feedback_summary</Code> let a job sweep over recent
            activity, coordinate with other agents, or post a summary.
          </li>
          <li>
            <strong>Brain (shared memory)</strong> —{" "}
            <Code>brain_get_object</Code>, <Code>brain_store_object</Code>,{" "}
            <Code>brain_list_objects</Code>, <Code>brain_delete_object</Code>,{" "}
            <Code>brain_list_push</Code>, <Code>brain_list_remove</Code>,{" "}
            <Code>brain_list_get</Code>, <Code>brain_get_list_item</Code>,{" "}
            <Code>brain_list_set</Code>, <Code>brain_list_delete</Code>,{" "}
            <Code>brain_append_event</Code>, <Code>brain_query_events</Code>,{" "}
            <Code>brain_get_event</Code>, and <Code>brain_delete_events</Code>.
            Same tools as standard agents.
          </li>
          <li>
            <strong>Automation CRUD</strong> — <Code>list_jobs</Code>,{" "}
            <Code>get_job</Code>, <Code>create_job</Code>,{" "}
            <Code>update_job</Code>, <Code>delete_job</Code>,{" "}
            <Code>run_job</Code>, <Code>list_templates</Code>,{" "}
            <Code>get_template</Code>, <Code>create_template</Code>,{" "}
            <Code>update_template</Code>, and <Code>delete_template</Code>. Same
            tools as standard agents.
          </li>
        </ul>
      </Section>

      <Section>
        <H3>Auto-review with personas</H3>
        <P>
          Because job agents can launch personas and act on their findings, a
          recurring job can self-review its own work without a human in the
          loop: open a PR, launch a reviewer with <Code>launch_agent</Code> and{" "}
          <Code>persona</Code>, read the <Code>review</Code> block it posts
          back, and answer each finding in its thread; the reviewer resolves
          each one. A clean pass arrives as a review with no findings and
          requires no follow-up.
        </P>
      </Section>

      <Section>
        <H3>State across runs</H3>
        <P>
          Loop jobs automatically pass a compact handoff to their successor: the
          outcome, next step, relevant files, and unresolved blockers. The job
          prompt remains responsible for defining where detailed shared context
          lives. Two common approaches are:
        </P>
        <ul className="grid gap-1.5 pl-4 text-body-md text-muted-foreground list-disc">
          <li>
            <strong>Repository files</strong> — plans, specifications, notes, or
            other project files chosen by the job author. Tell each run what to
            read and update in the task prompt; Dispatch does not impose a file
            structure.
          </li>
          <li>
            <strong>Brain shared memory</strong> — use the{" "}
            <Code>brain_store_object</Code>, <Code>brain_get_object</Code>, and
            Brain list tools to persist structured state across runs without
            committing files. Brain objects support optimistic concurrency,
            while Brain lists support surgical queue-style updates, making them
            a good fit for state that multiple jobs or agents need to coordinate
            on.
          </li>
        </ul>
      </Section>

      <Section>
        <H3>History and status</H3>
        <P>
          Each job in the sidebar list shows its last run's status alongside its
          schedule and enabled state, plus <em>keeps agent</em> and{" "}
          <em>callable</em> markers where they apply. The Jobs overview (shown
          when no job is selected) covers the last 7 days: total runs, success
          rate, average duration and failure count, a daily-runs chart, an{" "}
          <strong>Upcoming</strong> list of the next scheduled runs, and a{" "}
          <strong>Recent Activity</strong> list that jumps straight to a run.
        </P>
        <P>
          Open the <strong>History</strong> tab on a job to browse past runs
          with their status, start time, duration, trigger source (Manual,
          Scheduled, or Webhook), and expandable report. An expanded run shows
          the report summary, each task with its own status, and the last five{" "}
          <Code>job_log</Code> lines per task — so write logs assuming only the
          tail is visible.
        </P>
      </Section>

      <Section>
        <H3>Automations UI</H3>
        <P>
          The Automations page has a tabbed sidebar with{" "}
          <strong>Templates</strong>, <strong>Jobs</strong>, and{" "}
          <strong>Brains</strong> tabs. The first two use the same flat-list
          layout with a sliding indicator that animates between them. Select an
          item to see its detail view, or use the inline play button on a
          template for quick launch. The <strong>Brains</strong> tab shows a
          collection-first browser for the repo-scoped Brain — select a project
          to browse its collections, objects, lists, and events.
        </P>
        <P>
          Brain data can also be cleaned up from here. Every object, list, and
          event card has its own delete button, and each section header has a{" "}
          <strong>Delete all</strong> action that clears just that entry type in
          the current scope — the selected collection, or every collection in
          the project when the <strong>All</strong> pill is active. Clearing
          only the events is the usual fix when one noisy job floods the log but
          the objects and lists around it are still worth keeping. Broader
          resets live one level up: <strong>Clear collection</strong> removes
          everything in the selected collection, and{" "}
          <strong>Clear project</strong> removes every entry for the project.
          All of them confirm first, and the confirmation quotes the scope's
          real totals — not the rows on screen, which are capped at 100 per
          section and narrowed further by the filter box.
        </P>
      </Section>
    </>
  );
}
