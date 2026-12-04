import { compareLooseVersions } from "@dispatch/shared";

export function isVersionNewer(a: string, b: string): boolean {
  return compareLooseVersions(a, b) > 0;
}
