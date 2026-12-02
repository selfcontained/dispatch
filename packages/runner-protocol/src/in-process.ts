/** Implementation ports supplied by the entry when workload and controller share a process. */
import type { Req, Res } from "./contract/index.js";

export type InProcessEngines = {
  models(request: Req<"engine.models">): Promise<Res<"engine.models">>;
  usage(request: Req<"engine.usage">): Promise<Res<"engine.usage">>;
  quotaReset(
    request: Req<"engine.quota.reset">
  ): Promise<Res<"engine.quota.reset">>;
  updateInspect(
    request: Req<"engine.update.inspect">
  ): Promise<Res<"engine.update.inspect">>;
  updateSpawn(
    request: Req<"engine.update.spawn">
  ): Promise<Res<"engine.update.spawn">>;
  updateRelease(
    request: Req<"engine.update.release">
  ): Promise<Res<"engine.update.release">>;
  updateProbe(
    request: Req<"engine.update.probe">
  ): Promise<Res<"engine.update.probe">>;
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

/** A file already visible to this process: bytes are read only when consumed. */
export type InPlaceFile<Bytes extends Uint8Array> = {
  path: string;
  size: number;
  read(): Promise<Bytes>;
};

export interface LaunchFolderProbes {
  inspect(path: string): Promise<Res<"path.resolve">>;
  complete(request: Req<"path.complete">): Promise<Res<"path.complete">>;
  remoteHeads(request: Req<"git.remoteHeads">): Promise<Res<"git.remoteHeads">>;
}
