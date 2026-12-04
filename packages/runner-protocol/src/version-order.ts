/**
 * SemVer precedence for loosely formatted versions: a leading `v` or tool
 * name, missing minor or patch parts and trailing text are tolerated. Numeric
 * identifiers compare as numbers, and a prerelease ranks below its release
 * (`2.0.0-beta.9 < 2.0.0-beta.10 < 2.0.0`). Build metadata is ignored.
 * Returns -1, 0 or 1. Imports nothing, so the browser can use it too.
 */
export function compareLooseVersions(left: string, right: string): number {
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < Math.max(a.core.length, b.core.length); i++) {
    const order = compareNumeric(a.core[i] ?? "0", b.core[i] ?? "0");
    if (order) return order;
  }
  if (!a.pre.length || !b.pre.length)
    return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const order = compareIdentifier(a.pre[i]!, b.pre[i]!);
    if (order) return order;
  }
  return 0;
}

const PRERELEASE = String.raw`(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?`;
/** A dotted version wins over a bare number earlier in the text. */
const DOTTED = new RegExp(String.raw`(\d+(?:\.\d+)+)` + PRERELEASE);
const BARE = new RegExp(String.raw`(\d+)` + PRERELEASE);

function parse(value: string) {
  const match = DOTTED.exec(value) ?? BARE.exec(value);
  return {
    core: match ? match[1]!.split(".") : [],
    pre: match?.[2] ? match[2].split(".") : [],
  };
}

/** Decimal strings of any length, compared as numbers. */
function compareNumeric(left: string, right: string) {
  const a = left.replace(/^0+(?=.)/, "");
  const b = right.replace(/^0+(?=.)/, "");
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Numeric identifiers rank below alphanumeric ones. */
function compareIdentifier(left: string, right: string) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return compareNumeric(left, right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}
