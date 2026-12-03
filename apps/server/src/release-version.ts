import { compareRunnerVersions } from "@dispatch/runner-protocol/update-format";

export const plainReleaseTag = /^v\d+\.\d+\.\d+$/;
export const betaReleaseTag = /^v\d+\.\d+\.\d+-beta\.(?:0|[1-9]\d*)$/;

export function compareReleaseTags(left: string, right: string) {
  return compareRunnerVersions(left.slice(1), right.slice(1));
}
