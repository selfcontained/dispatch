/**
 * Settings → Runners. `?runner=<id>` opens a runner, `&engine=<id>` one of
 * its engines, and `&signin=1` starts that engine's sign-in on arrival.
 */
import { useSearchParams } from "react-router-dom";

import { RunnerOnboarding } from "@/components/app/runner-onboarding";
import { SettingsPage } from "@/components/app/settings-layout";
import { Button } from "@/components/ui/button";
import { useRunners } from "@/hooks/use-runners";
import { EnginePage } from "./engine-page";
import { Row, RowList } from "./parts";
import { RunnerDetail } from "./runner-detail";
import { RunnerList } from "./runner-list";
import { useRunnerHref } from "./use-runner-href";

export function RunnerSettings(): JSX.Element {
  const runners = useRunners({ poll: true });
  const [params] = useSearchParams();
  const href = useRunnerHref();
  const runnerId = params.get("runner");
  const engineId = params.get("engine");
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
    body = <RunnerDetail key={runner.id} runner={runner} />;
  } else {
    body = <RunnerList runners={runners.data ?? []} />;
  }

  return (
    <SettingsPage
      page="runners"
      actions={runnerId ? undefined : <RunnerOnboarding />}
    >
      <section data-testid="runner-settings" className="min-w-0">
        {body}
      </section>
    </SettingsPage>
  );
}
