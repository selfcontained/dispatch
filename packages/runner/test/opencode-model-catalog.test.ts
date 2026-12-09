import { expect, it, vi } from "vitest";
const probe = vi.hoisted(() => vi.fn());
vi.mock("../src/workload/shared/process/engine-probes.js", () => ({
  runEngineProbe: probe,
  installEngineProbeShutdown: vi.fn(),
  stopEngineProbes: vi.fn(),
}));
import { readCatalog } from "../src/workload/agents/remote/engine-capability-worker.js";

it("lists OpenCode models without creating an ACP session", async () => {
  probe.mockResolvedValue({
    code: 0,
    stdout: "fixture/one\nfixture/two\nfixture/one\n",
  });
  const catalog = await readCatalog("opencode", {
    claudeBin: "unused",
    codexBin: null,
    opencodeBin: "/fixture/opencode",
  });
  expect(catalog).toEqual({
    defaultModel: null,
    models: [
      { id: "fixture/one", label: "fixture/one" },
      { id: "fixture/two", label: "fixture/two" },
    ],
  });
  expect(probe).toHaveBeenCalledWith(
    "/fixture/opencode",
    ["models"],
    expect.objectContaining({ timeoutMs: 15_000 })
  );
  await expect(
    readCatalog(
      "opencode",
      { claudeBin: "unused", codexBin: null, opencodeBin: "/fixture/opencode" },
      "fixture/absent"
    )
  ).rejects.toThrow("Model unavailable");
});

it("does not publish partial output from a failed listing", async () => {
  probe.mockResolvedValue({ code: 1, stdout: "fixture/partial\n" });
  await expect(
    readCatalog("opencode", {
      claudeBin: "unused",
      codexBin: null,
      opencodeBin: "/fixture/opencode",
    })
  ).rejects.toThrow("OpenCode model listing failed");
});
