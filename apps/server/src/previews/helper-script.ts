/**
 * Where the preview listener gets the `dispatch-preview.js` it injects: the
 * copy embedded with the web bundle in release builds, else the
 * browser-extension build output in a source checkout.
 */
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCE_BUILD = new URL(
  "../../../browser-extension/dist/dispatch-preview.js",
  import.meta.url
);

export function previewHelperScript(
  embedded: ReadonlyMap<string, { body: Buffer | string }>
): () => Buffer | null {
  const asset = embedded.get("/dispatch-preview.js")?.body;
  if (asset?.length) {
    const bytes = Buffer.from(asset);
    return () => bytes;
  }
  let path: string;
  try {
    path = fileURLToPath(SOURCE_BUILD);
  } catch {
    return () => null;
  }
  // Re-read when the extension is rebuilt during development.
  let cached: { mtimeMs: number; bytes: Buffer } | null = null;
  return () => {
    try {
      const { mtimeMs } = statSync(path);
      if (cached?.mtimeMs !== mtimeMs)
        cached = { mtimeMs, bytes: readFileSync(path) };
      return cached.bytes;
    } catch {
      cached = null;
      return null;
    }
  };
}
