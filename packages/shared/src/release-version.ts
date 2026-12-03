/**
 * Release tag shapes and their ordering. The browser and the server must rank
 * versions alike, so both take them from here.
 */
export const plainReleaseTag = /^v\d+\.\d+\.\d+$/;
export const betaReleaseTag = /^v\d+\.\d+\.\d+-beta\.(?:0|[1-9]\d*)$/;

const releaseTag = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(0|[1-9]\d*))?$/;

/** Decimal strings of any length, compared as numbers. */
function compareNumbers(left: string, right: string) {
  const a = left.replace(/^0+(?=.)/, "");
  const b = right.replace(/^0+(?=.)/, "");
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * SemVer precedence for plain and numbered beta tags: betas order by number
 * and a release outranks its own betas. Throws on any other tag.
 */
export function compareReleaseTags(left: string, right: string) {
  const a = releaseTag.exec(left);
  const b = releaseTag.exec(right);
  if (!a || !b) throw new Error("Invalid release tag");
  for (const index of [1, 2, 3]) {
    const order = compareNumbers(a[index]!, b[index]!);
    if (order) return order;
  }
  if (a[4] === undefined || b[4] === undefined)
    return a[4] === b[4] ? 0 : a[4] === undefined ? 1 : -1;
  return compareNumbers(a[4], b[4]);
}
