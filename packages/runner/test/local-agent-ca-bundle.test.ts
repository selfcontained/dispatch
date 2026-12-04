import { expect, it } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rootCertificates } from "node:tls";
import { localAgentCaBundle } from "../src/host/host-env.js";
it("includes local, public, and existing corporate roots in the agent bundle", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agent-ca-bundle-"));
  try {
    const ca = path.join(root, "ca.pem");
    writeFileSync(ca, rootCertificates[0]!);
    const bundle = readFileSync(
      localAgentCaBundle(ca, ca, path.join(root, "agent-ca.pem")),
      "utf8"
    );
    expect(bundle).toContain(readFileSync(ca, "utf8"));
    expect(bundle.match(/BEGIN CERTIFICATE/g)!.length).toBeGreaterThan(10);
    expect(bundle).not.toContain("PRIVATE KEY");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
