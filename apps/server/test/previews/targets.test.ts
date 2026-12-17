import { describe, expect, it } from "vitest";
import {
  canonicalPreviewHost,
  newPreviewId,
  PreviewInputError,
  validatePreviewPath,
  validatePreviewPort,
  validatePreviewTitle,
} from "../../src/previews/targets.js";
import { isPreviewId } from "@dispatch/shared";

describe("preview target validation", () => {
  it("mints prv_ ids", () => {
    const id = newPreviewId();
    expect(isPreviewId(id)).toBe(true);
    expect(newPreviewId()).not.toBe(id);
  });

  it("accepts ports 1..65535 only", () => {
    expect(validatePreviewPort(1)).toBe(1);
    expect(validatePreviewPort(65535)).toBe(65535);
    for (const bad of [0, 65536, 3.5, -1, "80", null])
      expect(() => validatePreviewPort(bad)).toThrow(PreviewInputError);
  });

  it("trims titles to 1..200 characters", () => {
    expect(validatePreviewTitle("  Docs  ")).toBe("Docs");
    for (const bad of ["", "   ", "x".repeat(201), "a\nb", 7])
      expect(() => validatePreviewTitle(bad)).toThrow(PreviewInputError);
  });

  it("keeps paths relative and on the same authority", () => {
    expect(validatePreviewPath(undefined)).toBe("/");
    expect(validatePreviewPath("")).toBe("/");
    expect(validatePreviewPath("/docs/a?b=1#c")).toBe("/docs/a?b=1#c");
    for (const bad of [
      "docs",
      "//evil.test/x",
      "/\\evil.test",
      "/a\\b",
      "/a b",
      "/a\u0000",
      "/a\u007f",
      "http://evil.test/",
      "/" + "a".repeat(2048),
    ])
      expect(() => validatePreviewPath(bad), bad).toThrow(PreviewInputError);
  });

  it("defaults to 127.0.0.1 and takes any reachable host", () => {
    expect(canonicalPreviewHost(undefined)).toBe("127.0.0.1");
    expect(canonicalPreviewHost("")).toBe("127.0.0.1");
    expect(canonicalPreviewHost("localhost")).toBe("127.0.0.1");
    expect(canonicalPreviewHost("[::1]")).toBe("::1");
    expect(canonicalPreviewHost("192.168.1.2")).toBe("192.168.1.2");
    expect(canonicalPreviewHost("0.0.0.0")).toBe("0.0.0.0");
    expect(canonicalPreviewHost("Ubu.Local")).toBe("ubu.local");
    for (const bad of ["http://ubu", "ubu:5173", "ubu/x", "a b", 7])
      expect(canonicalPreviewHost(bad), String(bad)).toBeNull();
  });
});
