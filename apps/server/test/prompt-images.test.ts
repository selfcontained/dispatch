import "./setup-runner-identity.js";
import { expect, it } from "vitest";
import { isPromptImageMimeType } from "../src/agents/acp/prompt-source.js";
it.each(["image/png", "image/jpeg", "image/gif", "image/webp"])(
  "accepts %s attachments",
  (mime) => expect(isPromptImageMimeType(mime)).toBe(true)
);
it.each(["image/svg+xml", "image/heic", "application/pdf"])(
  "rejects %s attachments",
  (mime) => expect(isPromptImageMimeType(mime)).toBe(false)
);
