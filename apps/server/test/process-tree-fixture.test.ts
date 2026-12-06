import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFixturePid } from "./helpers/process-tree-fixture.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync("/tmp/dispatch-pid-publication-");
  file = path.join(dir, "ready");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("process-tree fixture PID publication", () => {
  it.each([
    "",
    " ",
    "123",
    "123junk\n",
    "123\n456\n",
    "0\n",
    "-123\n",
    "NaN\n",
    "1.5\n",
    "1e3\n",
    "9007199254740993\n",
    "2147483648\n",
  ])(
    "rejects incomplete or invalid content %j without accepting numeric prefixes",
    (contents) => {
      writeFileSync(file, contents);
      expect(readFixturePid(file)).toBeUndefined();
    }
  );

  it("recognizes only a complete PID atomically published at the target path", () => {
    for (const contents of ["", "123", "123junk\n", "0\n"]) {
      writeFileSync(file, contents);
      expect(readFixturePid(file)).toBeUndefined();
    }
    writeFileSync(`${file}.tmp`, "12345\n");
    expect(readFixturePid(file)).toBeUndefined();
    renameSync(`${file}.tmp`, file);
    expect(readFixturePid(file)).toBe(12345);
  });
});
