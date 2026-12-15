import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => {
  const preview = mode === "preview";
  return {
    build: {
      outDir: preview ? "dist" : "dist/unpacked",
      emptyOutDir: false,
      lib: {
        entry: resolve(
          import.meta.dirname,
          preview ? "src/preview.ts" : "src/picker.ts"
        ),
        name: preview ? "DispatchPreview" : "DispatchElementPicker",
        formats: ["iife"],
        fileName: () => (preview ? "dispatch-preview.js" : "picker.js"),
      },
      minify: preview,
    },
  };
});
