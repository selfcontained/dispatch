import {
  installPreviewInspector,
  trustedOrigins,
} from "./lib/preview-inspector";

// Dispatch's preview proxy injects this script into every previewed page and
// names the Dispatch pages that woke the preview in `data-dispatch-origin`
// (space-separated). A page may still include its own copy, which pins one
// origin. Never infer the origin from the framing window.
const origins = trustedOrigins(
  document.currentScript?.getAttribute("data-dispatch-origin")
);
if (origins.length) installPreviewInspector(origins);
