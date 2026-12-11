import { useDefaultEngineScope } from "./use-default-engine-scope";
import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type {
  EngineAuthStatus,
  EngineLogin,
  EngineLoginEngine,
} from "@dispatch/shared";
import type {
  EngineOperation,
  EngineScope,
  EngineOperationAck,
} from "@dispatch/shared";

import { api } from "@/lib/api";
import { runnerEnginesKey } from "@/hooks/use-runner-engines";
import { engineStatusKey } from "@/hooks/use-engines";
import { runnersQueryKey } from "@/hooks/use-runners";

export const ENGINE_LOGIN_LABELS: Record<EngineLoginEngine, string> = {
  antigravity: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
};

export function isLoginEngine(
  type: string | null | undefined
): type is EngineLoginEngine {
  return type === "claude" || type === "codex" || type === "antigravity";
}

import { engineScopeQuery } from "@/lib/engine-management";
export const engineAuthKey = (scope: EngineScope) =>
  ["engine-auth", engineScopeQuery(scope)] as const;

/** Whether each engine's CLI is signed in on the server, and as whom. */
export function useEngineAuth(requestedScope?: EngineScope) {
  const scope = useDefaultEngineScope(requestedScope);
  return useQuery<{ engines: EngineAuthStatus[] }>({
    queryKey: engineAuthKey(scope),
    enabled: !!scope.runnerId,
    queryFn: () =>
      api(`/api/v1/engine-management/auth?${engineScopeQuery(scope)}`),
    staleTime: 30_000,
  });
}

export function isLoginActive(login: EngineLogin | null | undefined): boolean {
  return (
    login?.status === "starting" ||
    login?.status === "waiting" ||
    login?.status === "verifying"
  );
}

export function engineLoginKey(engine: EngineLoginEngine, scope: EngineScope) {
  return ["engine-login", engine, engineScopeQuery(scope)] as const;
}

async function engineLoginRequest(
  scope: EngineScope,
  engine: EngineLoginEngine,
  operation:
    | Extract<EngineOperation, { type: `login_${string}` }>
    | { type: "login_status"; engine: EngineLoginEngine }
): Promise<{ login: EngineLogin | null }> {
  const { ack } = await api<{ ack: EngineOperationAck }>(
    "/api/v1/engine-management/operations",
    {
      method: "POST",
      body: JSON.stringify({ scope, operation }),
    }
  );
  if (!ack.ok) throw new Error(ack.error);
  if (!ack.login) return { login: null };
  if (ack.login.engine !== engine || ack.login.expiresAt === undefined) {
    throw new Error("The runner did not return the requested sign-in.");
  }
  return { login: { ...ack.login, engine, expiresAt: ack.login.expiresAt } };
}

/**
 * The engine's sign-in as the server has it: the login under way, or the
 * one that just ended. Read from the server rather than held here, so a
 * reloaded page (or a second device) picks it up where it stands. Polled
 * while it waits on the person. `start` gets the link (joining one under
 * way), `submitCode` hands Claude its code, `cancel` gives it up.
 */
export function useEngineLogin(
  engine: EngineLoginEngine,
  requestedScope?: EngineScope,
  enabled = true
) {
  const scope = useDefaultEngineScope(requestedScope);
  const queryClient = useQueryClient();
  const key = engineLoginKey(engine, scope);
  const current = useQuery<{ login: EngineLogin | null }>({
    queryKey: key,
    enabled: enabled && !!scope.runnerId,
    retry: false,
    queryFn: () =>
      engineLoginRequest(scope, engine, { type: "login_status", engine }),
  });
  const login = current.data?.login ?? null;
  const set = async (data: { login: EngineLogin | null }) => {
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    queryClient.setQueryData(key, data);
  };
  const start = useMutation<
    { login: EngineLogin | null },
    Error,
    { restart?: boolean }
  >({
    mutationFn: (body) =>
      engineLoginRequest(scope, engine, {
        type: "login_start",
        engine,
        ...body,
      }),
    onSuccess: set,
  });
  const submitCode = useMutation<
    { login: EngineLogin | null },
    Error,
    { loginId: string; code: string }
  >({
    mutationFn: ({ loginId, code }) =>
      engineLoginRequest(scope, engine, {
        type: "login_submit",
        loginId,
        code,
      }),
    onSuccess: set,
  });
  const cancel = useMutation<{ login: EngineLogin | null }, Error, string>({
    mutationFn: (loginId) =>
      engineLoginRequest(scope, engine, { type: "login_cancel", loginId }),
    onSuccess: set,
  });
  const succeeded = login?.status === "succeeded";
  const runnerId = scope.runnerId;
  useEffect(() => {
    const scope: EngineScope = { runnerId };
    if (succeeded) {
      void queryClient.invalidateQueries({ queryKey: runnerEnginesKey(scope) });
      void queryClient.invalidateQueries({ queryKey: engineAuthKey(scope) });
      // The server re-read the runner's snapshot before answering.
      void queryClient.invalidateQueries({ queryKey: engineStatusKey(scope) });
      void queryClient.invalidateQueries({ queryKey: runnersQueryKey });
    }
  }, [succeeded, queryClient, runnerId]);
  return {
    login,
    loaded: current.data !== undefined || current.isError,
    error: start.error ?? submitCode.error ?? cancel.error ?? null,
    starting: start.isPending,
    submitting: submitCode.isPending,
    cancelling: cancel.isPending,
    start: (restart = false) => {
      submitCode.reset();
      start.mutate({ restart });
    },
    startAsync: (restart = false) => {
      submitCode.reset();
      return start.mutateAsync({ restart });
    },
    submitCode: (code: string) => {
      if (login) submitCode.mutate({ loginId: login.id, code });
    },
    submitCodeAsync: (code: string) => {
      if (!login) return Promise.resolve({ login: null });
      return submitCode.mutateAsync({ loginId: login.id, code });
    },
    cancel: () => {
      if (login && isLoginActive(login)) cancel.mutate(login.id);
    },
    cancelAsync: () => {
      if (!login || !isLoginActive(login))
        return Promise.resolve({ login: null });
      return cancel.mutateAsync(login.id);
    },
  };
}
