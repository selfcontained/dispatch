import { afterEach, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { caPem } from "./fixtures/local-ca.js";
import { localAgentCaBundle } from "../src/host/host-env.js";
const roots: string[] = [];
const directory = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "agent-ca-bundle-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
it("includes local, public, and existing corporate roots in the agent bundle", () => {
  const root = directory();
  const caPath = path.join(root, "fixture-ca.pem");
  writeFileSync(caPath, caPem);
  const bundle = readFileSync(
    localAgentCaBundle(caPath, caPath, path.join(root, "agent-ca.pem")),
    "utf8"
  );
  expect(bundle).toContain(readFileSync(caPath, "utf8"));
  expect(bundle.match(/BEGIN CERTIFICATE/g)!.length).toBeGreaterThan(10);
  expect(bundle).not.toContain("PRIVATE KEY");
});
