/**
 * Settings → Runners. `?runner=<id>` opens a runner, `&engine=<id>` one of
 * its engines, and `&signin=1` starts that engine's sign-in on arrival.
 */
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";

import {
  RunnerOnboarding,
  RunnerCommand,
} from "@/components/app/runner-onboarding";
import { SettingsPage } from "@/components/app/settings-layout";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useRunners } from "@/hooks/use-runners";
import { EnginePage } from "./engine-page";
import { Row, RowList } from "./parts";
import { RunnerDetail } from "./runner-detail";
import { RunnerList } from "./runner-list";
import { useRunnerHref } from "./use-runner-href";

export function RunnerSettings(): JSX.Element {
  const [removed, setRemoved] = useState<{
    command: string;
    name: string;
  } | null>(null);
  const runners = useRunners();
  const [params] = useSearchParams();
  const href = useRunnerHref();
  const runnerId = params.get("runner");
  const engineId = params.get("engine");
  useReturnFocus(runnerId, engineId);
  const runner = runners.data?.find(
    (candidate) => candidate.id === runnerId && candidate.status !== "revoked"
  );

  let body: JSX.Element;
  if (runners.isPending) {
    body = (
      <p className="text-body-md text-muted-foreground" role="status">
        Loading runners…
      </p>
    );
  } else if (runners.isError && !runners.data) {
    body = (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-body-md text-danger" role="alert">
          Couldn’t load runners.
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void runners.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  } else if (runnerId && !runner) {
    body = (
      <RowList>
        <Row
          title="Runner unavailable"
          meta="It was revoked or removed."
          to={href({ runner: null, engine: null, signin: null })}
          label="Back to runners"
        />
      </RowList>
    );
  } else if (runner && engineId) {
    body = (
      <EnginePage
        key={`${runner.id}/${engineId}`}
        runner={runner}
        engineId={engineId}
        backTo={href({ engine: null, signin: null })}
      />
    );
  } else if (runner) {
    body = (
      <RunnerDetail
        key={runner.id}
        runner={runner}
        onRemoved={(command, name) => setRemoved({ command, name })}
      />
    );
  } else {
    body = <RunnerList runners={runners.data ?? []} />;
  }

  return (
    <>
      <Dialog
        open={!!removed}
        onOpenChange={(open) => {
          if (!open) setRemoved(null);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            document.getElementById("runner-add")?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Runner removed</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <p className="text-body-md">Run on {removed?.name} to uninstall.</p>
            {removed && (
              <RunnerCommand value={removed.command} label="Uninstall" />
            )}
          </DialogBody>
          <DialogFooter>
            <Button onClick={() => setRemoved(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <SettingsPage
        page="runners"
        actions={runnerId ? undefined : <RunnerOnboarding />}
      >
        <section data-testid="runner-settings" className="min-w-0">
          {body}
        </section>
      </SettingsPage>
    </>
  );
}

/**
 * Coming back up a level puts focus on the row that was opened, so keyboard
 * and screen-reader users continue where they left off.
 */
function useReturnFocus(runnerId: string | null, engineId: string | null) {
  const previous = useRef({ runnerId, engineId });
  useEffect(() => {
    const before = previous.current;
    previous.current = { runnerId, engineId };
    const target =
      before.runnerId && !runnerId
        ? `runner-select-${encodeURIComponent(before.runnerId)}`
        : before.engineId && !engineId && runnerId === before.runnerId
          ? `engine-select-${encodeURIComponent(before.engineId)}`
          : null;
    if (!target) return;
    // The row renders with the view; wait a frame for it.
    const frame = requestAnimationFrame(() =>
      document.getElementById(target)?.focus()
    );
    return () => cancelAnimationFrame(frame);
  }, [runnerId, engineId]);
}
