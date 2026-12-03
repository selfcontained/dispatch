import { useEffect, useRef } from "react";
import type { EngineAuthStatus } from "@dispatch/shared";

import { EngineSignIn } from "@/components/app/engine-sign-in";
import { ENGINE_LOGIN_LABELS, useEngineAuth } from "@/hooks/use-engine-login";
import { SettingsGroup } from "@/components/app/settings-layout";
import { SettingRow } from "@/components/ui/setting-row";
import { AsyncBoundary } from "@/components/ui/async-boundary";

function EngineRow({ status }: { status: EngineAuthStatus }): JSX.Element {
  const state = status.disabled
    ? "Disabled in Settings"
    : status.signedIn === null
      ? "Sign-in status unavailable"
      : status.signedIn
        ? `Signed in${status.detail ? ` · ${status.detail}` : ""}`
        : "Signed out";
  return (
    <SettingRow
      layout="group"
      label={ENGINE_LOGIN_LABELS[status.engine]}
      description={state}
      data-testid={`engine-auth-${status.engine}`}
    >
      {!status.disabled ? <EngineSignIn engine={status.engine} /> : null}
    </SettingRow>
  );
}

/**
 * Whether each installed engine's CLI is signed in on this server, with a
 * way to sign in. Engines whose CLI is not installed have nothing to sign
 * in to, so they are left out.
 */
export function EngineSignInSettings({
  antigravityEnabled,
}: {
  antigravityEnabled?: boolean;
} = {}): JSX.Element {
  const query = useEngineAuth();
  const { refetch } = query;
  const prevEnabled = useRef(antigravityEnabled);
  useEffect(() => {
    if (prevEnabled.current === antigravityEnabled) return;
    prevEnabled.current = antigravityEnabled;
    void refetch();
  }, [antigravityEnabled, refetch]);
  return (
    <SettingsGroup
      aria-label="Engine sign-in"
      title="Engine sign-in"
      description="Each engine shares one sign-in across its agents on this server."
    >
      <AsyncBoundary query={query} thing="sign-in status">
        {({ engines }) => {
          const installed = engines.filter((status) => status.installed);
          if (installed.length === 0) {
            return (
              <p className="text-body-md text-muted-foreground">
                No engine CLI is installed on this server. Install Claude Code,
                Codex or Antigravity to sign in here.
              </p>
            );
          }
          return installed.map((status) => (
            <EngineRow key={status.engine} status={status} />
          ));
        }}
      </AsyncBoundary>
    </SettingsGroup>
  );
}
