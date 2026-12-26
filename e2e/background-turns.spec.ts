import { expect, test } from "./fixtures";
import {
  authHeaders,
  callMcpToolViaAPI,
  cleanupE2EAgents,
  createAgentViaAPI,
  stopTurn,
} from "./helpers";

test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ request }) => {
  await cleanupE2EAgents(request);
});

test("a peer turn stays quiet through reload and inspection, while handoffs and Stop remain available", async ({
  request,
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  async function capture(name: string) {
    await testInfo.attach(name, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  }
  const target = await createAgentViaAPI(request, {
    name: "e2e-background-recipient",
  });
  const peer = await createAgentViaAPI(request, {
    name: "e2e-background-sender",
  });
  for (const { id } of [target, peer]) {
    await expect
      .poll(
        async () =>
          (
            await (
              await request.get(`/api/v1/agents/${id}`, {
                headers: authHeaders(),
              })
            ).json()
          ).agent.status
      )
      .toBe("running");
  }
  await page.goto(`/agents/${target.id}`, { waitUntil: "domcontentloaded" });
  const editor = page.getByTestId("chat-composer-input");
  await editor.fill("Keep my draft");
  await callMcpToolViaAPI(request, peer.id, "post", {
    to: target.id,
    text: "Check the layout sleep:30000",
  });
  const activity = page.getByTestId("composer-activity");
  const inspect = activity.getByRole("button", { name: "More" });
  const reader = activity.getByRole("region", { name: "Progress output" });
  const scroll = page.getByTestId("chat-scroll");
  const waiting = "Waiting for the requested delay";
  await expect(inspect).toBeVisible({ timeout: 15000 });
  await expect(scroll).not.toContainText(waiting);
  await inspect.click();
  await expect(reader).toContainText(waiting);
  await expect(scroll).not.toContainText(waiting);
  await activity.getByRole("button", { name: "Less" }).click();
  await expect(scroll).not.toContainText(waiting);
  await expect(editor).toContainText("Keep my draft");
  // A managed preview: open it without its own card, then hand it off with
  // the agent's text. Opening never dials the port, so nothing listens on it.
  const opened = (await callMcpToolViaAPI(request, target.id, "open_preview", {
    port: 4321,
    title: "Revised sign-in",
    postToStream: false,
  })) as { result: { content: Array<{ text: string }> } };
  const { previewId } = JSON.parse(opened.result.content[0]!.text) as {
    previewId: string;
  };
  await callMcpToolViaAPI(request, target.id, "post", {
    text: "Layout ready to review",
    attachments: [{ type: "preview", previewId }],
  });
  await callMcpToolViaAPI(request, target.id, "post", {
    text: "Where should the warning go?",
    question: {
      options: [{ label: "Above sign-in" }, { label: "Below sign-in" }],
    },
  });
  const preview = scroll.getByText("Revised sign-in", { exact: true });
  const choice = scroll.getByRole("button", {
    name: "Above sign-in",
    exact: true,
  });
  await expect(preview).toHaveCount(1);
  await expect(choice).toHaveCount(1);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(inspect).toBeVisible();
  await expect(scroll).not.toContainText(waiting);
  await expect(
    scroll.getByText("Layout ready to review", { exact: true })
  ).toHaveCount(1);
  await expect(preview).toHaveCount(1);
  await expect(choice).toHaveCount(1);
  await capture("quiet peer turn");
  await stopTurn(page, target);
  await expect(scroll.getByTestId("harness-interrupted")).toBeVisible({
    timeout: 15000,
  });
  await expect(inspect).toHaveCount(0);
  await capture("stopped turn");
  await choice.click();
  const answer = scroll.getByTestId("chat-question-answer");
  await expect(answer).toContainText("Above sign-in");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(answer).toContainText("Above sign-in");
  await expect(choice).toHaveCount(0);
  await capture("saved background answer");
});

test("a scheduled delivery stays inspectable and its explicit result survives reload", async ({
  request,
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const target = await createAgentViaAPI(request, {
    name: "e2e-scheduled-check",
  });
  await page.goto(`/agents/${target.id}`, { waitUntil: "domcontentloaded" });
  const editor = page.getByTestId("chat-composer-input");
  await expect(editor).toBeEditable();
  await page.evaluate(() => document.fonts.ready);
  const editorTop = () =>
    editor.evaluate((node) => node.getBoundingClientRect().top);
  const beforeActivity = await editorTop();
  await callMcpToolViaAPI(request, target.id, "schedule_message", {
    title: "Check mobile layout",
    message: "Check the sign-in layout. sleep:15000",
    deliver_at: new Date(Date.now() + 2000).toISOString(),
  });
  const activity = page.getByTestId("composer-activity");
  const inspect = activity.getByRole("button", { name: "More" });
  const reader = activity.getByRole("region", { name: "Progress output" });
  const scroll = page.getByTestId("chat-scroll");
  const progress = "Waiting for the requested delay";
  await expect(activity).toContainText("Scheduled message", { timeout: 15000 });
  await expect(inspect).toBeInViewport();
  expect(await editorTop()).toBeCloseTo(beforeActivity, 0);
  await expect(scroll).not.toContainText(progress);
  await callMcpToolViaAPI(request, target.id, "post", {
    text: "The sign-in layout is ready.",
  });
  const result = scroll.getByText("The sign-in layout is ready.", {
    exact: true,
  });
  await expect(result).toHaveCount(1);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(activity).toContainText("Scheduled message");
  await expect(result).toBeInViewport();
  await testInfo.attach("scheduled desktop", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await inspect.click();
  await expect(reader).toContainText(progress);
  await expect(scroll).not.toContainText(progress);
  await activity.getByRole("button", { name: "Less" }).click();
  await expect(scroll).not.toContainText(progress);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(activity).toContainText("Scheduled message");
  await expect(result).toHaveCount(1);
  await expect(scroll).not.toContainText(progress);
  await testInfo.attach("scheduled mobile", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  const beforeInspection = await inspect.boundingBox();
  await inspect.click();
  await expect(reader).toContainText(progress);
  await expect(scroll).not.toContainText(progress);
  const close = activity.getByRole("button", { name: "Less" });
  // A tap on the activity row must not expand the idle editor or move
  // the close button away from where the reader tapped.
  const composer = page.getByTestId("chat-composer");
  await expect(composer.getByTestId("chat-composer-controls")).toBeHidden();
  expect(await close.boundingBox()).toEqual(beforeInspection);
  await testInfo.attach("scheduled inspection", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  // Only the output text may scroll: nothing around it in the composer can,
  // and the strip and reader follow the box's rounded border.
  const layout = await reader.evaluate((region) => {
    const scrollable: string[] = [];
    for (
      let node = region.parentElement;
      node && !node.matches("[data-chat-surface]");
      node = node.parentElement
    )
      if (
        /auto|scroll/.test(getComputedStyle(node).overflowY) &&
        node.scrollHeight > node.clientHeight
      )
        scrollable.push(node.className);
    const strip = region.closest("[data-composer-activity]")!;
    const box = getComputedStyle(strip.parentElement!);
    const radius = (node: Element) =>
      parseFloat(getComputedStyle(node).borderTopLeftRadius);
    return {
      scrollable,
      inner:
        parseFloat(box.borderTopLeftRadius) - parseFloat(box.borderTopWidth),
      strip: radius(strip),
      reader: radius(region.closest("[data-composer-reader]")!),
    };
  });
  expect(layout.scrollable).toEqual([]);
  expect(layout.inner).toBeGreaterThan(0);
  expect(layout.strip).toBe(layout.inner);
  expect(layout.reader).toBe(layout.inner);
  await close.click();
  await editor.click();
  await expect(composer.getByTestId("chat-composer-controls")).toBeVisible();
  await editor.fill("Keep this draft");
  await expect(inspect).toBeVisible();
  // Finish the separate mobile editor expansion before measuring its position.
  await composer.evaluate(async (node) => {
    await Promise.allSettled(
      node
        .getAnimations({ subtree: true })
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished)
    );
  });
  const beforeFinish = await editorTop();
  // Closing the disclosure can transiently unmount its button. Verify the
  // final answer was recorded before asserting it stayed out of the feed.
  await expect
    .poll(
      async () => {
        const response = await request.get(
          `/api/v1/streams/${target.id}/blocks`,
          { headers: authHeaders() }
        );
        const { entries } = await response.json();
        return entries.some(
          ({
            block,
          }: {
            block: { turn?: { settled: boolean }; text?: string };
          }) => block.turn?.settled && block.text?.includes("You said:")
        );
      },
      { timeout: 25000 }
    )
    .toBe(true);
  // Check after the exit animation releases the row, not just when the
  // inspect action stops being available.
  await expect(activity).toHaveCount(0);
  await expect(editor).toContainText("Keep this draft");
  expect(await editorTop()).toBeCloseTo(beforeFinish, 0);
  await expect(scroll).not.toContainText("You said:");
  await expect(scroll).not.toContainText(progress);
  await expect(result).toHaveCount(1);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(result).toHaveCount(1);
  await expect(scroll).not.toContainText(progress);
  await expect(scroll).not.toContainText("You said:");
});
