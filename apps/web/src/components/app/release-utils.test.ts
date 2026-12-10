import { describe, expect, it } from "vitest";

import {
  effectiveReleaseChannel,
  bumpVersion,
  cleanError,
  formatAgo,
  formatBytes,
  formatInlineProgress,
  formatProgressLabel,
  isMajorCrossing,
  sameVersion,
  shortReleaseLabel,
  progressPercent,
} from "./release-utils";

describe("cleanError", () => {
  it("extracts stderr from a compound error message", () => {
    expect(cleanError("command failed stderr=some error")).toBe("some error");
  });

  it("strips leading 'fatal:' from stderr", () => {
    expect(cleanError("exit 128 stderr=fatal: not a git repo")).toBe(
      "not a git repo"
    );
  });

  it("returns the raw string when no stderr= marker is present", () => {
    expect(cleanError("plain error message")).toBe("plain error message");
  });

  it("trims whitespace around the extracted stderr", () => {
    expect(cleanError("stderr=  spaced  ")).toBe("spaced");
  });
});

describe("formatBytes", () => {
  it("formats bytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(500)).toBe("500 B");
    expect(formatBytes(1023)).toBe("1023 B");
  });

  it("formats kilobytes", () => {
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("2 KB");
    expect(formatBytes(1024 * 512)).toBe("512 KB");
  });

  it("formats megabytes", () => {
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(1024 * 1024 * 5.5)).toBe("5.5 MB");
  });

  it("formats gigabytes", () => {
    expect(formatBytes(1024 * 1024 * 1024)).toBe("1.0 GB");
    expect(formatBytes(1024 * 1024 * 1024 * 2.3)).toBe("2.3 GB");
  });
});

describe("formatProgressLabel", () => {
  it("returns null when no progress exists", () => {
    expect(formatProgressLabel({ progress: null } as never)).toBeNull();
  });

  it("formats percentage with byte counts when total is known", () => {
    const result = formatProgressLabel({
      progress: { bytesReceived: 512 * 1024, totalBytes: 1024 * 1024 },
    } as never);
    expect(result).toBe("50% · 512 KB / 1.0 MB");
  });

  it("clamps percentage to 100", () => {
    const result = formatProgressLabel({
      progress: { bytesReceived: 2000, totalBytes: 1000 },
    } as never);
    expect(result).toMatch(/^100%/);
  });

  it("shows downloaded bytes when total is unknown", () => {
    const result = formatProgressLabel({
      progress: {
        bytesReceived: 1024 * 1024 * 3,
        totalBytes: null,
      },
    } as never);
    expect(result).toBe("3.0 MB downloaded");
  });

  it("returns null when bytesReceived is zero and total is unknown", () => {
    const result = formatProgressLabel({
      progress: { bytesReceived: 0, totalBytes: null },
    } as never);
    expect(result).toBeNull();
  });

  it("falls back to downloaded format when totalBytes is zero", () => {
    const result = formatProgressLabel({
      progress: { bytesReceived: 100, totalBytes: 0 },
    } as never);
    expect(result).toBe("100 B downloaded");
  });
});

describe("formatInlineProgress", () => {
  it("returns null when progress is null", () => {
    expect(formatInlineProgress(null)).toBeNull();
  });

  it("includes label and percentage when total is known", () => {
    const result = formatInlineProgress({
      label: "Downloading",
      bytesReceived: 500,
      totalBytes: 1000,
    } as never);
    expect(result).toBe("Downloading · 50% · 500 B / 1000 B");
  });

  it("includes label and downloaded when total is unknown", () => {
    const result = formatInlineProgress({
      label: "Downloading",
      bytesReceived: 2048,
      totalBytes: null,
    } as never);
    expect(result).toBe("Downloading · 2 KB downloaded");
  });

  it("returns just the label when no byte info is available", () => {
    const result = formatInlineProgress({
      label: "Preparing",
      bytesReceived: null,
      totalBytes: null,
    } as never);
    expect(result).toBe("Preparing");
  });
});

describe("progressPercent", () => {
  it("returns null when progress is null", () => {
    expect(progressPercent(null)).toBeNull();
  });

  it("returns null when bytesReceived is null", () => {
    expect(
      progressPercent({ bytesReceived: null, totalBytes: 1000 } as never)
    ).toBeNull();
  });

  it("returns null when totalBytes is null", () => {
    expect(
      progressPercent({ bytesReceived: 500, totalBytes: null } as never)
    ).toBeNull();
  });

  it("returns null when totalBytes is zero", () => {
    expect(
      progressPercent({ bytesReceived: 500, totalBytes: 0 } as never)
    ).toBeNull();
  });

  it("returns null when totalBytes is negative", () => {
    expect(
      progressPercent({ bytesReceived: 500, totalBytes: -1 } as never)
    ).toBeNull();
  });

  it("calculates percent correctly", () => {
    expect(
      progressPercent({ bytesReceived: 250, totalBytes: 1000 } as never)
    ).toBe(25);
  });

  it("clamps to 100", () => {
    expect(
      progressPercent({ bytesReceived: 2000, totalBytes: 1000 } as never)
    ).toBe(100);
  });
});

describe("bumpVersion", () => {
  it("bumps patch, minor, and major from a stable tag", () => {
    expect(bumpVersion("v1.2.3", "patch")).toBe("v1.2.4");
    expect(bumpVersion("v1.2.3", "minor")).toBe("v1.3.0");
    expect(bumpVersion("v1.2.3", "major")).toBe("v2.0.0");
  });

  it("accepts a base without the v prefix", () => {
    expect(bumpVersion("0.34.3", "patch")).toBe("v0.34.4");
  });

  it("returns null for a missing or prerelease-suffixed base", () => {
    expect(bumpVersion(null, "patch")).toBeNull();
    expect(bumpVersion("v1.2.3-rc.1", "patch")).toBeNull();
    expect(bumpVersion("nightly", "minor")).toBeNull();
  });
});

describe("formatAgo", () => {
  const now = 1_000_000_000_000;

  it("collapses the first ten seconds to 'just now'", () => {
    expect(formatAgo(now, now)).toBe("just now");
    expect(formatAgo(now - 9_000, now)).toBe("just now");
  });

  it("steps up through seconds, minutes, and hours", () => {
    expect(formatAgo(now - 30_000, now)).toBe("30s ago");
    expect(formatAgo(now - 90_000, now)).toBe("1m ago");
    expect(formatAgo(now - 3 * 3_600_000, now)).toBe("3h ago");
  });

  it("clamps a future timestamp to 'just now'", () => {
    expect(formatAgo(now + 5_000, now)).toBe("just now");
  });
});

describe("effectiveReleaseChannel", () => {
  it.each(["stable", "preview", "v2"] as const)(
    "overrides %s only for beta builds",
    (channel) => {
      expect(effectiveReleaseChannel("2.0.0-beta.3", channel)).toBe("v2");
      expect(effectiveReleaseChannel("1.8.1", channel)).toBe(channel);
      expect(effectiveReleaseChannel("2.0.0", channel)).toBe(channel);
      expect(effectiveReleaseChannel(null, channel)).toBe(channel);
    }
  );
});

describe("isMajorCrossing", () => {
  it("is true from a 1.x install onto a v2 prerelease or release", () => {
    expect(isMajorCrossing("v1.8.4", "v2.0.0-beta.1")).toBe(true);
    expect(isMajorCrossing("1.8.4", "v2.0.0")).toBe(true);
    expect(isMajorCrossing("v1.8.4-preview.2", "v2.1.0-beta.3")).toBe(true);
  });

  it("treats an unreadable running version as 1.x", () => {
    expect(isMajorCrossing(null, "v2.0.0-beta.1")).toBe(true);
    expect(isMajorCrossing("dev", "v2.0.0-beta.1")).toBe(true);
  });

  it("is false for updates that stay on one major", () => {
    expect(isMajorCrossing("v1.8.4", "v1.8.5")).toBe(false);
    expect(isMajorCrossing("v1.8.4", "v1.9.0-beta.1")).toBe(false);
    expect(isMajorCrossing("v2.0.0-beta.1", "v2.0.0-beta.2")).toBe(false);
  });

  it("is true onto any higher major, and never onto a lower one", () => {
    expect(isMajorCrossing("v2.4.1", "v3.0.0-beta.1")).toBe(true);
    expect(isMajorCrossing("v1.8.4", "v3.0.0")).toBe(true);
    expect(isMajorCrossing("v1.8.4", "v20.0.0")).toBe(true);
    expect(isMajorCrossing("v3.0.0", "v2.9.0")).toBe(false);
    expect(isMajorCrossing(null, "v1.9.0")).toBe(false);
  });

  it("is false without a readable target", () => {
    expect(isMajorCrossing("v1.8.4", null)).toBe(false);
    expect(isMajorCrossing("v1.8.4", "main")).toBe(false);
    expect(isMajorCrossing("v1.8.4", "2.0")).toBe(false);
  });
});

describe("shortReleaseLabel", () => {
  it("keeps major and minor", () => {
    expect(shortReleaseLabel("v2.0.0")).toBe("v2.0");
    expect(shortReleaseLabel("2.1.3-beta.4")).toBe("v2.1");
    expect(shortReleaseLabel("main")).toBeNull();
    expect(shortReleaseLabel(null)).toBeNull();
  });
});

describe("sameVersion", () => {
  it("matches a tag with or without the leading v", () => {
    expect(sameVersion("v2.0.0", "2.0.0")).toBe(true);
    expect(sameVersion("v2.0.0", "v2.0.0")).toBe(true);
  });

  it("tells different versions and missing ones apart", () => {
    expect(sameVersion("v2.0.0", "2.0.1")).toBe(false);
    expect(sameVersion(null, "")).toBe(false);
    expect(sameVersion(undefined, undefined)).toBe(false);
  });
});
