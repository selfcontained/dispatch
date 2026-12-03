import { expect, test, type Page } from "@playwright/test";
import { cleanupE2EAgents, createAgentViaAPI } from "./helpers";

// Real host + the deterministic fake ACP engine: `lead-answer-fixture` writes
// a table-shaped answer, runs a tool call, then closes with one line.
test.beforeAll(() => {
  expect(
    process.env.DISPATCH_AGENT_RUNTIME,
    "Run via pnpm run test:e2e (isolated fake ACP runtime)"
  ).toBe("acp");
});

test.afterEach(async ({ request }) => {
  await cleanupE2EAgents(request);
});

const TURN_TIMEOUT = 30_000;

async function sendChat(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("chat-composer-input");
  await expect(input).toBeEnabled({ timeout: TURN_TIMEOUT });
  await input.fill(text);
  await page.getByTestId("chat-composer-send").click();
  await expect(input).toHaveText("");
}

test("hidden progress text that holds the answer lands open with the reply", async ({
  page,
  request,
}, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem("dispatch:chatShowProgressText", "false");
    // Record the reply's first frame: it must land with its progress text
    // already open, never grow afterwards.
    const w = window as unknown as { replyLanded?: { leadShown: boolean } };
    new MutationObserver(() => {
      if (w.replyLanded) return;
      const results = document.querySelectorAll(
        '[data-testid="harness-result"]'
      );
      for (const result of results) {
        if (!result.textContent?.includes("The question is posted above."))
          continue;
        w.replyLanded = {
          leadShown: !!result.querySelector(
            '[data-testid="harness-result-lead"]'
          ),
        };
      }
    }).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
  const agent = await createAgentViaAPI(request, {
    name: `e2e-lead-${testInfo.testId}`,
  });
  await page.goto(`/agents/${agent.id}`, { waitUntil: "domcontentloaded" });
  await sendChat(page, "How should we fix the pane jump? lead-answer-fixture");

  const turn = page.getByTestId("chat-turn").last();
  await expect(turn.getByTestId("harness-result")).toContainText(
    "The question is posted above.",
    { timeout: TURN_TIMEOUT }
  );
  const lead = turn.getByTestId("harness-result-lead");
  await expect(lead).toContainText("I recommend A.");
  // Shown at full weight, not muted like ordinary progress text.
  await expect(lead.locator(".text-muted-foreground")).toHaveCount(0);
  // The reply's first frame already showed the progress text: no late jump.
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { replyLanded?: { leadShown: boolean } })
          .replyLanded
    )
  ).toEqual({ leadShown: true });
  const toggle = turn.getByRole("button", { name: /earlier updates/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await testInfo.attach("progress text shown", {
    body: await turn.screenshot(),
    contentType: "image/png",
  });

  await toggle.click();
  await expect(lead).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  // The verdict is stored on the turn, so it survives a reload.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.getByTestId("chat-turn").last().getByTestId("harness-result-lead")
  ).toContainText("I recommend A.");

  // A turn whose progress text is only narration stays collapsed.
  await sendChat(page, "Check the layout. plain-lead-fixture");
  const plain = page.getByTestId("chat-turn").last();
  await expect(plain.getByTestId("harness-result")).toContainText(
    "The layout keeps two panes.",
    { timeout: TURN_TIMEOUT }
  );
  await expect(
    plain.getByRole("button", { name: /earlier updates/ })
  ).toHaveAttribute("aria-expanded", "false");
  await expect(plain.getByTestId("harness-result-lead")).toHaveCount(0);
});
