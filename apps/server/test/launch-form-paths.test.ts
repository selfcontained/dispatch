import "./setup-runner-identity.js";
import Fastify from "fastify";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { registerSystemRoutes } from "../src/routes/system.js";
let app: ReturnType<typeof Fastify>;
const call = vi.fn();
beforeEach(async () => {
  call.mockReset();
  app = Fastify();
  await registerSystemRoutes(app, {
    runners: {
      child: () => ({
        connection: { state: "ready", epoch: 1, onChange: () => () => {} },
        call,
      }),
    },
  } as never);
});
afterEach(async () => {
  await app.close();
});
const info = (raw: string) =>
  app.inject({ url: "/api/v1/system/path-info", query: { path: raw } });
const complete = (raw: string) =>
  app.inject({
    url: "/api/v1/system/path-completions",
    query: { prefix: raw },
  });
const facts = (
  resolvedPath: string,
  exists = false,
  isDirectory = false,
  isGitRepo = false,
  privacyRestricted = false
) => ({ exists, isDirectory, isGitRepo, privacyRestricted, resolvedPath });
it("returns main's path facts and preserves the typed path through symlinks", async () => {
  const home = "/fixture/home";
  for (const [input, result] of [
    [" relative ", facts("relative")],
    ["~/missing", facts(home + "/missing")],
    ["~/file", facts(home + "/file", true)],
    [" ~ ", facts(home, true, true)],
    [" ~/link ", facts(home + "/link", true, true, true)],
    [home + "/link", facts(home + "/link")],
  ] as const) {
    call.mockResolvedValueOnce({
      ...result,
      canonicalPath: null,
      projectRoot: null,
      git: null,
    });
    expect((await info(input)).body).toBe(JSON.stringify(result));
    expect(call).toHaveBeenLastCalledWith(
      "path.resolve",
      { path: input.trim(), automatic: true },
      expect.objectContaining({ wait: false })
    );
  }
});
it("retains privacy restrictions for automatic probes and completions", async () => {
  const protectedPath = "/fixture/home/Documents";
  call.mockResolvedValueOnce({
    ...facts(protectedPath, false, false, false, true),
    canonicalPath: null,
    projectRoot: null,
    git: null,
  });
  expect((await info("~/Documents")).body).toBe(
    JSON.stringify(facts(protectedPath, false, false, false, true))
  );
  call.mockResolvedValueOnce({ completions: [], privacyRestricted: true });
  expect((await complete("~/Documents/v")).body).toBe(
    '{"completions":[],"privacyRestricted":true}'
  );
});
it("preserves directory completion results and requests the configured limit", async () => {
  const names = Array.from(
    { length: 20 },
    (_, n) => "~/Alpha" + String(n).padStart(2, "0")
  );
  for (const [input, result] of [
    ["relative/", { completions: [] }],
    [" ~/aLp ", { completions: names, privacyRestricted: false }],
    ["~/.h", { completions: ["~/.hidden"], privacyRestricted: false }],
    ["~/absent/", { completions: [], privacyRestricted: false }],
  ] as const) {
    call.mockResolvedValueOnce(result);
    expect((await complete(input)).body).toBe(JSON.stringify(result));
    expect(call).toHaveBeenLastCalledWith(
      "path.complete",
      { prefix: input.trim(), limit: 20 },
      expect.objectContaining({ wait: false })
    );
  }
});
it.each([
  ["system/path-info", "path"],
  ["system/path-completions", "prefix"],
  ["git/branches", "cwd"],
])("rejects a blank or absent %s query with main's 400", async (route, key) => {
  for (const query of [{}, { [key!]: " " }]) {
    const res = await app.inject({ url: "/api/v1/" + route, query });
    expect(res.statusCode).toBe(400);
    expect(res.body).toBe(
      JSON.stringify({ error: key + " query parameter is required." })
    );
  }
});

it("returns branch order and the existing 500 on failure", async () => {
  call.mockResolvedValueOnce({
    branches: ["master", "alpha", "main", "topic"],
  });
  const request = () =>
    app.inject({ url: "/api/v1/git/branches", query: { cwd: " ~ " } });
  expect((await request()).body).toBe(
    '{"branches":["master","alpha","main","topic"]}'
  );
  expect(call).toHaveBeenLastCalledWith(
    "git.remoteHeads",
    { path: "~" },
    expect.objectContaining({ wait: false })
  );
  call.mockRejectedValueOnce(new Error("fixture unavailable"));
  const failed = await request();
  expect(failed.statusCode).toBe(500);
  expect(failed.body).toBe('{"error":"Failed to list remote branches."}');
});
