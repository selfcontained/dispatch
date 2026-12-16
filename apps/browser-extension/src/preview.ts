import { installPreviewInspector } from "./lib/preview-inspector";

// Opt-in for a non-Dispatch preview. The page owner pins the one origin
// allowed to request context. Never infer it from the framing window.
const origin = document.currentScript?.getAttribute("data-dispatch-origin");
if (origin) installPreviewInspector([origin]);
