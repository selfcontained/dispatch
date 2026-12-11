/** Shared engine and launch-probe ports implemented by runner platforms. */
import type { Req, Res } from "./contract/index.js";

export type InProcessEngines = {
  onLoginUpdate?(
    listener: (login: Res<"engine.login.start">) => void
  ): () => void;
  models(request: Req<"engine.models">): Promise<Res<"engine.models">>;
  usage(request: Req<"engine.usage">): Promise<Res<"engine.usage">>;
  quotaReset(
    request: Req<"engine.quota.reset">
  ): Promise<Res<"engine.quota.reset">>;
  initializeUpdates?(root: string): Promise<void>;
  status(request: Req<"engine.status">): Promise<Res<"engine.status">>;
  update(request: Req<"engine.update">): Promise<Res<"engine.update">>;
  install(request: Req<"engine.install">): Promise<Res<"engine.install">>;
  operation(request: Req<"engine.operation">): Promise<Res<"engine.operation">>;

  pluginStatus(
    request: Req<"engine.plugin.status">
  ): Promise<Res<"engine.plugin.status">>;
  pluginApply(
    request: Req<"engine.plugin.apply">
  ): Promise<Res<"engine.plugin.apply">>;
  list(request: Req<"engine.list">): Promise<Res<"engine.list">>;
  loginStart(
    request: Req<"engine.login.start">,
    onUpdate: (login: Res<"engine.login.start">) => void
  ): Promise<Res<"engine.login.start">>;
  loginSubmit(
    request: Req<"engine.login.submit">
  ): Promise<Res<"engine.login.submit">>;
  loginStatus(
    request: Req<"engine.login.status">
  ): Promise<Res<"engine.login.status">>;
  loginCancel(
    request: Req<"engine.login.cancel">
  ): Promise<Res<"engine.login.cancel">>;
  close(): void;
};

export interface LaunchFolderProbes {
  inspect(path: string): Promise<Res<"path.resolve">>;
  complete(request: Req<"path.complete">): Promise<Res<"path.complete">>;
  remoteHeads(request: Req<"git.remoteHeads">): Promise<Res<"git.remoteHeads">>;
}
