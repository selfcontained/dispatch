import { useAtomValue } from "jotai";
import { chatShowProgressTextAtom } from "@/lib/store";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { ChevronRight } from "lucide-react";
// Ported from @mytraai/promptkit (MytraAI/mytra-os-uis, packages/promptkit):
// Nii Yeboah's PromptKit design. Adapted to Dispatch's tokens and shadcn.
import { memo, type ReactNode } from "react";

import { Markdown } from "@/components/ui/markdown";

import type { Turn } from "./contracts";

/**
 * Markdown sets foreground on headings, bold, list items, code and table
 * headers; mute them all. Links keep their accent, dimmed, so they still
 * read as links; highlighted code blocks keep their colors, dimmed.
 */
const MUTED_MARKDOWN =
  "text-muted-foreground prose-headings:text-muted-foreground prose-strong:text-muted-foreground prose-li:text-muted-foreground prose-code:text-muted-foreground prose-th:text-muted-foreground prose-a:text-primary/soft prose-pre:opacity-70";

/** Where a failed turn's retry stands; see `ChatTurnEntry.retry`. */
export type ResultRetry = {
  state: "open" | "retried";
  /** Absent, a view that cannot run a retry offers none. */
  onRetry?: () => void;
  pending?: boolean;
};

/**
 * A turn that failed because the engine's sign-in lapsed: it offers the
 * runner sign-in link and a way to send the turn again.
 */
export type ResultSignIn = {
  /** The engine as people call it: "Claude Code", "Codex". */
  label: string;
  /** Navigation to runner authentication and the resend action. */
  body: ReactNode;
};

function sameText(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

function ResultTurnImpl({
  turn,
  retry,
  signIn,
  renderText,
  inlineProgress,
}: {
  turn: Turn;
  /** An already open reader should keep its place when the answer lands. */
  inlineProgress?: boolean;
  retry?: ResultRetry;
  /** Only while the turn's retry is open: the offer ends with the retry. */
  signIn?: ResultSignIn;
  renderText?: (text: string) => ReactNode;
}): JSX.Element {
  const error = turn.error;
  const interrupted = turn.trace?.finalResult === "interrupted";
  // The engine often reports a failure as the turn's text too; saying it
  // twice, once as the answer and once as the error, is noise.
  const echoesError = !!error && sameText(turn.content, error.message);
  if (error && retry?.state === "retried") {
    // Retried: the failure is history, so it folds to one quiet line and
    // the retry's own turn, below, carries the conversation on.
    return (
      <div className="space-y-2" data-testid="harness-result">
        {turn.content && !echoesError ? (
          <ResultBody
            turn={turn}
            renderText={renderText}
            inlineProgress={inlineProgress}
          />
        ) : null}
        <p
          className="flex min-w-0 items-center gap-2 text-label-sm text-muted-foreground"
          title={error.message}
          data-testid="harness-retried"
        >
          <span aria-hidden="true" className="select-none font-semibold">
            ■
          </span>
          <span className="min-w-0 truncate">
            {error.message.split("\n")[0]}
          </span>
          <span className="shrink-0">· retried</span>
        </p>
      </div>
    );
  }
  const showContent = !!turn.content;
  const canRetry = retry?.state === "open" && !!retry.onRetry;
  return (
    <div
      // The message arrives like a new message would: after the activity
      // line has come to rest, sliding up as it fades in. A CSS keyframe,
      // not a framer animation, so it runs on phones too, where the pane
      // keeps framer's layout work off.
      className={
        inlineProgress
          ? "space-y-2"
          : "space-y-2 animate-message-in motion-reduce:animate-none"
      }
      data-testid="harness-result"
    >
      {showContent ? (
        <ResultBody
          turn={turn}
          renderText={renderText}
          inlineProgress={inlineProgress}
        />
      ) : null}
      {error && signIn ? (
        <Alert
          className="min-w-0"
          data-testid="harness-sign-in"
          title={`${signIn.label} needs sign-in.`}
        >
          {signIn.body}
        </Alert>
      ) : error ? (
        <Alert
          className="min-w-0"
          data-testid={canRetry ? "harness-turn-failed" : "harness-turn-error"}
          // Worded apart from a post's "Not delivered · Send again": this
          // one runs the agent again, where that one re-sends words it
          // never took.
          title="The turn stopped on an error."
          action={
            canRetry
              ? {
                  label: retry.pending ? "Retrying…" : "Retry turn",
                  disabled: retry.pending,
                  onClick: retry.onRetry!,
                  testId: "harness-retry-turn",
                }
              : undefined
          }
        >
          {/* In full and open: it often carries the way to fix it. */}
          {echoesError ? null : (
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {error.message}
            </p>
          )}
        </Alert>
      ) : null}
      {interrupted ? (
        <p
          className="flex items-center gap-2 text-label-sm text-warning"
          data-testid="harness-interrupted"
        >
          <span aria-hidden="true" className="select-none font-semibold">
            ■
          </span>
          Interrupted mid-turn: the agent was stopped before it finished.
        </p>
      ) : null}
    </div>
  );
}

export const ResultTurn = memo(ResultTurnImpl);

/**
 * The answer's text. What the agent said while it worked reads muted, so
 * the final reply under it stands out and a reader can skip to it.
 */
function ResultBody({
  turn,
  renderText,
  inlineProgress,
}: {
  turn: Turn;
  /** An already open reader should keep its place when the answer lands. */
  inlineProgress?: boolean;
  renderText?: (text: string) => ReactNode;
}): JSX.Element {
  const showProgressText = useAtomValue(chatShowProgressTextAtom);
  const final = turn.lead ? turn.content.slice(turn.lead.length).trim() : "";
  if (!turn.lead || !final)
    return <ResultText content={turn.content} renderText={renderText} />;
  return (
    <>
      {showProgressText || inlineProgress ? (
        <ResultText content={turn.lead} muted renderText={renderText} />
      ) : (
        // A lead holding what the reply leaves out opens by default. The
        // verdict settles with the turn, so this is right on first render.
        <Collapsible className="mb-2" defaultOpen={!!turn.showLead}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="xs" className="group -ml-2">
              <ChevronRight className="group-data-[state=open]:rotate-90" />
              <span className="group-data-[state=open]:hidden">
                Show earlier updates
              </span>
              <span className="hidden group-data-[state=open]:inline">
                Hide earlier updates
              </span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-1">
            <ResultText
              content={turn.lead}
              muted={!turn.showLead}
              lead
              renderText={renderText}
            />
          </CollapsibleContent>
        </Collapsible>
      )}
      <ResultText
        content={final}
        renderText={renderText}
        answerStart={inlineProgress}
      />
    </>
  );
}

export function ResultText({
  content,
  muted,
  lead,
  renderText,
  streaming,
  answerStart,
}: {
  content: string;
  muted?: boolean;
  /** Progress text, whether or not it reads muted. */
  lead?: boolean;
  renderText?: (text: string) => ReactNode;
  streaming?: boolean;
  answerStart?: boolean;
}): JSX.Element {
  return (
    <div
      className="min-w-0"
      data-answer-start={answerStart || undefined}
      data-testid={muted || lead ? "harness-result-lead" : undefined}
    >
      <Markdown
        className={muted ? MUTED_MARKDOWN : undefined}
        renderText={renderText}
        streaming={streaming}
      >
        {content}
      </Markdown>
    </div>
  );
}
