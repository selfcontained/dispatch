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
import { formatDayTime } from "@/lib/format";
import { ChevronDown, Clock } from "lucide-react";
import type {
  ScheduledMessage,
  ScheduledMessagePresentation,
} from "@dispatch/shared";
import { ScheduledMessagesButton } from "../scheduled-messages-button";
import {
  cadence,
  isCurrentSchedule,
  scheduleStatusLabels,
  scheduleTimezone,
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
  if (!delivery) {
    return (
      <ScheduleConfirmation
        agentId={agentId}
        scheduleId={scheduleId}
        presentation={presentation}
        cached={cached}
        fallbackText={fallbackText}
      />
    );
  }
  const schedule = cached ?? presentation;
  const current = schedule ? isCurrentSchedule(schedule) : true;
  const content = (
    <BlockShell
      level={systemEvent ? "plain" : "card"}
      data-testid="scheduled-message-entry"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-label-sm">
        <span className="flex items-center gap-1.5 font-medium text-heading-accent-1">
          <span className="flex h-5 w-5 items-center justify-center rounded-lg bg-transparent">
            <Clock className="h-3 w-3" />
          </span>
          Scheduled delivery
        </span>
      </div>
      <div className="space-y-1.5 pt-1.5">
        {schedule ? (
          <>
            <h3 className="text-body-sm font-medium text-muted-foreground tracking-tight [overflow-wrap:anywhere]">
              {schedule.title}
            </h3>
            <p className="whitespace-pre-wrap text-body-md [overflow-wrap:anywhere]">
              {presentation?.message ?? schedule.message}
            </p>
          </>
        ) : (
          <Markdown>{fallbackText}</Markdown>
        )}
      </div>
      {!systemEvent && deliveryStatus && (
        <p className="mt-1 text-body-sm text-muted-foreground">
          {deliveryStatus === "accepted"
            ? "Accepted by agent"
            : deliveryStatus === "discarded"
              ? "Discarded by schedule"
              : deliveryStatus === "uncertain"
                ? "Acceptance unconfirmed · schedule suspended"
                : "Waiting for agent"}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-x-3 -mb-2">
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
        defaultOpen: deliveryStatus === "uncertain",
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
            {deliveryStatus === "uncertain"
              ? "Acceptance unconfirmed · schedule suspended"
              : deliveryStatus === "discarded"
                ? "Discarded by schedule"
                : deliveryStatus === "accepted"
                  ? "Accepted by agent"
                  : "Waiting for agent"}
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

function ScheduleConfirmation({
  agentId,
  scheduleId,
  presentation,
  cached,
  fallbackText,
}: {
  agentId: string;
  scheduleId: string;
  presentation?: ScheduledMessagePresentation;
  cached?: ScheduledMessage;
  fallbackText: string;
}) {
  const schedule = cached ?? presentation;
  // Snapshots can outlive the schedule. Only show an eligible live run.
  const reserved =
    cached?.outstanding && cached.outstanding.phase !== "accepted" ? 1 : 0;
  const liveDue =
    cached?.status === "active" &&
    cached.deliveredCount + reserved < cached.maxDeliveries &&
    Date.parse(cached.nextDueAt) < Date.parse(cached.expiresAt)
      ? cached.nextDueAt
      : null;
  // Refresh relative dates at local midnight and remove a time once it passes.
  const [tick, setTick] = useState(0);
  const upcoming = liveDue && Date.parse(liveDue) > Date.now() ? liveDue : null;
  useEffect(() => {
    if (!upcoming) return;
    const midnight = new Date().setHours(24, 0, 0, 0);
    const timer = setTimeout(
      () => setTick((value) => value + 1),
      Math.min(Date.parse(upcoming), midnight) - Date.now()
    );
    return () => clearTimeout(timer);
  }, [upcoming, tick]);

  const [open, setOpen] = useState(false);
  const message = schedule?.message ?? fallbackText;
  const interval = schedule?.intervalSeconds;
  const due = upcoming ? new Date(upcoming) : null;
  return (
    <Collapsible
      data-testid="scheduled-message-entry"
      open={open}
      onOpenChange={setOpen}
      className="min-w-0 text-body-md"
    >
      <CollapsibleTrigger className="group/confirmation flex w-full items-start gap-2 rounded-sm text-left focus-ring hover:text-primary">
        <Clock
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-heading-accent-1"
        />
        <span className="min-w-0 flex-1">
          <span className="sr-only">Scheduled reminder {schedule?.title}</span>
          <span className="flex flex-wrap items-baseline gap-x-4">
            {upcoming && due ? (
              <time
                className="font-medium"
                dateTime={upcoming}
                title={due.toLocaleString()}
              >
                {formatDayTime(upcoming)}{" "}
                <span className="text-body-sm text-muted-foreground">
                  {scheduleTimezone(due)}
                </span>
              </time>
            ) : (
              <span className="font-medium">
                {schedule
                  ? scheduleStatusLabels[schedule.status]
                  : "Schedule details unavailable"}
              </span>
            )}
            {schedule && interval && (
              <span className="text-body-sm text-muted-foreground">
                {interval < 3600 && interval % 60 === 0
                  ? `Every ${interval / 60} min`
                  : cadence(schedule)}
                {" · Up to "}
                {schedule.maxDeliveries}{" "}
                {schedule.maxDeliveries === 1 ? "run" : "runs"}
              </span>
            )}
          </span>
          {!open && (
            <span className="mt-1 block truncate font-sans text-foreground/dense">
              {message}
            </span>
          )}
        </span>
        <ChevronDown
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-muted-foreground group-data-[state=open]/confirmation:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="mx-6 mt-1">
        <p className="whitespace-pre-wrap font-sans text-foreground/dense [overflow-wrap:anywhere]">
          {message}
        </p>
        <div className="-ml-2 mt-1">
          <ScheduledMessagesButton
            agentId={agentId}
            scheduleId={scheduleId}
            ended={!!schedule && !isCurrentSchedule(schedule)}
          />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
