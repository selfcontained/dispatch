import { chmod, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createCheckoutWorkload } from "../src/workload/agents/checkout-worker.js";
it.skipIf(process.getuid?.() === 0)(
  "classifies an icon it may not open as forbidden and unreadable",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "icon-unreadable-"));
    try {
      await writeFile(path.join(root, "logo.png"), "x");
      await chmod(path.join(root, "logo.png"), 0);
      await expect(
        createCheckoutWorkload().run(
          "checkout.read",
          {
            directory: root,
            request: { path: "logo.png", encoding: "base64", maxBytes: null },
          },
          {}
        )
      ).rejects.toMatchObject({
        code: "forbidden",
        details: { reason: "unreadable" },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
