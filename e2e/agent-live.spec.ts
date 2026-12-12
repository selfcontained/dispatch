import { expect, test, type Page, type Response } from "./fixtures";

import {
  authHeaders,
  cleanupE2EAgents,
  createAgentViaAPI,
  loadApp,
  trackAgent,
} from "./helpers";

// The default suite spawns real agent
// hosts against the fake ACP engine in e2e/fixtures/fake-acp-agent.mjs, which
// answers every prompt with `You said: <prompt>`, delays the turn for
// `sleep:<ms>`, and honors cancel.
test.beforeAll(() => {
  expect(
    process.env.DISPATCH_AGENT_RUNTIME,
    "Run via pnpm run test:e2e (isolated fake ACP runtime)"
  ).toBe("acp");
});

const TURN_TIMEOUT = 30_000;

async function sendChat(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("chat-composer-input");
  await expect(input).toBeEnabled({ timeout: TURN_TIMEOUT });
  await input.fill(text);
  await page.getByTestId("chat-composer-send").click();
  await expect(input).toHaveText("");
}

// Other journeys can have active turns. The shared Stop control then opens a
// picker; select this test's agent instead of assuming the app is otherwise idle.
async function stopTurn(
  page: Page,
  agent: { id: string; name: string }
): Promise<void> {
  let cancelled: Response | undefined;
  const observeCancellation = (response: Response) => {
    if (
      new URL(response.url()).pathname ===
        `/api/v1/agents/${agent.id}/runtime/cancel` &&
      response.request().method() === "POST"
    )
      cancelled = response;
  };
  const trigger = page.getByTestId("chat-stop-turn");
  const action = page
    .getByTestId(`chat-stop-agent-${agent.id}`)
    .or(
      page.getByRole("button", {
        name: `Stop ${agent.name}'s turn`,
        exact: true,
      })
    )
    .or(
      trigger.and(page.locator('[aria-haspopup="menu"][aria-expanded="false"]'))
    )
    .first();
  page.on("response", observeCancellation);
  try {
    // Other journeys can finish between opening the picker and selecting its
    // row. Re-resolve the target's current control instead of waiting for a
    // request that an unmounted picker never sent. Each click is awaited, so
    // no losing race can leave a pending action that cancels a later turn.
    await expect(async () => {
      if (cancelled) return;
      await action.click({ timeout: 1000 });
      expect(cancelled).toBeDefined();
    }).toPass({ timeout: TURN_TIMEOUT });
    expect(cancelled!.ok()).toBeTruthy();
  } finally {
    page.off("response", observeCancellation);
  }
}

test.describe("Live agent", () => {
  test("restricted approvals survive reload, allow and deny reach the engine, and stop cancels", async ({
    page,
    request,
  }, testInfo) => {
    const agent = await createAgentViaAPI(request, {
      name: `e2e-permissions-${Date.now()}`,
      type: "claude",
      fullAccess: false,
    });
    await page.goto(`/agents/${agent.id}`, { waitUntil: "domcontentloaded" });
    await sendChat(page, "permission-test");
    const approvals = page.getByTestId("permission-requests");
    await expect(approvals).toContainText("Run workspace validation", {
      timeout: TURN_TIMEOUT,
    });
    const state = await request.get(`/api/v1/agents/${agent.id}`, {
      headers: authHeaders(),
    });
    expect((await state.json()).agent.activity).toBe("waiting");
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(approvals).toContainText("pnpm run check");
    await approvals
      .getByRole("button", { name: "Allow once", exact: true })
      .click();
    await expect(approvals).toHaveCount(0);
    await expect(page.getByTestId("harness-result").last()).toContainText(
      "Permission result: once"
    );
    await sendChat(page, "permission-test deny");
    await expect(approvals).toBeVisible();
    await approvals
      .getByRole("button", { name: "Reject", exact: true })
      .click();
    await expect(page.getByTestId("harness-result").last()).toContainText(
      "Permission result: no"
    );
    await sendChat(page, "permission-test stop");
    await expect(approvals).toBeVisible();
    await stopTurn(page, agent);
    await expect(approvals).toHaveCount(0);
    const res = await request.get(`/api/v1/agents/${agent.id}/permissions`, {
      headers: authHeaders(),
    });
    expect((await res.json()).requests).toEqual([]);
    await testInfo.attach("approval and cancellation", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

  test("model-specific speed, persistent effort and structured quota reset", async ({
    page,
    request,
  }, testInfo) => {
    const agent = await createAgentViaAPI(request, {
      type: "codex",
      name: "ACP settings fixture",
    });
    await page.goto(`/agents/${agent.id}`, { waitUntil: "domcontentloaded" });
    const chip = page.getByTestId("composer-model-chip");
    const select = page.getByTestId("composer-model-select");
    const speed = page.getByRole("radiogroup", { name: "Speed" });
    await chip.click();
    await expect(select).toBeVisible();
    await expect(speed).toHaveCount(0);
    await select.click();
    await page.getByRole("option", { name: "Other model" }).click();
    await expect(page.getByText("Medium recommended")).toBeVisible();
    const persistent = page.getByRole("radio", { name: "Persistent" });
    const fast = speed.getByRole("radio", { name: "Fast", exact: true });
    await persistent.click();
    await expect(persistent).toHaveAttribute("aria-checked", "true");
    await fast.click();
    await expect(fast).toHaveAttribute("aria-checked", "true");
    await page.reload({ waitUntil: "domcontentloaded" });
    await chip.click();
    await expect(persistent).toHaveAttribute("aria-checked", "true");
    await expect(fast).toHaveAttribute("aria-checked", "true");
    await select.click();
    await page.getByRole("option", { name: "Default model" }).click();
    await expect(speed).toHaveCount(0);
    await expect(persistent).toHaveCount(0);
    await page.keyboard.press("Escape");
    await sendChat(page, "fixture-quota-exceeded");
    const blocked = page.getByTestId(`agent-status-line-${agent.id}`);
    await expect(blocked).toContainText(/Usage limit.*resets in/i, {
      timeout: TURN_TIMEOUT,
    });
    await expect(page.getByTestId("harness-send-again")).toHaveCount(0);
    const state = await request.get(`/api/v1/agents/${agent.id}`, {
      headers: authHeaders(),
    });
    const current = (await state.json()).agent;
    expect(current.activity).toBe("blocked");
    expect(
      Date.parse(current.usageLimit.resetsAt) - Date.now()
    ).toBeGreaterThan(110 * 60_000);
    await testInfo.attach("structured reset", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });
  test("Antigravity accepts a prompt with the isolated fake adapter", async ({
    page,
    request,
  }) => {
    const agent = await createAgentViaAPI(request, {
      type: "antigravity",
      fullAccess: false,
      model: "gemini-4-hydrogen",
      effort: "low",
    });
    await page.goto(`/agents/${agent.id}`, { waitUntil: "domcontentloaded" });
    await sendChat(page, "hello from Antigravity");
    const reply = page.getByTestId("harness-result").last();
    await expect(reply).toContainText("You said:", { timeout: TURN_TIMEOUT });
    await expect(reply).toContainText("hello from Antigravity");
    await expect(reply).toContainText("gemini-4-hydrogen / low / default");
  });
  test.afterEach(async ({ request }) => {
    await cleanupE2EAgents(request);
  });

  test("thread input opens a reply in its discussion while root work stays home", async ({
    page,
    request,
  }, testInfo) => {
    const agent = await createAgentViaAPI(request, {
      name: `e2e-live-thread-${Date.now()}`,
      type: "claude",
    });
    // The host is up once the agent leaves `creating`.
    await expect
      .poll(
        async () => {
          const res = await request.get(`/api/v1/agents/${agent.id}`, {
            headers: authHeaders(),
          });
          return ((await res.json()) as { agent: { status: string } }).agent
            .status;
        },
        { timeout: TURN_TIMEOUT }
      )
      .toBe("running");

    const post = async (body: Record<string, unknown>) => {
      const res = await request.post(`/api/v1/streams/${agent.id}/blocks`, {
        headers: authHeaders(),
        data: body,
      });
      return ((await res.json()) as { block: { id: string } }).block.id;
    };
    const rootId = await post({ text: "root post" });
    const replyId = await post({
      text: "in the thread",
      replyTo: rootId,
      delivery: "queue",
    });

    await page.goto(`/agents/${agent.id}?thread=${rootId}`, {
      waitUntil: "domcontentloaded",
    });
    const threadPage = page
      .getByTestId("chat-thread-panel")
      .filter({ visible: true });
    const mainTurns = page.getByTestId("chat-pane").getByTestId("chat-turn");
    await expect(mainTurns).toHaveCount(1, { timeout: TURN_TIMEOUT });
    await expect(mainTurns.first().getByTestId("harness-result")).toContainText(
      "root post"
    );
    const threadTurns = threadPage.getByTestId("chat-thread-turn");
    await expect(threadTurns).toHaveCount(1, { timeout: TURN_TIMEOUT });
    await expect(
      threadTurns.first().getByTestId("harness-result")
    ).toContainText("in the thread", { timeout: TURN_TIMEOUT });
    // The original discussion is already visible; no redundant source navigation.
    await expect(threadTurns.getByTestId("turn-source-discussion")).toHaveCount(
      0
    );
    // Output ownership survives reload while source input stays at its original anchor.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(mainTurns).toHaveCount(1);
    await expect(threadPage.getByTestId("chat-thread-turn")).toHaveCount(1);
    await expect(threadPage).toContainText("in the thread");
    const screenshotPath = "/tmp/thread-live-regression.png";
    await page.screenshot({ path: screenshotPath });
    await testInfo.attach("thread output with independent root work", {
      path: screenshotPath,
      contentType: "image/png",
    });
  });

  test("create, chat, cancel a turn, stop, start and archive", async ({
    page,
  }, testInfo) => {
    await loadApp(page);

    // Create a Claude agent with an initial prompt, through the dialog.
    await page.getByTestId("create-agent-button").click();
    const form = page.getByTestId("create-agent-form");
    await expect(form).toBeVisible();
    const typeTrigger = form.getByRole("combobox").first();
    await typeTrigger.click();
    await page.getByRole("option", { name: "Claude" }).click();
    await expect(typeTrigger).toContainText("Claude");

    const agentName = `e2e-agent-live-${Date.now()}`;
    await page.getByTestId("create-agent-name").fill(agentName);
    await page.getByTestId("create-agent-cwd").fill("/tmp");
    await expect(form.getByText("Valid directory")).toBeVisible();
    await page.getByTestId("create-agent-with-context").click();
    await page
      .getByTestId("create-agent-initial-prompt")
      .fill("hello from the live suite");

    const createResponse = page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        new URL(resp.url()).pathname === "/api/v1/agents" &&
        resp.status() === 201
    );
    await page.getByTestId("create-agent-context-submit").click();
    const { agent } = (await (await createResponse).json()) as {
      agent: { id: string; name: string };
    };
    trackAgent(agent.id);
    await expect(page).toHaveURL(
      (url) => url.pathname === `/agents/${agent.id}`,
      {
        timeout: 15_000,
      }
    );

    // The launch prompt runs as the first turn and settles with the engine's
    // answer.
    const turns = page.getByTestId("chat-turn");
    const firstTurn = turns.first();
    await expect(firstTurn).toHaveAttribute("data-settled", "true", {
      timeout: TURN_TIMEOUT,
    });
    await expect(firstTurn.getByTestId("harness-result")).toContainText(
      "You said:",
      { timeout: TURN_TIMEOUT }
    );
    await expect(firstTurn.getByTestId("harness-result")).toContainText(
      "hello from the live suite"
    );

    // A chat message becomes a second turn.
    await sendChat(page, "second message");
    await expect(turns).toHaveCount(2, { timeout: TURN_TIMEOUT });
    await expect(turns.nth(1)).toHaveAttribute("data-settled", "true", {
      timeout: TURN_TIMEOUT,
    });
    await expect(turns.nth(1).getByTestId("harness-result")).toContainText(
      "You said:"
    );
    await expect(turns.nth(1).getByTestId("harness-result")).toContainText(
      "second message"
    );

    // A long turn shows Stop while it runs; Stop ends it as interrupted.
    await sendChat(page, "sleep:20000");
    await expect(turns).toHaveCount(3, { timeout: TURN_TIMEOUT });
    const stop = page.getByTestId("chat-stop-turn");
    await expect(stop).toBeVisible({ timeout: TURN_TIMEOUT });
    await stopTurn(page, agent);
    await expect(turns.nth(2)).toHaveAttribute("data-settled", "true", {
      timeout: 15_000,
    });
    await expect(turns.nth(2).getByTestId("harness-interrupted")).toBeVisible();

    // Stop the agent from its sidebar card, then start it again.
    const card = page.getByTestId(`agent-card-${agent.id}`);
    await expect(card).toBeVisible();
    // Pause is rare, so it lives in the card's ⋯ menu.
    await card.getByTestId(`agent-more-${agent.id}`).click();
    await page.getByTestId("agent-action-pause").click();
    await page.getByTestId("stop-agent-confirm").click();
    // A stopped agent has one resume control: the header's.
    const resume = card.getByRole("button", { name: "Resume session" });
    await expect(resume).toBeVisible({ timeout: 20_000 });
    // Stopping the focused agent drops focus, and a stopped agent's row does
    // not open it; its route still shows the feed.
    await page.goto(`/agents/${agent.id}`, { waitUntil: "domcontentloaded" });
    await expect(turns).toHaveCount(3);
    await expect(page.getByTestId("chat-composer-input")).toHaveAttribute(
      "aria-placeholder",
      /not running/
    );

    await resume.click();
    await expect(resume).toHaveCount(0, { timeout: TURN_TIMEOUT });
    // Running again, not just leaving stopped: Pause is back in the menu.
    await expect(async () => {
      await card.getByTestId(`agent-more-${agent.id}`).click();
      try {
        await expect(page.getByTestId("agent-action-pause")).toBeVisible({
          timeout: 1_000,
        });
      } finally {
        await page.keyboard.press("Escape");
      }
    }).toPass({ timeout: TURN_TIMEOUT });

    // The restarted host resumes the session and still answers.
    await sendChat(page, "after restart");
    const lastTurn = turns.last();
    await expect(lastTurn.getByTestId("harness-result")).toContainText(
      "after restart",
      { timeout: TURN_TIMEOUT }
    );

    await testInfo.attach("conversation after restart", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    // Archive it.
    await page.getByTestId(`agent-archive-${agent.id}`).click();
    await page.getByTestId("delete-agent-confirm").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });
  });
});
