# Dispatch design system

The rules new UI is built against and audited against. One rule per id; ids are stable so audits, tasks and reviews can cite them (`F1`, `C4`, `T2`).

- **Stack:** Tailwind and shadcn/ui. Tokens are values in `apps/web/tailwind.config.ts` and the CSS variables in `apps/web/src/index.css`, used through ordinary Tailwind classes. Shared components live in `apps/web/src/components/ui`. Theme mechanics are in [14-theming.md](14-theming.md).
- **Status of these rules:** they are the target. They came from the November 2026 audit, and existing code is still being migrated by the board tasks labelled `design-system`. New and changed UI follows them now; older UI is not a precedent.
- **Changing a rule:** edit this file in the same PR as the token or component change that needs it, and add a line to the change log at the bottom. The `design-system-auditor` persona proposes changes; a person approves them.
- **Precedence:** a rule here wins over a pattern found in existing code. `CLAUDE.md` and the user's instructions win over this file.

## Foundations and tokens

### F1 — Type ramp

Registered in `tailwind.config.ts` `fontSize` with paired line-height: `label-xs` 10/14, `label-sm` 11/16, `body-sm` 12/16, `body-md` 14/20, `body-lg` 16/24, `heading-sm` 14/20 semibold, `heading-md` 16/24 semibold, `heading-lg` 20/28 semibold, `display` 24/32 semibold. `body-lg` is for touch inputs (16px stops iOS zooming) and glyph-only controls. `code` (0.875em) is for inline code, which scales with its paragraph. No other sizes. Weights: 400, 500, 600 only.

### F2 — Eyebrow (uppercase section) labels

One `section-label` class: `label-xs`, medium, `tracking-wider`, `text-muted-foreground`, uppercase. A future `<SectionLabel>` component wraps that class. No other uppercase text except Badge.

### F3 — Headings

Page title = `heading-lg`. Dialog / drawer / card title = `heading-md`. Section title = `heading-sm`. Group label = `SectionLabel`. Heading level follows document outline, never chosen for its size.

### F4 — Radius

`xs` (4px) — boxes of 20px or less, such as checkboxes and seat chips, which `sm` would turn into circles. `sm` — badges, menu items, inline chips. `md` — buttons, inputs, popovers, list rows. `lg` — cards, board columns, panels. `xl` — dialogs and sheets only. `full` — pills, avatars, dots. `mark` (2px) — chart marks only. `screen` (28px) — controls that follow a phone’s bottom corners. Bare `rounded` is banned (→ `sm`).

### F5 — Raw palette colors

No raw palette classes and no colour literals in classes. amber/yellow/orange → `warning`; green/emerald → `success`; red/rose → `danger`; blue/sky → `info`; violet/purple → `status-merged`; categorical colors (brain event types) → `chart-1…6`; agent identity → `seat-1…10`. Hex appears only where a colour is data (user-picked colours, avatars, terminal palettes) or canvas paint. The `dispatch/design-tokens` ESLint rule (`apps/web/eslint-design-tokens.js`) enforces F1, F4, F5, F7, F8 and the z steps of F10; an exception names one file and one class in `eslint.config.js`.

### F6 — Intent colors vs status colors

`--success`, `--warning`, `--danger`, `--info` alias the status vars, so there is one value per theme. `danger` replaces `destructive`. It is one colour within each theme, tuned within red (hue 343–1) and clearly apart from that theme’s primary. `text-danger` and `text-status-blocked` use its readable step (`--danger-ink`) and `danger-foreground` is the text on its fill; both are at least 4.5:1 in every theme (`theme-contrast.test.ts`). Each intent has an `-ink` step for small text that needs more contrast on light surfaces. `status-*` is reserved for rendering an agent, task or run state; everything else uses intents.

### F7 — Elevation / glass

Elevation is CSS variables per theme mode, exposed as `surface-inset`, `surface-panel`, `surface-raised` and `surface-overlay` classes. Their parts are tokens too: `shadow-elev-*`, `edge` / `edge-subtle` / `edge-strong`, `fill-inset` / `fill-raised` / `fill-hover` / `fill-track`. Scrims use `scrim`. What sits on an image or video backdrop uses `media` / `media-foreground`; toolbars over it use `surface-overlay` with `overlay-foreground`. `white`, `black` and `shadow-[…]` classes are banned.

### F8 — Alpha ladders on semantic colors

Fills: `surface-subtle` (= muted/30), `surface-hover` (= muted/60), `surface-selected` (= primary/10). Borders: `border` and `border-subtle` (= /60). Text: `foreground`, `muted-foreground`, `text-faint` (= muted-foreground/70). Any other alpha is a named step: `wash` 5, `tint` 10, `tint-strong` 18, `line` 30, `line-strong` 50, `veil` 60, `soft` 80, `dense` 92 (`bg-danger/tint`). Tinted intent surface is one recipe: `tint` fill, `line` border, solid text.

### F9 — Spacing

Allowed steps: 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12 (2/4/6/8/12/16/24/32/48px). `2.5`→2 or 3, `5`→4 or 6, `7`→6 or 8; `pl-5` stays only where text lines up under a 12px glyph and its `gap-2`. Safe-area padding uses `pt-safe`, `pr-safe`, `pb-safe`, `pl-safe`, each with an optional minimum step (`pb-safe-2`).

### F10 — Focus, disabled, z-index

One `focus-ring` (`focus-visible` only, 2px `ring`, no offset) and `focus-ring-inset` for rows whose container would clip it. Disabled is `disabled-state` (`opacity-50` + no pointer events); add `disabled:pointer-events-auto` only where a disabled control explains itself on hover. Named z steps: `sticky` 10, `raised` 20, `dock` 30, `drawer` 50, `drawer-panel` 60, `modal` 70, `popover` 80, `toast` 85, `progress` 100, `viewer` 120 to `viewer-menu` 150 for the image viewer, which opens over dialogs, and `tooltip` 160 over all of them.

### F11 — Syntax highlighting and fonts

One `--syntax-*` token set consumed by both highlighters. Split `--font-ui` and `--font-mono` (both may stay JetBrains Mono).

## Components

### C1 — Button

Sizes `xs` 28 / `sm` 32 / `md` 36 and `icon-xs` 24 / `icon-sm` 28 / `icon-md` 32. Touch sizing lives in the primitive via the existing `pointer-coarse:` variant (min 44px) — never `h-11` at the call site. Also `inline` for a control inside a line of text, and `wrap` for a label that may take two lines. `icon-xs` keeps its size on touch and extends its hit area to 44px, so it needs about 10px clear of other controls; use `icon-sm` where it has less. `inline` extends only 4px up and down, so it never takes the tap meant for the line or control beside it; a control standing on its own uses `xs`. Variants: `primary`, `secondary` (the default), `ghost`, `danger`, `link`, `field` (opens a picker among inputs), plus `ghost` + `tone`. No `success`. Height and padding classes on `Button`, `IconButton` and `SplitButton` are lint errors (`dispatch/controls`). The `stream-*` sizes hold the stream's geometry until task 5/6 removes them.

### C2 — Raw `<button>`

Clickable rows use a `RowButton` primitive (full-width, `md` radius, `surface-hover`, `focus-ring-inset`); compact data that can be clicked is a `ChipButton`; a primary action with a menu of its variations is a `SplitButton`; everything else is `Button`. Raw `<button>` only inside `components/ui` (`dispatch/controls`).

### C3 — Badges, pills, status dots

One `Badge`: `tone` (neutral / success / warning / danger / info / merged) × `appearance` (tint / outline) × `size` (sm / md), optional leading icon or dot. Sentence case by default. One `StatusDot` (8px; 6px in dense rows). One `Chip` for data such as labels and links, and one `CountBubble` for numbers. A status renders the same way wherever it appears; tables may use dot + text, never colored text alone.

### C4 — Dialogs

`DialogContent size="sm|md|lg|xl"` (400 / 560 / 720 / 960), `p-5`, radius `xl`, built-in close button top-right (`icon-sm` ghost, `aria-label="Close"`), and `phone="fill"` for a long form. A short pick is a `Sheet` (I3). Every dialog is `DialogHeader`, `DialogBody` (the only part that scrolls), then `DialogFooter`: right-aligned, Cancel (ghost, `DialogCancel`) then primary, `gap-2`; a top divider appears only when the body scrolls. Tertiary/destructive action sits left (`start`). Close, Esc and a click outside all close, and all three wait while `busy`. `bare` is only for full-screen viewers and editors; the command palette is a picker, not a dialog.

### C5 — Form fields and setting rows

`Field` (label `body-sm` medium, control, hint `body-sm` muted, error `body-sm` danger); it supplies the control’s id, description and invalid state. `SettingRow` (label + description left, control right) with four layouts: `toggle` (the whole row toggles), `field` (under its label on a phone), `action` (buttons) and `group` (a picker that needs the full width). Pass `status` from `useAutoSave` and the row reports the save (A9). `OptionCard` (checkbox, then label + description) for choices in a form or a multi-select list. All controls 36px in forms, 32px in toolbars, 44px on touch.

### C6 — Selects and pickers

Fixed options → `Select` (type jumps to a match). Searchable, async or multi-select → one `Combobox` (Command in Popover): arrows or Enter open it, typing on the trigger opens it searching, Esc closes only the picker, and every one matches with `searchRank`. A free-text field with suggestions (the folder path) keeps its input and shares the row style. Composer pickers share one `PickerList`. Highlighted item is always `surface-hover`; selected shows a check.

### C7 — Tabs and view switches

Two patterns only. `SegmentedControl` — switches the view of the same data, ≤4 options, 32px (44px on touch), with radio semantics; `layout="grid"` is for an option picker whose items carry more than a label. `Tabs` (underline) — switches content sections within a pane, with tablist semantics: arrows move focus, Enter or Space opens. Both URL-backed where they navigate.

### C8 — Cards and panels

One `Card` with two variants. `raised` (the default) = a thing with a title and content, radius `lg`, `p-4`. `panel` = a flat grouped region, `border-subtle` + `surface-subtle`, radius `lg`; `Panel` is that variant at `p-3`, or `p-0` for a list of rows. `tone` (accent / working / info / success / warning / danger) tints either for a state. A clickable element that needs the flat frame takes `panelFrame`. A panel can sit in a raised card. No box inside a box of the same level.

### C9 — Tooltips

`IconButton` requires `label`, which sets `aria-label` and renders `Tooltip`; `tooltip` says more when needed. Anything else that explains itself uses `Hint`, which goes inside another trigger's `asChild`, never around it. `title=` is allowed only on truncated text.

### C10 — Icons

`icon-sm` 12 (badges, meta), `icon-md` 14 (buttons, rows — default), `icon-lg` 16 (headers), `icon-xl` 20 (sidebar navigation). `size-*` syntax only. A control sets its icon's size: xs, sm, md and icon-sm use `icon-md`, icon-md uses `icon-lg`, icon-xs and inline use `icon-sm`, and icon-nav uses `icon-xl` on desktop (24px on mobile).

### C11 — Loading and empty states

First load of a list or pane → `LoadingSkeleton` shaped like the content. In-flight action → `<Button pending>`, one `Spinner` inside the button, which keeps its width and name. No bare "Loading…" as a pane's only content. `EmptyState`: optional icon, `heading-sm` title, one muted sentence, at most one action, vertically centered. Empty list inside a populated screen: one muted `body-sm` line. `ActivityBars` means an agent is working, not that data is loading.

### C12 — Time and number formatting

One `lib/time.ts`: `relative()` ("9m ago" / "in 50m"), `relativeCompact()` ("9m" — cards only), `absolute()` ("Nov 21, 9:22 PM"), `duration()`. Every relative time carries the absolute time in a tooltip.

### C13 — Stream block shells

One `BlockShell` with three levels. _Plain_ — text, checklist, attachments: no frame. _Card_ — metric, chart, file, resource, code: `Panel` surface, radius `lg`. _Ask_ — question, form, review, permission: `Panel` + a 2px left bar whose color is the block's state (info = waiting on you, neutral = closed, danger = changes requested, success = approved). No top bars. Selection is a background wash only.

### C14 — In-stream controls

Stream blocks use the same `Button`, `Field`, `Checkbox` and `Select` as dialogs, at the dense size (28px). Question options are `Button variant="secondary" size="xs"`; the block's primary action is `primary`; cancel is `ghost`. Form layout is label-top below 640px block width, label-left above. Markdown task lists render with the app `Checkbox` (read-only).

### C15 — Stream meta, chips and counters

All of these are `Badge` (C3): neutral outline for meta, `info` solid for unread counts, tone-mapped for review state, sentence case. One `CountBubble` for numeric badges. Delivery failure is an inline `Alert` (danger, compact) with a `ghost` Retry button.

### C16 — Markdown rendering

One `Markdown` component with two densities (`comfortable` for stream and docs, `compact` for drawers and cards) and no per-surface color overrides. Markdown h1 never exceeds `heading-md` inside a stream, drawer or thread. Blockquote = left rule + muted text, no added quotes.

### C17 — Task surfaces

View switches use `SegmentedControl` (C7), never solid primary. Drawer footer: destructive action left as `ghost` danger, safe actions right. One `AgentChip` (avatar, name, status dot) at two sizes. Capacity uses `warning` tint at full, neutral otherwise. Chips truncate with ellipsis at a max width and never wrap. Agent references always resolve to a name.

### C18 — Segmented controls and tab bars (inventory)

As C7 — `Tabs` (underline, sentence case, optional icon) for sections of a page, `SegmentedControl` (subtle, selected = raised surface) for switching a view or a binary choice. Nothing else sits in a tab row; status belongs in the page header.

### C19 — Sidebar agent card actions

`IconButton` ghost, `icon-sm`, neutral; only a destructive action takes a tone, and only on hover. Overflow into a menu after three.

## Layout and density

### L1 — Page shell and headers

`PageHeader` on every route under the app shell: title (`heading-lg`) + context left, one muted line of description, filters and actions right, 56px. The shell supplies its first control (open sidebar) and its last (notifications). On a phone the title may take two lines and the actions take a second row. A workspace whose tabs stand in for the title (an agent) passes them as `center`, and the title is read out. A board with more filters than the row holds puts them on a toolbar under the header. Two content modes, both `PageContent`: `contained` (`max-w-page`, 960px, centered — dashboards, settings, forms; prose inside it stops at `max-w-reading`) and `full` (boards, chat, diffs). Login sits outside the shell and has no header.

### L2 — Sidebar structure

Fixed order: section switch (if any) → scope selector → one primary "New <thing>" action (same size and position) → list or nav. Section title appears in `PageHeader`, not as a sidebar eyebrow.

### L3 — Dashboard sections and charts

`DashboardSection`: title = `heading-sm`, sentence case, range as muted suffix. Figures are `StatCard`s in a `StatGrid`; every chart is drawn in one `ChartFrame`. All series colors from `chart-1…6` via `ui/chart`, except a run’s failed and waiting states, which keep their status colour; one `Legend`, which `ChartLegendContent` renders; one `Meter` for horizontal ratio bars. A color means the same series across a page.

### L4 — Control density

Three densities — inline/dense 28, toolbar 32, form 36 — never mixed in one row. 40px is removed. 44px comes only from `pointer-coarse`.

### L5 — Mobile

Touch targets from primitives (C1). Stat grids are 2 columns below `sm`. Safe-area utilities from F9. Every `contained` page uses a 16px gutter on mobile. No page scrolls sideways at 390px; only a board, a tab strip or code scrolls inside itself.

### L6 — Settings pages

Every Settings page is a `SettingsPage`: `PageHeader` title + one-line description, `contained` width, sections as `SettingsGroup` (the section label) + `SettingRow`s. An on/off setting that applies immediately is a `Switch`; `Checkbox` is for multi-select lists and forms with a Save.

### L7 — Dialog anatomy as built

C4, plus: sentence-case titles in the form "New <thing>" / "Edit <thing>" / "Delete <thing>?"; optional description under the title; no inner card around the whole form; the confirm action is always `primary` (or `danger`).

## Interaction patterns

### I1 — Destructive confirmation

One `ConfirmDialog` built on `AlertDialog`: title names the object, body states the consequence, Cancel has initial focus, the confirm button repeats the verb ("Delete column"). `danger` styling appears only on that button. A failed request stays in the dialog as an inline Alert and the same button retries. It has no close button or outside dismiss: Cancel or Esc answers it, once nothing is in flight. `window.confirm`, `prompt` and `alert` are lint errors. Reversible actions skip the dialog and offer Undo in a toast.

### I2 — Feedback: toast vs banner vs inline

Pick by the kind of action, not by feature. Field error = `Field` error slot. A failed action on what is on screen = `Alert` beside it or in its dialog. A condition of the current view that persists until resolved = `Alert` banner (tone, title, body, up to two actions). Toast = a completed action whose result isn’t on screen, or failed background work; transient, never the only record of a failure that needs fixing. A change that stays visible gets no toast. One danger color (F6).

### I3 — Slide-overs and close behavior

One `Sheet` under every slide-over: notifications, the agent drawer, threads, tasks, navigation on a phone, and short picks (`side="bottom"`: from the bottom on a phone, the right on desktop). One way out, three times over:

- Close is always top-right (`SheetClose`, labelled "Close").
- Esc closes the topmost layer. A sheet that stacks pages steps back one first, and a control that handles Esc itself calls `preventDefault`.
- A press outside closes it. Over a scrim it stops there. A sheet beside a live page lets the press act on what was pressed, and `keepOpen` names the controls that switch what the sheet shows. With a popover open, the first press closes only the popover.

Focus returns to the opener. Content that must outlive a close (a terminal, a draft) stays mounted. A pinned drawer is a column, not a slide-over, so only its button closes it. Feature classes stay out of the primitive. A sheet that closes by editing the URL navigates with `flushSync`, so the pressed control sees it closed.

### I4 — Action vocabulary and placement

Entry point: "New <thing>". Dialog confirm: verb + object ("Create task", "Save changes", "Delete column"). Settings auto-save (A9). A secret, a password or a new record is a form with its own verb ("Validate & save", "Change password", "Create").

### I5 — Loading, error and empty states

One `AsyncBoundary` per data region with four exclusive states. _Loading_ → `Skeleton` in the shape of the content (never text alone, never the empty state). _Error_ → `LoadError`, an `Alert` (danger): "Couldn’t load <thing>." + Retry, raw server message behind a disclosure. _Empty_ → `EmptyState` (C11), shown only after a successful response; "no results" from a filter is a distinct message with a "Clear filters" action. _Ready_; a failed refresh keeps it under the error, except a background poll, which fails quietly once there is content (`quietPoll`); engine updates are the exception, since that poll is the only report on an update in progress. "Not found" needs a 404 or a successful list without the item. App boot gets the logo, a spinner, and after 10s an explicit failure message with Retry.

### I6 — Mutation feedback

Feedback appears where the action was taken when the changed object stays on screen (icon swap, inline "Saved", block state). A toast is used only when the object leaves the screen (archive, delete, move) and always carries Undo when the action is reversible. Failures always produce an inline `Alert` on the object plus a toast if the object is off screen.

### I7 — Light themes

F7 — elevation and fills come from per-mode variables. Add the three light themes to visual review for any change touching `components/ui`.

## Agent surfaces, Settings and other apps

### A1 — Permission request

A permission request is a stream block in the shared shell. Actions are a Button row: primary "Allow once", secondary "Always", ghost "Reject". Show the command as one code line; put the working directory and raw input behind a disclosure.

### A2 — Failed turn (engine signed out)

Use the shared error Alert with one primary action and one secondary action as Buttons.

### A3 — Activity steps and the Tasks dock

Two ramp steps per row (label and meta). One focus ring everywhere. The dock uses the shared card.

### A4 — Changes toolbar, review mode and diff comments

Button, Textarea and one SplitButton primitive. Sentence case for all titles. Count uses the shared counter.

### A5 — Changes settings popover

The shared SegmentedControl.

### A6 — Drawer tabs and drawer empty states

The shared Tabs component with tablist semantics. One EmptyState layout.

### A7 — Terminal pane

Status uses the shared StatusDot plus label. The warning uses the inline warning style from the feedback rules (I2). Truncated text gets a tooltip (C9).

### A8 — Image viewer and markup

Overlay toolbars use an elevation token, not black/white literals. One control height per toolbar.

### A9 — Settings save behaviour (verified)

Auto-save is the one model: text saves on blur (Enter blurs), switches, checkboxes and choices on click. `useAutoSave` gives each row one status and `SettingRow` shows it: "Saved" for 2 seconds once the server confirms, or "Couldn’t save changes." with Retry. A failed toggle shows what is saved again and Retry sends what was intended; a failed or invalid text edit stays in its field and Retry sends what is there now (`useTextSetting`). Device-local settings need no status.

### A10 — Toasts and silent failures

As I2 and I6. A failed destructive confirm shows the error inside the dialog and keeps the action retryable.

### A11 — Browser extension (code only)

The side panel imports the app's token stylesheet (default theme) and font, and uses the same button, field and status styles.

### A12 — Public site

A marketing site may keep its own type scale, but brand colour and logo treatment come from one shared source. Site colours move to variables.

### A13 — Mac app (code only)

No change beyond the single brand green.

## Toasts

### T1 — Two toast designs

One toast card (`ToastCard`): the attention design. Status toasts use the same card with the type shown by the bar, tile icon and label, not a full colour fill. Import `toast` from `components/ui/toast`; importing sonner anywhere else is a lint error.

### T2 — Position and what toasts cover

One position for every toast: top-right on desktop, top and inset on phones, in one host so the two kinds stack together.

### T3 — Font

Toasts use the app UI font and the type ramp.

### T4 — Colour mapping

Toast types use the intent aliases from F6 (success, info, warning, danger), not agent-status colours. Shadow comes from the elevation token.

### T5 — Duration and stacking

Success and info 4 seconds, attention 10, warning and error 12; an update toast stays until answered. At most three visible, always expanded. A new toast takes the place of the oldest success or info (an attention or error toast may also replace an attention toast); warnings, errors and update toasts are never displaced, and what doesn’t fit waits.

### T6 — Coverage

As I2 and I6: a toast for a completed action whose result is not already visible on screen, and for a failed background action. Inline for field errors. Apply by action type, not by feature.

### T7 — Copy

One pattern: "Couldn’t <do the thing>." as the title, a plain-language reason or next step as the second line, and the server message only behind a "Details" disclosure. Success is "<Thing> <past participle>." All end with a full stop.

### T8 — Actions and close

Toast actions use the shared Button: one primary, one ghost. One update toast at a time. Close is the top-right X with a 44px hit area, as on the attention card.

## Audit log

Newest first. One line per audit: date, scope, commit audited, where the report is.

- 2026-11-22 — whole app, extension, site, Mac app — `9d2c00d45` — baseline audit, revision 4 (report shared in the auditing agent's stream).

## Change log

Newest first. One line per rule added, changed or removed, with the reason.

- 2026-11-22 — C4, C5, C8, L1, L3, L5, L6, I3, I4, A9 updated as the page shell, cards, dashboards, Settings and slide-overs landed: named the components, gave the board toolbar, phone second row, run-state chart colours and pinned drawer their exceptions, moved short picks from Dialog to Sheet, and dropped explicit Save from I4 (A9 found auto-save is the one model).
- 2026-11-22 — C4–C6, C11, I1, I2, I5, T1, T5 updated as dialogs, fields, pickers, async states and toasts landed: named the components, the viewer / palette / path-field exceptions, quiet background polls (a 5s poll would flash an alert), OptionCard for multi-select lists, and the toast priority that keeps errors readable.
- 2026-11-22 — C1–C3, C7, C9, C10, F10 updated as the core controls landed: named `inline`, `wrap`, `link`, `field`, Chip, CountBubble, SplitButton and Hint, the touch hit areas for 24px and inline controls (44px boxes broke inline rows, and 44px overlays took taps from the controls under inline links), manual tab activation (panes fetch or attach a terminal on open), and tooltips above the image viewer (its buttons have them now).
- 2026-11-22 — F6: danger is tuned within red per theme instead of hue 0 everywhere (one hue didn’t match the themes), with text and fill pairs held to 4.5:1.
- 2026-11-22 — F1–F10 updated as their tokens landed: added `body-lg` and `code` (iOS zoom, inline code), `xs`, `mark` and `screen` radii (small boxes turned into circles at `sm`), named alpha and z steps for values already in use, seat and media colours; named the classes and lint rule that implement them.
- 2026-11-22 — all rules added from the baseline audit.
