import { Server } from "lucide-react";
import { useId } from "react";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  isLaunchTargetReady,
  type LaunchTarget,
} from "@/hooks/use-launch-targets";
import { runnerUpdatePresentation } from "@/lib/runner-update-state";
import { cn } from "@/lib/utils";

type OptionStatus =
  | "online"
  | "offline"
  | "pending"
  | "unavailable"
  | "updating"
  | "needs_update";

function optionStatus(target: LaunchTarget): OptionStatus {
  if (target.updateState === "updating") return "updating";
  if (target.updateState === "needs_update") return "needs_update";
  return target.status as "online" | "offline" | "pending";
}

function optionStatusLabel(status: OptionStatus): string {
  if (status === "updating") return "updating";
  if (status === "needs_update") return "needs update";
  return status;
}

/** One machine in the picker: what kind it is, its name, whether it is up. */
function RunnerOption({
  name,
  status,
  reason,
}: {
  name: string;
  status: OptionStatus;
  reason?: string;
}) {
  const Icon = Server;
  const label = optionStatusLabel(status);
  return (
    <span className="flex w-full min-w-0 flex-col">
      <span className="flex w-full min-w-0 items-center gap-1.5">
        <Icon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 flex-1 truncate text-left">{name}</span>
        <span
          role="img"
          aria-label={label}
          title={label}
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            status === "online"
              ? "bg-status-working"
              : status === "updating"
                ? "bg-info"
                : status === "needs_update"
                  ? "bg-warning"
                  : status === "pending"
                    ? "bg-status-waiting"
                    : status === "unavailable"
                      ? "bg-status-blocked"
                      : "bg-muted-foreground/line-strong"
          )}
        />
      </span>
      {reason ? (
        <span className="mt-0.5 block whitespace-normal pl-5 text-left text-label-xs leading-tight text-muted-foreground">
          {reason}
        </span>
      ) : null}
    </span>
  );
}

/** "Runs on" picker: Local by default, or a paired runner. */
export function RunnerPicker({
  targets,
  value,
  onChange,
  live = false,
}: {
  live?: boolean;
  targets: LaunchTarget[];
  value?: string;
  onChange: (key: string) => void;
}): JSX.Element | null {
  const runnerLabelId = useId();
  if (targets.length < 2) return null;
  const selected = targets.find((target) => target.key === value);
  return (
    <div className="w-44 shrink-0" data-testid="runner-picker">
      <div className="space-y-1">
        <label id={runnerLabelId} className="sr-only">
          Runs on
        </label>
        <Select
          value={value ?? ""}
          onValueChange={(key) => {
            if (key) onChange(key);
          }}
        >
          <SelectTrigger
            aria-labelledby={runnerLabelId}
            className="h-8 gap-1.5 px-2 text-body-sm [&>span]:min-w-0 [&>span]:flex-1"
            data-testid="create-agent-runner"
          >
            <SelectValue>
              {selected ? (
                <RunnerOption
                  name={selected.name}
                  status={optionStatus(selected)}
                />
              ) : null}
            </SelectValue>
          </SelectTrigger>
          <SelectContent
            align="end"
            className="min-w-56 max-w-[min(20rem,calc(100vw-2rem))]"
          >
            {targets.map((target) => {
              const updateState = runnerUpdatePresentation(target);
              return (
                <SelectItem
                  key={target.key}
                  value={target.key}
                  disabled={live && !isLaunchTargetReady(target)}
                  className="[&>span:last-child]:min-w-0 [&>span:last-child]:flex-1"
                  data-testid={`create-agent-runner-option-${target.key}`}
                >
                  <RunnerOption
                    name={target.name}
                    status={optionStatus(target)}
                    reason={updateState?.line}
                  />
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
