import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  fileUpdateJournal,
  fileUpdateRuntime,
  psProcessIdentity,
} from "../src/workload/agents/engine-update-operations.js";
import { fakeEngineUpdates } from "./helpers/fake-engine-updates.js";
it("reads only a bounded output tail and truncates the append file on reattachment", async () => {
  const root = await mkdtemp(join(tmpdir(), "engine-output-"));
  try {
    const fd = await open(join(root, "fixture.output"), "w");
    await fd.truncate(100_000_000);
    await fd.write(Buffer.from("tail"), 0, 4, 99_999_996);
    await fd.close();
    const runtime = fileUpdateRuntime(root);
    const tail = await runtime.output("fixture");
    expect(Buffer.byteLength(tail)).toBe(64_000);
    expect(tail.endsWith("tail")).toBe(true);
    await runtime.truncateOutput!("fixture");
    expect(await runtime.output("fixture")).toBe("");
    await runtime.removeOutput("fixture");
    expect(await runtime.output("fixture")).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("atomically persists runner recovery metadata in the private state directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "engine-journal-")),
    f = fakeEngineUpdates();
  try {
    const host = f.create();
    await host.start({ engine: "claude", requestId: "journal" }, "update");
    await f.spawned;
    const journal = fileUpdateJournal(join(root, "updates"));
    await journal.save(f.records);
    expect(await fileUpdateJournal(join(root, "updates")).load()).toEqual(
      f.records
    );
  } finally {
    f.close();
    await rm(root, { recursive: true, force: true });
  }
});
it("a corrupt update journal leaves other engine reads available and update failures typed", async () => {
  const root = await mkdtemp(join(tmpdir(), "engine-corrupt-"));
  const { EngineWorkload } =
    await import("../src/workload/agents/remote/engine-runner-executor.js");
  const port = new EngineWorkload({
    installations: async () => [],
    logins: { resolveBin: async () => null },
    inspectUpdate: async () => {
      throw new Error("not reached");
    },
  });
  try {
    const file = await open(join(root, "operations.json"), "w");
    await file.writeFile("bad json");
    await file.close();
    await expect(port.initializeUpdates(root)).resolves.toBeUndefined();
    expect(await port.list()).toEqual({ entries: [] });
    expect(await port.status({})).toEqual({ engines: [], updateBlocked: true });
    await expect(
      port.update({ engine: "claude", requestId: "bad" })
    ).rejects.toMatchObject({ code: "unavailable" });
  } finally {
    port.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["S", "R", "Ss", "S+"])(
  "uses stable process birth identity across POSIX state %s",
  (state) => {
    expect(psProcessIdentity(`Mon Dec  7 12:34:56 2026 ${state}\n`)).toBe(
      "Mon Dec  7 12:34:56 2026"
    );
  }
);
it.each(["Z", "Zs", "Z+"])(
  "treats POSIX zombie state %s as exited",
  (state) => {
    expect(psProcessIdentity(`Mon Dec  7 12:34:56 2026 ${state}`)).toBeNull();
  }
);
