/*
 * The runner names no product. Only `distribution.ts` says which product
 * distributes it; everything else is generic. This walks every runner
 * package's source (comments included) and fails on any other mention.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const packages = fileURLToPath(new URL("../..", import.meta.url));
const SOURCES = ["runner", "runner-client", "runner-protocol", "runner-utils"];

/** Files allowed to name the product, each for its reason. */
const ALLOWED_FILES: Record<string, string> = {
  "runner/src/generated/runtime-assets.js":
    "Build-generated distribution scripts embedded in the signed binary; generated verbatim from bin/ by generate-runner-runtime-assets.mjs.",
  "runner-protocol/src/distribution.ts": "The distribution's identity.",
  "runner-protocol/src/distribution-base.js":
    "The distribution's scrub list and logo folder (part of the distribution): plain JavaScript with no imports, because owned-process scripts load it under plain Node before any install.",
  "runner-protocol/src/update-format.ts":
    "Release artifact names (part of the distribution): the release signer runs this file alone from a sparse checkout, so it cannot import distribution.ts.",
};

/** Exact text allowed in one file, each for its reason. */
const ALLOWED_TEXT: Array<{ file: string; text: RegExp; reason: string }> = [
  {
    file: "runner/src/host/driver.ts",
    text: /_?dispatch\/(turn|steering|mcpInventory)/g,
    reason:
      "ACP _meta keys our patches to the bundled adapters emit (patches/ at the repo root); renamed together with those patches.",
  },
  {
    file: "runner/src/session-events/normalize.ts",
    text: /dispatch\/(turn|steering)/g,
    reason: "The same patched adapter _meta keys, read by the normalizer.",
  },
  {
    file: "runner/src/program.ts",
    text: /claude-agent-acp\/dispatch-cli/g,
    reason: "The entry our adapter patch exports; renamed with the patch.",
  },
];

/** The product's name, its config folder, and persona vocabulary. */
const PRODUCT = /dispatch|\.agents\/|persona/i;

/**
 * Text that is not the product: the workspace package scope these packages
 * are published under (`@dispatch/runner…`), and the English verb as in a
 * request dispatcher.
 */
const NOT_PRODUCT =
  /@dispatch\/runner(?:-protocol|-client|-utils)?\b|\bdispatch(?:er|ers|ed|es|ing)\b/gi;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|js|mjs)$/.test(entry.name) ? [full] : [];
  });
}

function productMentions(file: string, text: string): string[] {
  let rest = text.replace(NOT_PRODUCT, "");
  for (const allowed of ALLOWED_TEXT)
    if (allowed.file === file) rest = rest.replace(allowed.text, "");
  return rest
    .split("\n")
    .flatMap((line, index) =>
      PRODUCT.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : []
    );
}

it("names the product only in distribution.ts", () => {
  const hits = SOURCES.flatMap((name) =>
    sourceFiles(path.join(packages, name, "src")).flatMap((full) => {
      const file = path.relative(packages, full);
      if (file in ALLOWED_FILES) return [];
      return productMentions(file, readFileSync(full, "utf8"));
    })
  );
  expect(hits).toEqual([]);
});

it("catches a mention outside the allowlist", () => {
  for (const planted of [
    'const dir = "/etc/dispatch-runner";',
    "// Dispatch decides this.",
    "env.DISPATCH_AGENT_ID",
    'path.join(root, ".dispatch", "worktrees")',
    'readdir(".agents/personas")',
    "const personaContext = text;",
    'meta["dispatch/turn"]',
  ])
    expect(productMentions("runner/src/x.ts", planted)).toHaveLength(1);
  for (const generic of [
    'import { x } from "@dispatch/runner-protocol/contract";',
    "// the request dispatcher retries keyed calls",
  ])
    expect(productMentions("runner/src/x.ts", generic)).toEqual([]);
});
