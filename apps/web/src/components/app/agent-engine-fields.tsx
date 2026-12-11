import { runnerEngineSettingsPath, withEngine } from "@/lib/engine-management";
import { AgentConfigRow } from "./agent-config-row";
import type { Effort } from "@dispatch/shared";
import { AgentEffortSelect } from "./agent-effort-select";
import { Link } from "react-router-dom";
import { useMemo } from "react";

import { AgentModelSelect } from "@/components/app/agent-model-select";
import { AgentTypeSelect } from "@/components/app/agent-type-select";
import { type AgentModelOption } from "@/hooks/use-agent-model-catalog";
import {
  engineSummary,
  useEngines,
  type EngineStatus,
} from "@/hooks/use-engines";
import { type AgentType } from "@/lib/agent-types";

type AgentEngineFieldsProps = {
  className?: string;
  typeLabel?: string;
  agentType: AgentType;
  onAgentTypeChange: (type: AgentType) => void;
  agentTypes: AgentType[];
  target?: {
    engines: EngineStatus[] | null;
    name?: string;
    engineSettingsUrl?: string;
    effort?: import("@dispatch/shared").AgentConfigChoice[];
  };
  effort?: Effort | null;
  effortDefaultLabel?: string;
  onEffortChange?: (effort: Effort | null) => void;
  model: string | null;
  onModelChange: (model: string | null) => void;
  modelOptions: readonly AgentModelOption[];
  /** Pass null to show the engine setting when there is no known default. */
  catalogDefault?: string | null;
  /** What is saved now, which may have been turned off since. */
  savedOption?: AgentModelOption | null;
  modelLoading: boolean;
  /** Overridden by dialogs other than Create Agent so ids stay unique. */
  idPrefix?: string;
};

const EMPTY_ENGINES: EngineStatus[] = [];

/**
 * The type and model pickers side by side, with the engine Dispatch will
 * drive named underneath. Every dialog that launches an agent shows them the
 * same way. Create Agent also shows the fallback when a catalog is missing.
 */
export function AgentEngineFields({
  className,
  typeLabel,
  agentType,
  onAgentTypeChange,
  agentTypes,
  target,
  model,
  effort,
  effortDefaultLabel,
  onEffortChange,
  onModelChange,
  modelOptions,
  catalogDefault,
  savedOption,
  modelLoading,
  idPrefix,
}: AgentEngineFieldsProps): JSX.Element {
  // Engines whose CLI this machine does not have: pickable, but the picker
  // says what to install rather than letting the launch fail.
  const native = useEngines(target === undefined);
  const engines = target ? (target.engines ?? EMPTY_ENGINES) : native.engines;
  const missingEngines = useMemo(
    () =>
      Object.fromEntries(
        engines
          .filter((engine) => !engine.installed)
          .map((engine) => [
            engine.id,
            { label: engine.label, install: engine.install },
          ])
      ),
    [engines]
  );
  const engine = engines.find((engine) => engine.id === agentType);
  const runnerName = target?.name ?? "Local";
  const problem =
    engine &&
    (!engine.installed
      ? `${engine.label} isn't installed on ${runnerName}`
      : engine.compatibilityError
        ? `${engine.label} needs an update on ${runnerName}`
        : engine.signedIn === false
          ? `${engine.label} needs sign-in on ${runnerName}`
          : null);
  const signIn =
    engine?.signedIn === false &&
    engine.installed &&
    !engine.compatibilityError;
  const action = signIn ? "Sign in on runner" : "Set up on runner";
  const settingsLink = withEngine(
    target?.engineSettingsUrl ?? runnerEngineSettingsPath(),
    agentType,
    signIn
  );
  const mobileAction = engine?.compatibilityError
    ? `Update ${engine.label} on ${runnerName}`
    : engine?.installed
      ? `Sign in to ${engine.label} on ${runnerName}`
      : `Set up ${engine?.label} on ${runnerName}`;
  const engineLine = engineSummary(engines, agentType);
  const statusTitle = problem
    ? `${problem} · ${action}${engine?.compatibilityError ? ` · ${engine.compatibilityError}` : ""}`
    : (engineLine ?? undefined);

  return (
    <div className={className}>
      <AgentConfigRow showModel showEffort={Boolean(onEffortChange)}>
        <AgentTypeSelect
          label={typeLabel}
          id={idPrefix ? `${idPrefix}-type` : undefined}
          value={agentType}
          onChange={onAgentTypeChange}
          agentTypes={agentTypes}
          missing={missingEngines}
        />

        {
          <AgentModelSelect
            id={idPrefix ? `${idPrefix}-model` : undefined}
            testId={idPrefix ? `${idPrefix}-model` : undefined}
            value={model}
            options={modelOptions}
            catalogDefault={catalogDefault}
            savedOption={savedOption}
            onChange={onModelChange}
            loading={modelLoading}
          />
        }
        {onEffortChange ? (
          <AgentEffortSelect
            model={model}
            workload={target !== undefined}
            workloadChoices={target?.effort}
            inheritLabel={effortDefaultLabel}
            value={effort ?? null}
            onChange={onEffortChange}
            agentType={agentType}
            id={idPrefix ? `${idPrefix}-effort` : undefined}
          />
        ) : null}
      </AgentConfigRow>
      <p
        className={`mt-2 h-5 min-w-0 truncate text-body-sm leading-5 ${problem ? "text-warning-ink" : "text-faint"}`}
        title={statusTitle}
        data-testid={idPrefix ? `${idPrefix}-engine` : "create-agent-engine"}
      >
        {problem ? (
          <>
            <span className="hidden sm:inline">{problem} · </span>
            <Link
              className="underline"
              aria-label={mobileAction}
              to={settingsLink}
            >
              <span className="hidden sm:inline">{action}</span>
              <span className="sm:hidden">{mobileAction}</span>
            </Link>
          </>
        ) : (
          engineLine
        )}
      </p>
    </div>
  );
}
