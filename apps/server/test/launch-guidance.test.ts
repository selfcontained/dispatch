import { describe, expect, it } from "vitest";
import { buildLaunchGuidance } from "../src/agents/launch-guidance.js";

describe("launch guidance", () => {
  it("always supplies the workflows that must also work without a plugin", () => {
    const guidance = buildLaunchGuidance("agt_example", {
      suggestSessionRename: true,
    });
    expect(guidance).toContain("No task, no work");
    expect(guidance).toContain("rename_session");
    expect(guidance).toContain("browser_close");
    expect(guidance).toContain("gh pr create");
    expect(guidance).toContain("list_personas then launch_agent");
    expect(guidance).toContain("question block");
    expect(guidance).toContain("open_preview({ port, title, path? })");
    expect(guidance).toContain("close_preview({ previewId })");
    expect(guidance).toContain("Never put a URL in a preview attachment");
    expect(guidance).toContain(
      "link (documents, deployed sites and other external URLs)"
    );
    expect(guidance).not.toContain("useful title and URL");
  });

  it("separates output home, source anchors and recipient delivery", () => {
    const guidance = buildLaunchGuidance("agt_child", {});
    expect(guidance).toContain(
      "Every agent, including a child, owns a home stream"
    );
    expect(guidance).toContain("Its output location is frozen when it starts");
    expect(guidance).toContain("agentHome child plus to child");
    expect(guidance).toContain("to (delivery only)");
    expect(guidance).not.toContain("launch-card thread");
    expect(guidance).not.toContain("stay in the current conversation");
  });

  it("keeps unattended jobs on their dedicated lifecycle", () => {
    const guidance = buildLaunchGuidance("agt_job", { jobRunId: "run-123" });
    expect(guidance).toContain("run-123");
    expect(guidance).toContain("job_log");
    expect(guidance).toContain("job_complete, job_failed, or job_needs_input");
    expect(guidance).not.toContain("No task, no work");
  });
});
