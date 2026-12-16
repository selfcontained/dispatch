import {
  SystemEventEntry,
  type SystemEventPresentation,
} from "./system-event-entry";
import { useEffect, useState } from "react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ChevronDown, Clock } from "lucide-react";
import type { ScheduledMessagePresentation } from "@dispatch/shared";
import { ScheduledMessagesButton } from "../scheduled-messages-button";
import {
  cadence,
  isCurrentSchedule,
  scheduleStatusLabels,
  scheduleTime,
  sidebarScheduleTime,
  useScheduledMessages,
} from "../scheduled-messages";
import { Markdown } from "@/components/ui/markdown";
import { BlockShell } from "@/components/ui/block-shell";

export function ScheduledMessageEntry({
  agentId,
  scheduleId,
  delivery,
  fallbackText,
  presentation,
  deliveryStatus,
  systemEvent,
}: {
  agentId: string;
  scheduleId: string;
  delivery: boolean;
  fallbackText: string;
  presentation?: ScheduledMessagePresentation;
  deliveryStatus?: string;
  systemEvent?: SystemEventPresentation;
}) {
  const query = useScheduledMessages(agentId);
  const cached = query.data?.find((s) => s.id === scheduleId);
  const schedule = cached ?? presentation;
  // Only the live query's nextDueAt is current; the block snapshot is frozen.
  // Pending and submitting occurrences reserve one slot until acceptance
  // increments deliveredCount, even when several ticks have coalesced.
  const reserved =
    cached?.outstanding && cached.outstanding.phase !== "accepted" ? 1 : 0;
  const liveDue =
    cached?.status === "active" &&
    (!delivery ||
      (cached.intervalSeconds &&
        cached.deliveredCount + reserved < cached.maxDeliveries &&
        Date.parse(cached.nextDueAt) < Date.parse(cached.expiresAt)))
      ? cached.nextDueAt
      : null;
  // One-shot re-render at the due boundary so an idle tab never keeps
  // showing a past time as "Next".
  const [passedDue, setPassedDue] = useState<string | null>(null);
  useEffect(() => {
    if (!liveDue) return;
    const ms = Date.parse(liveDue) - Date.now();
    if (!(ms > 0)) return;
    const timer = setTimeout(
      () => setPassedDue(liveDue),
      Math.min(ms, 2 ** 31 - 1)
    );
    return () => clearTimeout(timer);
  }, [liveDue]);
  const upcoming =
    liveDue && passedDue !== liveDue && Date.parse(liveDue) > Date.now()
      ? liveDue
      : null;
  const current = schedule ? isCurrentSchedule(schedule) : true;
  if (delivery) {
    return (
      <ScheduledDelivery
        agentId={agentId}
        scheduleId={scheduleId}
        at={systemEvent?.at}
        title={presentation?.title ?? schedule?.title ?? "Scheduled delivery"}
        message={presentation?.message ?? schedule?.message ?? fallbackText}
        deliveryStatus={deliveryStatus}
        schedule={schedule}
        upcoming={upcoming}
        ended={!current}
      />
    );
  }
  const content = (
    <BlockShell
      level={systemEvent ? "plain" : "card"}
      data-testid="scheduled-message-entry"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-label-sm">
        <span
          className={`flex items-center gap-1.5 font-medium ${current ? "text-heading-accent-1" : "text-muted-foreground"}`}
        >
          <span className="flex h-5 w-5 items-center justify-center rounded-lg bg-transparent">
            <Clock className="h-3 w-3" />
          </span>
          Scheduled reminder
        </span>
        {schedule && (
          <span className="text-muted-foreground">
            {scheduleStatusLabels[schedule.status]}
          </span>
        )}
      </div>
      <div className="space-y-1.5 pt-1.5">
        {schedule ? (
          <>
            <h3 className="text-body-sm font-medium text-muted-foreground tracking-tight [overflow-wrap:anywhere]">
              {schedule.title}
            </h3>
            <p className="line-clamp-2 whitespace-pre-wrap text-body-md leading-relaxed [overflow-wrap:anywhere]">
              {schedule.message}
            </p>
          </>
        ) : (
          <Markdown>{fallbackText}</Markdown>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 -mb-2">
        {schedule && (
          <div className="text-body-sm text-muted-foreground space-y-1">
            <p>
              {cadence(schedule)}
              {upcoming ? ` · Next ${scheduleTime(upcoming)}` : ""}
            </p>
            <p>
              {schedule.deliveredCount} of {schedule.maxDeliveries} accepted ·
              Ends{" "}
              <time
                dateTime={schedule.expiresAt}
                title={new Date(schedule.expiresAt).toLocaleString()}
              >
                {scheduleTime(schedule.expiresAt)}
              </time>
            </p>
          </div>
        )}
        {!systemEvent && (
          <ScheduledMessagesButton
            agentId={agentId}
            scheduleId={scheduleId}
            ended={!current}
          />
        )}
      </div>
    </BlockShell>
  );
  return systemEvent ? (
    <SystemEventEntry
      event={{
        ...systemEvent,
        summary: schedule?.title
          ? `${systemEvent.summary}: ${schedule.title}`
          : systemEvent.summary,
      }}
      icon={
        <Clock
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-heading-accent-1"
        />
      }
      visibleContent={
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-body-sm text-muted-foreground">
          <span>
            {upcoming ? (
              <>
                Next{" "}
                <time
                  dateTime={upcoming}
                  title={new Date(upcoming).toLocaleString()}
                >
                  {scheduleTime(upcoming)}
                </time>
              </>
            ) : schedule ? (
              scheduleStatusLabels[schedule.status]
            ) : (
              "Schedule details unavailable"
            )}
          </span>
          <ScheduledMessagesButton
            agentId={agentId}
            scheduleId={scheduleId}
            ended={!current}
          />
        </div>
      }
    >
      {content}
    </SystemEventEntry>
  ) : (
    content
  );
}

function ScheduledDelivery({
  agentId,
  scheduleId,
  at,
  title,
  message,
  deliveryStatus,
  schedule,
  upcoming,
  ended,
}: {
  agentId: string;
  scheduleId: string;
  at?: string;
  title: string;
  message: string;
  deliveryStatus?: string;
  schedule?: ScheduledMessagePresentation;
  upcoming: string | null;
  ended: boolean;
}) {
  const [open, setOpen] = useState(deliveryStatus === "uncertain");
  return (
    <Collapsible
      data-testid="scheduled-message-entry"
      open={open}
      onOpenChange={setOpen}
      className="group/delivery min-w-0 text-body-md"
    >
      <CollapsibleTrigger className="flex w-full items-start gap-2 rounded-sm text-left focus-ring hover:text-primary relative pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:top-1/2 pointer-coarse:before:h-11 pointer-coarse:before:-translate-y-1/2">
        <Clock
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-heading-accent-1"
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium [overflow-wrap:anywhere]">
              {title}
            </span>
            {at && (
              <time
                dateTime={at}
                title={new Date(at).toLocaleString()}
                className="text-body-sm text-muted-foreground"
              >
                {scheduleTime(at)}
              </time>
            )}
          </span>
          {schedule?.intervalSeconds && (
            <span className="block text-body-sm text-muted-foreground">
              {cadence(schedule)}
              {upcoming ? (
                <>
                  {" "}
                  · Next{" "}
                  <time
                    dateTime={upcoming}
                    title={new Date(upcoming).toLocaleString()}
                  >
                    {sidebarScheduleTime(upcoming)}
                  </time>
                </>
              ) : schedule.status !== "active" ? (
                ` · ${scheduleStatusLabels[schedule.status]}`
              ) : null}
            </span>
          )}
        </span>
        <ChevronDown
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-muted-foreground group-data-[state=open]/delivery:rotate-180"
        />
      </CollapsibleTrigger>
      <div className="ml-6 mt-1">
        {!open && (
          <p className="line-clamp-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {message}
          </p>
        )}
        <CollapsibleContent>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
            {message}
          </p>
        </CollapsibleContent>
        {/* Keep the portaled dialog mounted while acceptance hides its trigger. */}
        <div hidden={!open && deliveryStatus === "accepted"}>
          <div className="flex flex-wrap items-center justify-between gap-x-2 text-body-sm text-muted-foreground">
            <span>
              {deliveryStatus === "accepted"
                ? "Accepted by agent"
                : deliveryStatus === "discarded"
                  ? "Discarded by schedule"
                  : deliveryStatus === "uncertain"
                    ? "Acceptance unconfirmed · schedule suspended"
                    : "Waiting for agent"}
            </span>
            <ScheduledMessagesButton
              agentId={agentId}
              scheduleId={scheduleId}
              ended={ended}
            />
          </div>
        </div>
      </div>
    </Collapsible>
  );
}
