import { createCheckoutWorkload } from "../src/workload/agents/checkout-worker.js";
import { afterEach, expect, test, vi } from "vitest";
import Fastify from "fastify";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rename,
  symlink,
  rm,
  realpath,
  opendir,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, opendir: vi.fn(actual.opendir) };
});
const roots: string[] = [];
afterEach(async () => {
  vi.mocked(opendir).mockReset();
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises"
    );
  vi.mocked(opendir).mockImplementation(actual.opendir);
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});
async function fixture() {
  const base = await realpath(
    await mkdtemp(path.join(tmpdir(), "workspace-race-"))
  );
  roots.push(base);
  const root = path.join(base, "workspace"),
    folder = path.join(root, "folder"),
    outside = path.join(base, "outside");
  await mkdir(folder, { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(outside, "private-outside-name.txt"), "private");
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises"
    );
  vi.mocked(opendir).mockImplementation(async (...args) => {
    if (String(args[0]) === folder) {
      await rename(folder, path.join(base, "original"));
      await symlink(outside, folder);
    }
    return actual.opendir(...args);
  });
  return { root };
}
test("directory route rejects replacement with an outside symlink before open", async () => {
  const { root } = await fixture();
  const workload = createCheckoutWorkload();
  await expect(
    workload.run(
      "checkout.list",
      { directory: root, request: { path: "folder" } },
      {}
    )
  ).rejects.toMatchObject({ code: "forbidden" });
});
